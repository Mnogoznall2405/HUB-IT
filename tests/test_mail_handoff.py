"""An employee chooses one email attachment. Only the external EWS lookup and login are fixtures."""
import hashlib
from types import SimpleNamespace
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from exchangelib.attachments import FileAttachment, ItemAttachment, AttachmentId
from backend.api.v1 import mail
from backend.services.mail_reference_codec import encode_message_id
from test_assistant_mcp_shared_actions import _v4_user, _strip_viewer_baseline

URL = '/api/v1/mail/messages/assistant-attachment'
MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
PAYLOAD = b'content of selected document'
NAME = 'Сверка за июнь.xlsx'


def file_part(key, data, name=NAME):
    return FileAttachment(attachment_id=AttachmentId(id=key), name=name, content_type=MIME,
                          size=len(data), content=data, is_inline=False)


@pytest.fixture()
def portal(monkeypatch):
    user = _v4_user(extra_permissions=['mail.access'])
    selected = file_part('target', PAYLOAD)
    other = file_part('other', b'different data')
    item = SimpleNamespace(attachments=[other, selected], body='', id='ews-1')
    box = SimpleNamespace(user=user, selected=selected, item=item, active=True, login='example-login',
                          read=[], resolved=[], mailbox='work', other=other)
    mid = encode_message_id('inbox', 'ews-1', 'work')
    box.args = dict(owner_id=99, mailbox_id='work', message_id=mid, attachment_id='target',
                    name=NAME, size=len(PAYLOAD))

    def resolve(**kwargs):
        assert kwargs['user_id'] == 99 and kwargs['message_id'] == mid and kwargs['mailbox_id'] == 'work'
        box.resolved.append(kwargs)
        return dict(profile={'mailbox_id': box.mailbox}, exchange_id='ews-1', item=item, account=object())

    build = mail.mail_service._build_attachment_download_payload

    def track(**kw):
        box.read.append(kw['attachment'].attachment_id.id)
        return build(**kw)

    monkeypatch.setattr(mail.mail_service, '_get_message_context', resolve)
    monkeypatch.setattr(mail.mail_service, '_build_attachment_download_payload', track)
    monkeypatch.setattr(mail.session_service, 'is_session_active_for_user',
                        lambda login, uid, use_cache: not use_cache and uid == 99 and box.active and login == box.login)
    app = FastAPI()
    app.include_router(mail.router, prefix='/api/v1/mail')
    app.dependency_overrides[mail.get_current_active_user] = lambda: box.user
    app.dependency_overrides[mail.get_current_session_id] = lambda: box.login
    with TestClient(app) as client:
        box.client = client
        box.call = lambda **changes: client.post(URL, json={**box.args, **changes})
        yield box


def select(box):
    response = box.call()
    assert response.status_code == 200
    assert response.headers['cache-control'] == 'no-store'
    result = response.json()
    assert set(result) == {'binding_id', 'sha256', 'size_bytes', 'selection'}
    assert result['size_bytes'] == len(PAYLOAD) and result['sha256'] == hashlib.sha256(PAYLOAD).hexdigest()
    return result


def test_select_from_duplicate_names_then_receive_only_original_version(portal):
    version = select(portal)
    portal.item.attachments.reverse()
    response = portal.call(version=version)
    assert response.status_code == 200
    assert response.content == PAYLOAD
    assert response.headers['cache-control'] == 'no-store'
    assert response.headers['content-type'] == 'application/octet-stream'
    assert response.headers['x-content-type-options'] == 'nosniff'
    assert portal.read == ['target', 'target']


@pytest.mark.parametrize('permission', ['mail.access', 'chat.ai.use', 'chat.ai.sandbox'])
def test_permission_is_checked_on_read(portal, monkeypatch, permission):
    version = select(portal)
    _strip_viewer_baseline(monkeypatch, permission)
    portal.user.permissions = portal.user.custom_permissions = [
        p for p in portal.user.permissions if p != permission
    ]
    assert portal.call(version=version).status_code == 403
    assert portal.read == ['target']


