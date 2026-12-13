"""Offline acceptance: upload Office templates to the packaged shim and fill them with the local docs MCP."""
import argparse
import json
import tempfile
import time
from io import BytesIO
from pathlib import Path
from uuid import uuid4
from xml.etree import ElementTree
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook
from openpyxl.workbook.defined_name import DefinedName
from pptx import Presentation
from pptx.util import Inches

from mock_llm import make_streaming_response, make_streaming_tool_call
from reminder_restart import OfflineBroker, api, check, unpack_agent
from shim_runner import Capture, ShimSession


SOURCE = Path(__file__).resolve().parents[3] / 'desktop/opencode-shim/acceptance/fixtures/template-order.docx'
MIME = {
    'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
VALUES = {
    'EmployeeName': 'Мария Орлова', 'EmployeePosition': 'Инженер', 'ManagerName': 'Анна Климова',
    'DepartmentName': 'Снабжение', 'DocumentNumber': 'QA-38', 'DocumentDate': '03.12.2026',
    'CityName': 'Москва', 'SubjectMatter': 'Передача оборудования',
}
ROWS = [('Ноутбук', '2', '120000'), ('Монитор', '3', '45000')]


def examples():
    yield 'docx', SOURCE.read_bytes(), VALUES
    book = Workbook()
    sheet = book.active
    sheet.title = 'Report'
    sheet['B2'] = '{{PreparedBy}}'
    sheet['C2'] = '=SUM(D2:D3)'
    sheet['D2'], sheet['D3'] = 12, 34
    book.defined_names.add(DefinedName('PreparedBy', attr_text="'Report'!$B$2"))
    stream = BytesIO()
    book.save(stream)
    yield 'xlsx', stream.getvalue(), {'PreparedBy': 'Мария Орлова'}
    deck = Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[6])
    shape = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1))
    shape.name = 'PresentationTitle'
    shape.text = '{{PresentationTitle}}'
    stream = BytesIO()
    deck.save(stream)
    yield 'pptx', stream.getvalue(), {'PresentationTitle': 'Итоги квартала'}


def fields(values):
    return [{'name': name, 'value': value} for name, value in values.items()]


class ScriptedModel:
    """Only the model is scripted. The shim must advertise, run and return both real tools."""
    def __init__(self, ext, values):
        self.values = values
        self.upload = uuid4().hex
        self.path = f'input/{self.upload}.{ext}'
        self.output = f'output/order.{ext}'
        self.rows = ROWS if ext == 'docx' else []
        self.results = []
        self.calls = []

    def __call__(self, method, url, headers, body):
        payload = json.loads(body)
        messages = payload['messages']
        names = {item['function']['name'] for item in payload.get('tools', [])}
        check(any(self.path in str(m['content']) for m in messages if m['role'] == 'user'), 'Missing upload reference')
        steps = [
            ('docs_inspect_template', {'path': self.path}),
            ('docs_fill_template', {
                'path': self.path, 'outputPath': self.output, 'scalarValues': fields(self.values),
                'repeatingTables': [{'tablePath': 'table#0', 'templateRowIndex': 1, 'records': [
                    {'fields': fields(dict(zip(('Item', 'Quantity', 'Amount'), row)))} for row in self.rows
                ]}] if self.rows else [],
                'missingValueBehavior': 'Fail', 'rejectUnknownValues': True,
            }),
        ]
        self.results = [str(m['content']) for m in messages if m['role'] == 'tool']
        index = len(self.calls)
        if index < len(steps) and len(self.results) == index:
            name, args = steps[index]
            check(name in names, f'{name} missing from the advertised tools')
            self.calls.append(name)
            chunks = make_streaming_tool_call(name, args, f'call_template_{index}')
        else:
            chunks = make_streaming_response('QA complete')
        return 200, {'content-type': 'text/event-stream'}, chunks


def start(session):
    session.start()
    deadline = time.monotonic() + 30
    while not any(row['name'] == 'docs' and row['status']['status'] == 'connected'
                  for row in api(session, 'GET', '/api/mcp')):
        check(time.monotonic() < deadline, 'Document tools did not connect')
        session.pump(0.4)


