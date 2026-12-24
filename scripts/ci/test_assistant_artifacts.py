import copy
import json
import unittest

import check_assistant_artifacts as guard


class ArtifactChecks(unittest.TestCase):
    def setUp(self):
        self.base = json.loads(guard.MANIFEST.read_bytes())
        self.current = copy.deepcopy(self.base)
        self.current['kit']['kitId'] += '-new'

    def test_unrelated_runtime_update_cannot_mask_stale_ocr_assembly(self):
        entries = {x['path']: x for x in self.current['runtimeFiles']}
        entries['ocr/worker/System.Xml.XmlDocument.dll']['sha256'] = 'a' * 64
        changed = ['research/native-ocr/src/Hub.Documents.Worker/Program.cs']
        errors = list(guard.compare_inputs(self.current, self.base, changed))
        self.assertTrue(any('Hub.Documents.Worker.dll' in message for message in errors))
        entries['ocr/worker/Hub.Documents.Worker.dll']['sha256'] = 'b' * 64
        self.assertEqual([], list(guard.compare_inputs(self.current, self.base, changed)))

    def test_model_inventory_and_runtime_must_agree(self):
        raw = (guard.ROOT / 'research/native-ocr/MANIFEST.json').read_bytes()
        runtime = guard.pins(self.base['runtimeFiles'])
        lf = raw.replace(b'\r\n', b'\n')
        for data in (lf, lf.replace(b'\n', b'\r\n')):
            self.assertEqual([], list(guard.check_models(runtime, data)))
        self.assertTrue(list(guard.check_models(runtime, raw + b' ')))
        item = json.loads(raw)['files'][0]
        del runtime['ocr/' + guard.MODEL_DIRS[item['kind']] + '/' + item['file']]
        self.assertTrue(list(guard.check_models(runtime, raw)))


if __name__ == '__main__':
    unittest.main()
