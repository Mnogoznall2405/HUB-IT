import json
import sqlite3
import time
import uuid
from dataclasses import replace
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from scan_server import app as scan_app
from scan_server.database import ScanStore


API = '/api/v1/scan/computer-updates'
HOST = 'pc-001'
MAC = 'AA-BB-CC-00-00-01'
DESKTOP_VERSION = '0.1.50'
AGENT_VERSION = '1.4.35'
CURRENT_VERSION = '1.4.20'
READ = {'Authorization': 'Bearer fixture-read'}
TASKS = {'Authorization': 'Bearer fixture-tasks'}
BOTH = {'Authorization': 'Bearer fixture-both'}
ADMIN = {'Authorization': 'Bearer fixture-admin'}


@pytest.fixture
def lab(tmp_path, monkeypatch):
    installer = tmp_path / 'HUB-Desktop-Setup-test.exe'
    installer.write_bytes(b'synthetic desktop installer fixture')
    manifest = tmp_path / 'install-packages.json'
    manifest.write_text(json.dumps({
        'hub-desktop': {
            'file': str(installer),
            'kind': 'exe',
            'args': ['/quiet', '/norestart'],
            'version': DESKTOP_VERSION,
            'display_name': 'HUB Desktop',
        }
    }), encoding='utf-8')
    store = ScanStore(
        db_path=tmp_path / 'scan.sqlite',
        archive_dir=tmp_path / 'archive',
        task_ack_timeout_sec=60,
        agent_online_timeout_sec=900,
        resolve_agent_sql_context=False,
        database_url='',
    )
    assert store.backend == 'sqlite'
    cfg = replace(
        scan_app.config,
        install_manifest_path=str(manifest),
        agent_package_path='',
        agent_package_url='https://packages.invalid/HUB-IT-Agent-1.4.35-win64.msi',
        agent_package_sha256='a' * 64,
        agent_package_version=AGENT_VERSION,
        task_ttl_days=7,
    )
    monkeypatch.setattr(scan_app, 'store', store)
    monkeypatch.setattr(scan_app, 'config', cfg)

    users = {
        'fixture-read': {'id': 'reader', 'role': 'user', 'permissions': ['scan.read']},
        'fixture-tasks': {'id': 'writer', 'role': 'user', 'permissions': ['scan.tasks']},
        'fixture-both': {'id': 'operator', 'role': 'user', 'permissions': ['scan.read', 'scan.tasks']},
        'fixture-admin': {'id': 'admin', 'role': 'admin', 'permissions': []},
    }
    monkeypatch.setattr(scan_app, '_fetch_web_user', lambda token, **_kwargs: users.get(token, {'id': 'none', 'role': 'user', 'permissions': []}))
    heartbeat(store)
    return SimpleNamespace(client=TestClient(scan_app.app), store=store, config=cfg, manifest=manifest, monkeypatch=monkeypatch, tmp_path=tmp_path)


def heartbeat(store, **overrides):
    payload = {
        'agent_id': HOST,
        'hostname': 'PC-001',
        'version': CURRENT_VERSION,
        'status': 'online',
        'last_seen_at': int(time.time()),
        'metadata': {'mac_address': MAC},
    }
    payload.update(overrides)
    store.upsert_agent_heartbeat(payload)


def body(**overrides):
    value = {
        'hostname': 'PC-001',
        'mac_address': MAC,
        'product': 'desktop',
        'current_version': CURRENT_VERSION,
        'expected_version': DESKTOP_VERSION,
    }
    value.update(overrides)
    return value


def total_tasks(lab):
    return lab.store.list_tasks(agent_id=HOST, limit=200)['total']


def queue(lab, product='desktop', headers=BOTH, **overrides):
    expected = DESKTOP_VERSION if product == 'desktop' else AGENT_VERSION
    payload = body(product=product, expected_version=expected)
    payload.update(overrides)
    return lab.client.post(API, headers=headers, json=payload)


