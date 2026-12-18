"""Synthetic rollback through the real Python send queue and the Inventory API."""
import json
from types import SimpleNamespace

import pytest

import agent
from test_e2e_inventory_fleet import API, fleet


UID = '0123456789ab4cde8f0123456789abcd'
HARDWARE = '06a3b0d461dc6dbe11b45c576470393b66e78a68e36d7fbac6ad32caa4700a4e'
OBSERVED = '02-11-22-33-44-55'


def test_recovery_roundtrip(fleet, monkeypatch):
    mac, host = fleet.add(51, 'DB1', version='1.4.26')
    binding = dict(mac_address=mac, hostname=host, db_id='DB1')
    context = fleet.store.get_sql_context(**binding)
    assert context
    neighbor, _ = fleet.add(52, 'DB1', version='1.4.26')
    other = fleet.store.get_host(neighbor)
    enrolled = {'hostname': host, 'mac_address': mac, 'timestamp': fleet.now - 90,
                'system_serial': 'LAB-123', 'report_type': 'full_snapshot',
                'agent_runtime': {'agent_version': '1.4.37', 'inventory_agent_id': UID,
                                  'inventory_hardware_hash': HARDWARE, 'observed_mac_address': mac}}
    def post(payload):
        return fleet.client.post(API, headers=fleet.headers, json=payload)
    assert post(enrolled).status_code == 200
    claim = fleet.store.get_host(mac)['inventory_identity']
    root = fleet.tmp_path / 'Agent'
    root.mkdir()
    path = root / 'inventory_identity.json'
    original = json.dumps({'Id': UID, 'AnchorMac': mac}).encode()
    path.write_bytes(original)
    pending = root / 'Spool/inventory/pending'
    pending.mkdir(parents=True)
    dead = pending.parent / 'dead_letter'
    dead.mkdir()
    monkeypatch.setattr(agent, 'INVENTORY_QUEUE_PENDING_PATH', pending)
    monkeypatch.setattr(agent, 'INVENTORY_QUEUE_DEAD_PATH', dead)
    monkeypatch.setattr(agent, 'PROGRAM_DATA_AGENT_ROOT', root)
    monkeypatch.setattr(agent, 'PROGRAM_DATA_SPOOL_DIR', root / 'Spool')
    monkeypatch.setattr(agent, '_run_scan_sidecar', lambda **kwargs: None)
    monkeypatch.setattr(agent, '_write_agent_status', lambda *args: None)
    monkeypatch.setattr(agent, '_read_scan_last_ingest_ok_at', lambda: None)
    monkeypatch.setattr(agent, '_scan_outbox_depth', lambda: 0)
    monkeypatch.setattr(agent, 'maybe_notify_reboot_required', lambda *args: None)
    clock = [fleet.now - 65]
    def fresh(report_type, include_full_snapshot):
        report = {'hostname': host, 'mac_address': OBSERVED, 'timestamp': clock[0],
                  'report_type': report_type, 'agent_runtime': {'agent_version': '1.4.26'}}
        if include_full_snapshot:
            report['system_serial'] = 'LAB-123'
        return report
    legacy = dict(fresh('full_snapshot', True), mac_address=mac)
    assert post(legacy).status_code == 409
    monkeypatch.setattr(agent, 'collect_inventory', fresh)
    sent = []
    starts = []
    def deliver(url, *, data, **kwargs):
        assert url == 'https://testserver' + API
        body = json.loads(data)
        sent.append(body)
        response = post(body)
        assert response.status_code == 200 and response.json()['success'] is True
        if len(sent) == 1:
            # The server committed the first request, but the sender did not get the ACK.
            return SimpleNamespace(status_code=200, raise_for_status=lambda: None, json=lambda: {'success': False})
        return response
    monkeypatch.setattr(agent, 'requests', SimpleNamespace(post=deliver, exceptions=agent.requests.exceptions))
    config = agent.AgentConfig('https://testserver' + API, fleet.key, 3600, 60, 0)
    class EndLoop(Exception):
        pass
    def sleep(seconds):
        if seconds == 60:
            clock[0] += 60
            if clock[0] > fleet.now:
                raise EndLoop
    class Thread:
        def __init__(self, **kwargs):
            pass
        def start(self):
            starts.append(len(sent))
        def is_alive(self):
            return True
    monkeypatch.setattr(agent, 'threading', SimpleNamespace(Thread=Thread))
    monkeypatch.setattr(agent, '_SIDECAR_THREADS', {})
    monkeypatch.setattr(agent, 'time', SimpleNamespace(time=lambda: clock[0], sleep=sleep))
    monkeypatch.setattr(agent, 'wmi', SimpleNamespace(WMI=lambda: SimpleNamespace(
        Win32_ComputerSystemProduct=lambda: [SimpleNamespace(UUID='{00112233-4455-6677-8899-AABBCCDDEEFF}')])) )
    args = agent.parse_args(['--recover-inventory'])
    with pytest.raises(EndLoop):
        agent.run_loop(config, recover_inventory=args.recover_inventory)
    assert [r['report_type'] for r in sent] == ['full_snapshot','full_snapshot','heartbeat']
    assert sent[0] == sent[1]
    assert starts == [2]
    assert fleet.store.get_sql_context(**binding) == context
    assert all(r['mac_address'] == mac and r['agent_runtime']['observed_mac_address'] == OBSERVED for r in sent)
    assert all(r['agent_runtime']['inventory_hardware_hash'] == HARDWARE for r in sent)
    recovered = fleet.store.get_host(mac)
    assert recovered['inventory_identity'] == claim and recovered['agent_runtime']['agent_version'] == '1.4.26'
    assert recovered['last_full_snapshot_at'] == fleet.now - 65
    assert fleet.store.get_host(OBSERVED) is None and fleet.store.get_host(neighbor) == other
    assert not list(pending.iterdir()) and not list(dead.iterdir()) and path.read_bytes() == original
    for delta in ({'inventory_agent_id':'1123456789ab4cde8f0123456789abcd'}, {'inventory_hardware_hash':'a'*64}):
        wrong = dict(sent[-1], timestamp=fleet.now - 4, agent_runtime={**sent[-1]['agent_runtime'], **delta})
        assert post(wrong).status_code == 409
    assert post(dict(enrolled, timestamp=fleet.now - 1)).status_code == 200
    assert fleet.store.get_host(mac)['inventory_identity'] == claim
    assert fleet.store.get_host(mac)['agent_runtime']['agent_version'] == '1.4.37'
    assert fleet.store.get_sql_context(**binding) == context


