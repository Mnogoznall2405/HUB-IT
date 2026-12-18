import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import manage
from decision import MSI, RECOVERY
from test_decision import HOSTS, fixture


class Management(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'isolated'
        _, self.snap, _ = fixture()
        self.snap['observed'] = 100
        for row in self.snap['rows']:
            row['reasons'] = []
            row.update(scan=170, seen=180, full=150)
        manage.capture(self.path, HOSTS, self.snap)
        self.snap['observed'] = 190
        self.record = dict(host=HOSTS[0], msi=MSI, recovery=RECOVERY, until=300, snapshot='fixture',
                           clone_test='fixture', restore_test='fixture', scan_ocr='fixture',
                           operator='fixture', distribution='fixture', **{'from': 160})

    def test_interruption_receipt_and_repeat(self):
        outcome = manage.stage(self.path, HOSTS, self.snap, HOSTS[0], self.record)
        self.assertEqual(outcome['expires'], 300)
        with self.assertRaises(manage.Hold):
            manage.stage(self.path, HOSTS, self.snap, HOSTS[0], self.record)
        self.assertEqual(manage.review(self.path, HOSTS, self.snap)['hold'], 'PENDING_LOCAL_RESULT')
        _, snap, receipts = fixture(1)
        for row in snap['rows']:
            row['reasons'] = []
        receipt = receipts[HOSTS[0]]
        receipt['ticket'] = outcome['hashes']['target.json']
        local = self.path / HOSTS[0] / 'result.json'
        manage.save_new(local, receipt)
        self.assertEqual(manage.review(self.path, HOSTS, snap)['next_host'], HOSTS[1])
        self.assertIsNone(manage.review(self.path, HOSTS, self.snap)['next_host'])
        receipt['ticket'] = '0'*64
        local.write_text(json.dumps(receipt))
        with self.assertRaises(manage.Hold):
            manage.review(self.path, HOSTS, snap)

    def test_preconditions(self):
        with self.assertRaises(manage.Hold):
            manage.stage(self.path, HOSTS, self.snap, HOSTS[1], self.record)
        for key in ('snapshot','restore_test','clone_test','distribution','scan_ocr','operator'):
            with self.assertRaises(manage.Hold):
                manage.stage(self.path, HOSTS, self.snap, HOSTS[0], dict(self.record, **{key:''}))
        with self.assertRaises(manage.Hold):
            manage.stage(self.path, HOSTS, self.snap, HOSTS[0], dict(self.record, until=180))
        with patch.dict(manage.FILES, {'migration.msi':(Path(__file__), MSI)}):
            with self.assertRaises(manage.Hold):
                manage.stage(self.path, HOSTS, self.snap, HOSTS[0], self.record)
        self.snap['rows'][0]['seen'] = -600
        with self.assertRaises(manage.Hold):
            manage.stage(self.path, HOSTS, self.snap, HOSTS[0], self.record)
        self.assertFalse((self.path/HOSTS[0]).exists())

if __name__=='__main__': unittest.main()