def test_authentication_and_permissions_do_not_create_tasks(lab):
    assert lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}).status_code == 401
    assert lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=TASKS).status_code == 403
    assert queue(lab, headers=READ).status_code == 403
    assert queue(lab, headers=TASKS).status_code == 403
    assert total_tasks(lab) == 0


def test_preview_returns_versions_without_transport_or_installer_details(lab):
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    data = response.json()
    assert data['version'] == CURRENT_VERSION
    assert data['online'] is True and data['busy'] is False
    assert data['desktop']['version'] == DESKTOP_VERSION
    assert data['agent']['version'] == AGENT_VERSION
    assert data['desktop']['reason'] is None
    assert data['agent']['reason'] is None
    assert data['desktop']['task'] is None and data['agent']['task'] is None
    forbidden = ('msi_url', 'msi_sha256', 'sha256', 'args', 'url', 'filename', 'package_id')
    assert not any(key in json.dumps(data) for key in forbidden)


@pytest.mark.parametrize('product,command,expected', [('desktop', 'install_package', DESKTOP_VERSION), ('agent', 'self_update', AGENT_VERSION)])
def test_queue_desktop_and_agent_once_with_server_payload(lab, product, command, expected):
    response = queue(lab, product=product)
    assert response.status_code == 202
    assert response.json() == {'status': 'queued', 'product': product, 'version': expected}
    tasks = lab.store.list_tasks(agent_id=HOST, command=command, limit=10)['items']
    assert len(tasks) == 1
    task = tasks[0]
    assert task['status'] == 'queued' and task['command'] == command
    if product == 'desktop':
        assert task['payload']['package_id'] == 'hub-desktop'
        assert task['payload']['version'] == expected
        assert task['dedupe_key'] == f'install_package:hub-desktop:{HOST}'
    else:
        assert task['payload']['expected_version'] == expected
        assert task['payload']['msi_sha256'] == 'a' * 64
        assert task['dedupe_key'] == f'self_update:{HOST}'
    assert queue(lab, product=product).status_code == 409
    assert lab.store.list_tasks(agent_id=HOST, command=command, limit=10)['total'] == 1


def test_admin_may_queue_without_explicit_read_permission(lab):
    response = queue(lab, headers=ADMIN)
    assert response.status_code == 202
    assert total_tasks(lab) == 1


@pytest.mark.parametrize('metadata', [{'mac_address': 'AA-BB-CC-00-00-02'}, {}])
def test_mac_binding_mismatch_is_conflict(lab, metadata):
    heartbeat(lab.store, metadata=metadata)
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 409
    assert queue(lab).status_code == 409
    assert total_tasks(lab) == 0