@pytest.mark.parametrize('raw', [None, b'{}', b'bad', b' '*1025, b'{"Id":"bad","AnchorMac":"02-11-22-33-44-55"}',
    json.dumps({'Id':UID,'AnchorMac':'01-11-22-33-44-55'}).encode(),
    json.dumps({'Id':UID,'AnchorMac':'00-00-00-00-00-00'}).encode(),
    ('{"Id":"'+UID+'","Id":"'+UID+'","AnchorMac":"02-11-22-33-44-55"}').encode()])
def test_invalid_recovery_stops_before_scan_and_enqueue(monkeypatch, tmp_path, raw):
    path = tmp_path / 'inventory_identity.json'
    if raw is not None:
        path.write_bytes(raw)
    monkeypatch.setattr(agent, 'PROGRAM_DATA_AGENT_ROOT', tmp_path)
    monkeypatch.setattr(agent, 'INVENTORY_QUEUE_PENDING_PATH', tmp_path / 'Spool/inventory/pending')
    monkeypatch.setattr(agent, 'INVENTORY_QUEUE_DEAD_PATH', tmp_path / 'Spool/inventory/dead_letter')
    monkeypatch.setattr(agent, 'wmi', SimpleNamespace(WMI=lambda: pytest.fail('invalid file must stop before WMI')))
    monkeypatch.setattr(agent, '_run_scan_sidecar', lambda **kwargs: pytest.fail('Scan must not start'))
    monkeypatch.setattr(agent, 'send_data', lambda *args: pytest.fail('nothing to enqueue'))
    assert agent.run_loop(None, run_once=True, recover_inventory=True) != 0
    assert (path.read_bytes() if path.exists() else None) == raw


def test_recovery_refuses_hardware_failure_and_identity_replacement(tmp_path):
    from agent_inventory_recovery import RecoveryIdentity
    path = tmp_path / 'inventory_identity.json'
    path.write_text(json.dumps({'Id': UID, 'AnchorMac': OBSERVED}))
    def wmi(raw):
        return SimpleNamespace(WMI=lambda: SimpleNamespace(Win32_ComputerSystemProduct=lambda: [SimpleNamespace(UUID=raw)]))
    for value in (None, '', '0'*32, 'f'*32, 'not-a-uuid'):
        with pytest.raises(ValueError):
            RecoveryIdentity.load(tmp_path, wmi(value))
    identity = RecoveryIdentity.load(tmp_path, wmi('00112233445566778899aabbccddeeff'))
    path.write_text(json.dumps({'Id':'1123456789ab4cde8f0123456789abcd','AnchorMac':OBSERVED}))
    with pytest.raises(ValueError):
        identity.apply({'agent_runtime': {}, 'mac_address': OBSERVED})


def test_recovery_waits_for_full_ack_before_scan(monkeypatch, tmp_path):
    path = tmp_path / 'inventory_identity.json'
    path.write_text(json.dumps({'Id': UID, 'AnchorMac': OBSERVED}))
    monkeypatch.setattr(agent, 'PROGRAM_DATA_AGENT_ROOT', tmp_path)
    monkeypatch.setattr(agent, 'INVENTORY_QUEUE_PENDING_PATH', tmp_path / 'Spool/inventory/pending')
    monkeypatch.setattr(agent, 'INVENTORY_QUEUE_DEAD_PATH', tmp_path / 'Spool/inventory/dead_letter')
    monkeypatch.setattr(agent, 'wmi', SimpleNamespace(WMI=lambda: SimpleNamespace(
        Win32_ComputerSystemProduct=lambda: [SimpleNamespace(UUID='00112233445566778899aabbccddeeff')])))
    monkeypatch.setattr(agent, '_run_scan_sidecar', lambda **kwargs: pytest.fail('premature Scan'))
    monkeypatch.setattr(agent, '_write_agent_status', lambda *args: None)
    monkeypatch.setattr(agent, 'maybe_notify_reboot_required', lambda *args: None)
    monkeypatch.setattr(agent, '_read_scan_last_ingest_ok_at', lambda: None)
    monkeypatch.setattr(agent, '_scan_outbox_depth', lambda: 0)
    monkeypatch.setattr(agent, 'collect_inventory', lambda **kw: dict(kw, agent_runtime={},mac_address=OBSERVED))
    monkeypatch.setattr(agent, 'send_data', lambda *args: False)
    config = agent.AgentConfig('https://testserver' + API, 'unused', 3600, 60, 0)
    assert agent.run_loop(config, run_once=True, recover_inventory=True) == 1