def exercise(session, workspace, ext, data, values):
    model = ScriptedModel(ext, values)
    session.broker.llm_handler = model
    sid = api(session, 'POST', '/api/session', {'title': 'Template QA'})['id']
    split = len(data) // 2
    for last, chunk in enumerate((data[:split], data[split:])):
        status, _, raw = session.api_request('POST', f'/api/hub-documents/upload?id={model.upload}&ext={ext}&last={last}', chunk)
        check(status == (200 if last else 204), f'Upload status {status}')
    check(json.loads(raw)['path'] == model.path and (workspace / model.path).read_bytes() == data, 'Wrong upload')
    text = 'Заполни бланк. ' + json.dumps([values, model.rows], ensure_ascii=False)
    api(session, 'POST', f'/api/session/{sid}/prompt', {
        'id': 'msg_' + model.upload[:26], 'text': f'{text}\nAttached file: `{model.path}`',
        'metadata': {'displayText': text, 'attachments': [{
            'name': f'Бланк.{ext}', 'path': model.path, 'mime': MIME[ext],
        }]},
    })
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        session.pump(0.4)
        messages = api(session, 'GET', f'/api/session/{sid}/message?limit=30&order=desc')
        if any(item['type'] == 'idle' for item in messages):
            break
    else:
        raise RuntimeError('Document turn did not finish')
    check(len(model.results) == 2 and all(key in model.results[0] for key in values), f'{ext}: missing inspection or fill result')
    check((workspace / model.path).read_bytes() == data, 'Original changed')
    output = workspace / model.output
    check(list((workspace / 'output').glob(f'*.{ext}')) == [output], f'{ext}: expected exactly one filled copy')
    if ext == 'xlsx':
        book = load_workbook(output)
        sheet = book['Report']
        check(sheet['B2'].value == values['PreparedBy'] and 'PreparedBy' in book.defined_names, 'Unfilled named range')
        check(sheet['C2'].value == '=SUM(D2:D3)' and (sheet['D2'].value, sheet['D3'].value) == (12, 34), 'Changed calculation')
        book.close()
        return
    if ext == 'pptx':
        deck = Presentation(output)
        check(len(deck.slides) == 1 and len(deck.slides[0].shapes) == 1, 'Unexpected slide structure')
        shape = deck.slides[0].shapes[0]
        check(shape.name == 'PresentationTitle' and shape.text == values['PresentationTitle'], 'Unfilled shape')
        return
    with ZipFile(output) as doc:
        check(doc.testzip() is None, 'Corrupt output')
        root = ElementTree.fromstring(doc.read('word/document.xml'))
        text = ''.join(root.itertext())
        check('{{' not in text and all(v in text for v in VALUES.values()), 'Unfilled scalar fields')
        rows = [''.join(row.itertext()) for row in root.iter('{http://schemas.openxmlformats.org/wordprocessingml/2006/main}tr')]
        check(len(rows) == 3 and all(all(v in row for v in expected) for row, expected in zip(rows[1:], ROWS)),
              'Unexpected table contents')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('agent_zip', type=Path)
    parser.add_argument('manifest', type=Path)
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding='utf-8-sig'))
    with tempfile.TemporaryDirectory(prefix='hub-template-') as temp:
        root = Path(temp).resolve()
        count = unpack_agent(args.agent_zip, manifest, root / 'runtime')
        capture = Capture(str(root / 'trace.jsonl'))
        broker = OfflineBroker(capture)
        session = ShimSession(str(root / 'runtime'), str(root / 'workspace'), capture,
                              'http://127.0.0.1:18401/api/v1/assistant/llm/v1', 'http://127.0.0.1:18401/mcp', broker)
        try:
            config = json.loads(session.config_json)
            del config['mcp']['servers']['hub']
            session.config_json = json.dumps(config)
            start(session)
            for ext, data, values in examples():
                exercise(session, root / 'workspace', ext, data, values)
                print(f'PASS {ext}: fields={len(values)}, original unchanged')
        finally:
            session.shutdown()
            capture.close()
        check(not broker.unexpected and session.shim.proc.returncode == 0, 'Unexpected network call or process failure')
    print(f"PASS {manifest['kit']['kitId']}: {count} files, 6 chunks, 10 fields, 2 rows, 3 copies, 0 external calls")


if __name__ == '__main__':
    main()