def test_duplicate_hostname_is_conflict(lab):
    heartbeat(lab.store, agent_id='pc-001-copy', hostname='PC-001', metadata={'mac_address': 'AA-BB-CC-00-00-02'})
    response = lab.client.get(API, params={'hostname': 'pc-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 409
    assert total_tasks(lab) == 0


@pytest.mark.parametrize('changes', [{'status': 'offline'}, {'last_seen_at': int(time.time()) - 901}, {'last_seen_at': int(time.time()) + 60}])
def test_offline_or_noncanonical_presence_rejects_queue(lab, changes):
    assignments = []
    values = []
    for key, value in changes.items():
        assignments.append(f'{key}=?')
        values.append(value)
    with sqlite3.connect(lab.store.db_path) as conn:
        conn.execute(f"UPDATE scan_agents SET {', '.join(assignments)} WHERE agent_id=?", [*values, HOST])
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    assert response.json()['online'] is False
    assert response.json()['desktop']['reason'] == 'offline'
    assert queue(lab).status_code == 409
    assert total_tasks(lab) == 0


@pytest.mark.parametrize('version,reason', [('1.4.35', 'current'), ('1.4.36', 'newer')])
def test_agent_current_or_newer_is_not_queued(lab, version, reason):
    heartbeat(lab.store, version=version)
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    assert response.json()['agent']['reason'] == reason
    assert queue(lab, product='agent', current_version=version).status_code == 409
    assert lab.store.list_tasks(agent_id=HOST, command='self_update')['total'] == 0


def test_desktop_requires_agent_1_4_15(lab):
    heartbeat(lab.store, version='1.4.14')
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    assert response.json()['desktop']['reason'] == 'unsupported'
    assert queue(lab, current_version='1.4.14').status_code == 409
    assert total_tasks(lab) == 0


def test_missing_desktop_package_is_unavailable(lab):
    lab.manifest.unlink()
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    assert response.json()['desktop']['version'] is None
    assert response.json()['desktop']['reason'] == 'unavailable'
    assert queue(lab).status_code == 409
    assert total_tasks(lab) == 0


@pytest.mark.parametrize('overrides', [
    {'current_version': '1.4.19'},
    {'expected_version': '0.1.49'},
    {'hostname': 'pc-002'},
    {'mac_address': 'AA-BB-CC-00-00-02'},
])
def test_altered_current_target_or_identity_is_conflict(lab, overrides):
    assert queue(lab, **overrides).status_code == 409
    assert total_tasks(lab) == 0


@pytest.mark.parametrize('extra', [{'msi_url': 'https://invalid.example/x.msi'}, {'url': 'install-package?package_id=other'}, {'sha256': '0' * 64}])
def test_client_supplied_transport_fields_are_rejected(lab, extra):
    payload = body(**extra)
    response = lab.client.post(API, headers=BOTH, json=payload)
    assert response.status_code == 422
    assert total_tasks(lab) == 0


def test_unsupported_product_is_rejected(lab):
    assert queue(lab, product='pilot', expected_version='1.4.35').status_code == 422
    assert total_tasks(lab) == 0


def test_active_scan_task_blocks_computer_update(lab):
    created = lab.store.create_task(agent_id=HOST, command='scan_now')
    assert created['status'] == 'queued'
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    assert response.json()['busy'] is True
    assert response.json()['desktop']['reason'] == 'busy'
    assert queue(lab).status_code == 409
    assert lab.store.list_tasks(agent_id=HOST, command='install_package')['total'] == 0


def test_computer_guard_rechecks_identity_inside_create_task_lock(lab):
    original_create = lab.store.create_task

    def interleave_ping(**kwargs):
        assert kwargs.get('computer_guard') == {
            'host': HOST,
            'mac': 'AABBCC000001',
            'version': CURRENT_VERSION,
            'desktop_snapshot': None,
        }
        assert original_create(agent_id=HOST, command='ping')['status'] == 'queued'
        return original_create(**kwargs)

    lab.monkeypatch.setattr(lab.store, 'create_task', interleave_ping)
    assert queue(lab).status_code == 409
    tasks = lab.store.list_tasks(agent_id=HOST, limit=20)['items']
    assert [(task['command'], task['status']) for task in tasks] == [('ping', 'queued')]


def test_active_scan_job_blocks_computer_update(lab):
    now = int(time.time())
    with sqlite3.connect(lab.store.db_path) as conn:
        conn.execute(
            "INSERT INTO scan_jobs(id, agent_id, hostname, status, created_at, payload_json, metrics_json) VALUES (?,?,?,?,?,?,?)",
            (uuid.uuid4().hex, HOST, 'PC-001', 'processing', now, '{}', '{}'),
        )
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    assert response.json()['busy'] is True
    assert queue(lab).status_code == 409
    assert total_tasks(lab) == 0


def complete_task(lab, product, phase, verified=True, actual='0.1.50'):
    command = 'install_package' if product == 'desktop' else 'self_update'
    payload = {'package_id': 'hub-desktop', 'version': DESKTOP_VERSION} if product == 'desktop' else {'expected_version': AGENT_VERSION}
    now = int(time.time())
    key = 'installed_version' if product == 'desktop' else 'current_version'
    with sqlite3.connect(lab.store.db_path) as conn:
        conn.execute(
            "INSERT INTO scan_tasks(id, agent_id, command, payload_json, status, created_at, updated_at, due_at, ttl_at, next_attempt_at, result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (uuid.uuid4().hex, HOST, command, json.dumps(payload), 'completed', now - 20, now, now - 20, now + 1000, now, json.dumps({'phase': phase, 'verified': verified, key: actual})),
        )


def insert_completed_operation(lab, product, created_at, *, payload=None, actual=None, phase='installed', verified=True):
    command = 'install_package' if product == 'desktop' else 'self_update'
    if payload is None:
        payload = {'package_id': 'hub-desktop', 'version': DESKTOP_VERSION} if product == 'desktop' else {'expected_version': AGENT_VERSION}
    key = 'installed_version' if product == 'desktop' else 'current_version'
    with sqlite3.connect(lab.store.db_path) as conn:
        conn.execute(
            "INSERT INTO scan_tasks(id, agent_id, command, payload_json, status, created_at, updated_at, due_at, ttl_at, delivered_at, acked_at, completed_at, next_attempt_at, result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                uuid.uuid4().hex,
                HOST,
                command,
                json.dumps(payload),
                'completed',
                created_at,
                created_at + 4,
                created_at,
                created_at + 1000,
                created_at + 1,
                created_at + 2,
                created_at + 4,
                created_at,
                json.dumps({'phase': phase, 'verified': verified, key: actual or (DESKTOP_VERSION if product == 'desktop' else AGENT_VERSION)}),
            ),
        )


def test_installer_launched_is_not_verified_success(lab):
    complete_task(lab, 'desktop', 'installer_launched', verified=True, actual=DESKTOP_VERSION)
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    task = response.json()['desktop']['task']
    assert task['status'] == 'completed'
    assert task['verified'] is False
    assert task['actual'] is None


@pytest.mark.parametrize('product,phase,actual,expected', [
    ('desktop', 'installed', DESKTOP_VERSION, DESKTOP_VERSION),
    ('desktop', 'already_installed', DESKTOP_VERSION, DESKTOP_VERSION),
    ('agent', 'verified', AGENT_VERSION, AGENT_VERSION),
    ('agent', 'already_current', AGENT_VERSION, AGENT_VERSION),
    ('agent', 'already_updated', AGENT_VERSION, AGENT_VERSION),
])
def test_confirmed_completion_exposes_actual_version(lab, product, phase, actual, expected):
    complete_task(lab, product, phase, verified=True, actual=actual)
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    task = response.json()[product]['task']
    assert task['verified'] is True
    assert task['actual'] == actual
    assert task['expected'] == expected


def test_confirmed_update_is_not_repeated_before_next_heartbeat(lab):
    complete_task(lab, 'agent', 'verified', actual=AGENT_VERSION)
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.json()['agent']['reason'] == 'awaiting_heartbeat'
    assert queue(lab, product='agent').status_code == 409
    assert total_tasks(lab) == 1
    heartbeat(lab.store, version=AGENT_VERSION)
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.json()['agent']['reason'] == 'current'


def test_fresh_desktop_observation_matching_package_blocks_repeat_install(lab):
    now = int(time.time())
    heartbeat(lab.store, last_seen_at=now, metadata={
        'mac_address': MAC,
        'hub_desktop': {'checked_at': now, 'state': 'installed', 'version': DESKTOP_VERSION},
    })
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    data = response.json()
    assert data['hub_desktop'] == {'checked_at': now, 'state': 'installed', 'version': DESKTOP_VERSION}
    assert data['desktop']['reason'] == 'current'
    assert queue(lab).status_code == 409
    assert total_tasks(lab) == 0


@pytest.mark.parametrize('sample', [
    None,
    {'checked_at': int(time.time()), 'state': 'installed', 'version': 'not-a-version'},
    {'checked_at': int(time.time()) + 30, 'state': 'installed', 'version': DESKTOP_VERSION},
])
def test_malformed_absent_or_future_desktop_observation_is_not_trusted(lab, sample):
    now = int(time.time())
    metadata = {'mac_address': MAC}
    if sample is not None:
        metadata['hub_desktop'] = sample
    heartbeat(lab.store, last_seen_at=now, metadata=metadata)
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    assert response.json()['hub_desktop'] is None
    assert response.json()['desktop']['reason'] is None


def test_mixed_operation_history_is_chronological_filtered_and_sanitized(lab):
    now = int(time.time())
    insert_completed_operation(lab, 'desktop', now - 10)
    insert_completed_operation(lab, 'agent', now, phase='verified')
    insert_completed_operation(lab, 'desktop', now + 10, payload={'package_id': 'unrelated-tool', 'version': '9.9.9'})
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.status_code == 200
    data = response.json()
    assert [item['product'] for item in data['history']] == ['agent', 'desktop']
    assert data['desktop']['task']['created_at'] == now - 10
    assert data['agent']['task']['created_at'] == now
    item = data['history'][0]
    assert {'product', 'status', 'created_at', 'updated_at', 'delivered_at', 'acked_at', 'completed_at', 'verified', 'actual', 'expected'} == set(item)
    raw = json.dumps(data['history'])
    assert not any(key in raw for key in ('sha256', 'msi_url', '/quiet', 'unrelated-tool', 'payload', 'result'))


def test_desktop_feed_publication_timestamp_requires_timezone(lab):
    manifest = json.loads(lab.manifest.read_text(encoding='utf-8'))
    manifest['hub-desktop']['published_at'] = '2026-01-02T03:04:05+00:00'
    lab.manifest.write_text(json.dumps(manifest), encoding='utf-8')
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    expected = int(datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc).timestamp())
    assert response.json()['desktop']['published_at'] == expected

    manifest['hub-desktop']['published_at'] = '2026-01-02T03:04:05'
    lab.manifest.write_text(json.dumps(manifest), encoding='utf-8')
    response = lab.client.get(API, params={'hostname': 'PC-001', 'mac_address': MAC}, headers=READ)
    assert response.json()['desktop']['published_at'] is None