@pytest.mark.parametrize('case', ['expired', 'account', 'session', 'empty', 'wrong_mailbox', 'other_id', 'scope'])
def test_changed_identity_or_mailbox_never_yields_bytes(portal, case):
    version = select(portal)
    if case == 'expired':
        portal.active = False
    if case == 'account':
        portal.user = _v4_user(100, extra_permissions=['mail.access'])
    if case == 'session':
        portal.login = 'example-login-b'
    if case == 'empty':
        portal.login = None
    if case == 'wrong_mailbox':
        portal.args['mailbox_id'] = 'personal'
    if case == 'other_id':
        portal.item.id = 'ews-2'
    if case == 'scope':
        portal.mailbox = 'personal'
    assert portal.call(version=version).status_code in (403, 409)
    assert portal.read == ['target']


@pytest.mark.parametrize('case', ['bytes', 'removed', 'name', 'duplicate', 'inline', 'reference', 'nested', 'length', 'zero', 'huge', 'too_large', 'type'])
def test_never_substitute_a_different_object(portal, case):
    version = select(portal)
    part = portal.selected
    if case == 'bytes':
        part.content = b'x' * len(PAYLOAD)
    if case == 'removed':
        portal.item.attachments.remove(part)
    if case == 'name':
        part.name = 'other.xlsx'
    if case == 'duplicate':
        portal.item.attachments.append(file_part('target', b'shadow'))
    if case == 'inline':
        part.is_inline = True
    if case == 'reference':
        from exchangelib import HTMLBody
        part.content_id = 'inline-99'
        portal.item.body = HTMLBody('<img src="cid:inline-99">')
    if case == 'nested':
        portal.item.attachments[1] = ItemAttachment(name=NAME, attachment_id=AttachmentId(id='target'), size=len(PAYLOAD))
    if case == 'length':
        part.size += 1
    if case == 'zero':
        part.content = b''
    if case == 'huge':
        part.content = bytes(8388609)
    if case == 'too_large':
        part.size = 8388609
    if case == 'type':
        part.content_type = 'text/html'
    response = portal.call(version=version)
    assert response.status_code in (409, 413)
    assert PAYLOAD not in response.content
    assert set(portal.read) == {'target'}


@pytest.mark.parametrize('name', ['../a.xlsx', 'b\\a.xlsx', 'c:book.xlsx', 'a\u202eb.xlsx', 'a.exe', 't.xlsm', 'test.csv\n', ' .xlsx'])
def test_unsafe_document_name_never_loads_bytes(portal, name):
    portal.selected.name = name
    assert portal.call(name=name).status_code in (409, 422)
    assert not portal.read


@pytest.mark.parametrize('kwargs', [{'unknown':True}, {'size':-1}, {'size':True}, {'version':{}}, {'size':8388609}])
def test_bad_request_does_not_open_mail(portal, kwargs):
    assert portal.call(**kwargs).status_code == 422
    assert not portal.resolved


@pytest.mark.parametrize('name, mime', [('Инструкция.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
                                         ('итог.xlsx', 'application/octet-stream'), ('Задачи.csv', 'text/csv'),
                                         ('Итог.PDF', 'application/pdf')])
def test_single_document_types(portal, name, mime):
    portal.selected.name = portal.args['name'] = name
    portal.selected.content_type = mime
    version = select(portal)
    assert portal.call(version=version).content == PAYLOAD


def test_switch_to_attachment_with_identical_bytes_is_rejected(portal):
    version = select(portal)
    portal.other.content = PAYLOAD
    portal.other.size = len(PAYLOAD)
    response = portal.call(version=version, attachment_id="other")
    assert response.status_code == 409
    assert portal.read == ["target"]


def test_recheck_session_after_exchange_read(portal, monkeypatch):
    version = select(portal)
    read = mail.mail_service.read_assistant_attachment

    def expire(**kwargs):
        result = read(**kwargs)
        portal.active = False
        return result

    monkeypatch.setattr(mail.mail_service, "read_assistant_attachment", expire)
    assert portal.call(version=version).status_code == 409


def test_exchange_size_is_metadata_actual_length_is_pinned(portal):
    portal.selected.size = portal.args["size"] = len(PAYLOAD) + 10
    version = select(portal)
    assert portal.call(version=version).content == PAYLOAD
    portal.selected.content = PAYLOAD + b"!"
    assert portal.call(version=version).status_code == 409