def test_catalog_requires_permission_and_exposes_only_version_reference(lab):
    catalog = f'{API}/catalog'
    assert lab.client.get(catalog).status_code == 401
    assert lab.client.get(catalog, headers=TASKS).status_code == 403
    response = lab.client.get(catalog, headers=READ)
    assert response.status_code == 200
    assert response.json() == {
        'desktop': {'version': DESKTOP_VERSION, 'published_at': None},
        'agent': {'version': AGENT_VERSION, 'published_at': None},
    }
    assert not any(key in json.dumps(response.json()) for key in ('sha256', 'url', 'args', 'filename', 'package_id'))


def test_locked_recheck_rejects_desktop_observation_changed_to_target(lab):
    original_create = lab.store.create_task

    def interleave_observation(**kwargs):
        now = int(time.time())
        heartbeat(lab.store, last_seen_at=now, metadata={
            'mac_address': MAC,
            'hub_desktop': {'checked_at': now, 'state': 'installed', 'version': DESKTOP_VERSION},
        })
        return original_create(**kwargs)

    lab.monkeypatch.setattr(lab.store, 'create_task', interleave_observation)
    assert queue(lab).status_code == 409
    assert total_tasks(lab) == 0


def test_invalid_identity_values_are_422(lab):
    for params in [
        {'hostname': '', 'mac_address': MAC},
        {'hostname': 'bad host', 'mac_address': MAC},
        {'hostname': 'PC-001', 'mac_address': '00-00-00-00-00-00'},
        {'hostname': 'PC-001', 'mac_address': 'FF-FF-FF-FF-FF-FF'},
    ]:
        response = lab.client.get(API, params=params, headers=READ)
        assert response.status_code == 422
    assert total_tasks(lab) == 0
