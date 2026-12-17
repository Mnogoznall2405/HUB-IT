import re
import time
from datetime import datetime

from fastapi import HTTPException

from .agent_package import package_payload, resolve_agent_package
from .install_packages import InstallPackageError, install_task_payload, resolve_install_package


def identity(hostname, mac_address):
    host = hostname.strip().lower()
    mac = mac_address.strip().upper().replace('-', '').replace(':', '')
    if not re.fullmatch(r'[a-z0-9_.-]{1,255}', host) or not re.fullmatch(r'[0-9A-F]{12}', mac) or mac in ('0' * 12, 'F' * 12):
        raise HTTPException(422, 'Invalid computer identity')
    return host, mac


def version(raw):
    if not isinstance(raw, str) or not re.fullmatch(r'[0-9]{1,5}(?:\.[0-9]{1,5}){2,3}', raw):
        return None
    parts = tuple(map(int, raw.split('.')))
    return parts + (0,) * (4 - len(parts))


def published_at(info):
    raw = str(getattr(info, 'published_at', '') or '').strip()
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    return int(parsed.timestamp())


def package(config, product):
    try:
        if product == 'desktop':
            info = resolve_install_package(config.install_manifest_path, 'hub-desktop')
            return info.version, install_task_payload(info), published_at(info)
        info = resolve_agent_package(
            package_path=config.agent_package_path,
            package_url=config.agent_package_url,
            package_sha256=config.agent_package_sha256,
            package_version=config.agent_package_version,
        )
        if info.filename.lower().startswith('hub-it-agent-pilot-'):
            return None, None, None
        return info.expected_version, package_payload(info), None
    except (InstallPackageError, OSError, ValueError, RuntimeError):
        return None, None, None


def observed(target):
    sample = target.get('hub_desktop')
    if not isinstance(sample, dict):
        return None
    stamp = sample.get('checked_at')
    state = sample.get('state')
    value = sample.get('version')
    if (
        type(stamp) is not int
        or not 0 < stamp <= int(time.time())
        or stamp > target['last_seen_at'] + 5
        or state not in ('installed', 'not_registered', 'unknown')
    ):
        return None
    if state == 'installed' and not version(value):
        return None
    return {'checked_at': stamp, 'state': state, 'version': value if state == 'installed' else None}


def reason(target, product, wanted):
    current = version(target['version'])
    if not target['online']:
        return 'offline'
    if target['busy']:
        return 'busy'
    if not current:
        return 'unknown'
    if product == 'desktop' and current < (1, 4, 15, 0):
        return 'unsupported'
    if not version(wanted):
        return 'unavailable'
    if product == 'agent' and current >= version(wanted):
        return 'current' if current == version(wanted) else 'newer'
    sample = observed(target) if product == 'desktop' else None
    if sample and sample['version'] and int(time.time()) - sample['checked_at'] <= 300 and version(sample['version']) >= version(wanted):
        return 'current' if version(sample['version']) == version(wanted) else 'newer'
    return None


def operation(task):
    payload = task.get('payload') or {}
    result = task.get('result') or {}
    if not isinstance(payload, dict) or not isinstance(result, dict):
        return None
    if task.get('command') not in ('install_package', 'self_update'):
        return None
    desktop = task['command'] == 'install_package'
    if desktop and payload.get('package_id') != 'hub-desktop':
        return None
    expected = payload.get('version' if desktop else 'expected_version')
    actual = result.get('installed_version' if desktop else 'current_version')
    verified = bool(
        task['status'] == 'completed'
        and result.get('verified') is True
        and version(actual)
        and version(expected)
        and version(actual) >= version(expected)
        and result.get('phase') in (('installed', 'already_installed') if desktop else ('verified', 'already_current', 'already_updated'))
    )
    return {
        'product': 'desktop' if desktop else 'agent',
        'status': task['status'],
        'created_at': task['created_at'],
        'updated_at': task['updated_at'],
        'delivered_at': task['delivered_at'],
        'acked_at': task['acked_at'],
        'completed_at': task['completed_at'],
        'verified': verified,
        'actual': actual if verified else None,
        'expected': expected if version(expected) else None,
    }


def operation_history(target):
    return [op for row in target['operations'] if (op := operation(row)) is not None]


def latest(history, product):
    return next((op for op in history if op['product'] == product), None)


def awaiting_heartbeat(target, task):
    return bool(
        task
        and task['verified']
        and task['updated_at'] >= target['last_seen_at']
        and version(target['version'])
        and version(task['actual']) > version(target['version'])
    )


def catalog(config):
    result = {}
    for product in ('desktop', 'agent'):
        wanted, _, published = package(config, product)
        result[product] = {'version': wanted if version(wanted) else None, 'published_at': published}
    return result


def preview(store, config, hostname, mac_address):
    host, mac = identity(hostname, mac_address)
    target = store.computer_update_target(host, mac)
    if not target:
        raise HTTPException(409, 'Computer binding unavailable')
    history = operation_history(target)
    data = {
        'version': target['version'],
        'last_seen_at': target['last_seen_at'],
        'online': target['online'],
        'busy': target['busy'],
        'history': history[:12],
        'hub_desktop': observed(target),
        'server_time': int(time.time()),
    }
    for product in ('desktop', 'agent'):
        wanted, _, published = package(config, product)
        task = latest(history, product)
        waiting = product == 'agent' and awaiting_heartbeat(target, task)
        item = {
            'version': wanted if version(wanted) else None,
            'reason': 'awaiting_heartbeat' if waiting else reason(target, product, wanted),
            'task': task,
        }
        if product == 'desktop':
            item['published_at'] = published
        data[product] = item
    return data


def queue(store, config, request):
    host, mac = identity(request.hostname, request.mac_address)
    target = store.computer_update_target(host, mac)
    if not target or target['version'] != request.current_version:
        raise HTTPException(409, 'Computer changed')
    wanted, payload, _ = package(config, request.product)
    if wanted != request.expected_version or reason(target, request.product, wanted):
        raise HTTPException(409, 'Package or computer not ready')
    aid = target['agent_id']
    if request.product == 'agent' and awaiting_heartbeat(target, latest(operation_history(target), 'agent')):
        raise HTTPException(409, 'Waiting for a new Scan heartbeat')
    desktop = request.product == 'desktop'
    command = 'install_package' if desktop else 'self_update'
    key = f'install_package:hub-desktop:{aid}' if desktop else f'self_update:{aid}'
    task = store.create_task(
        agent_id=aid,
        command=command,
        payload=payload,
        ttl_days=config.task_ttl_days,
        dedupe_key=key,
        computer_guard={
            'host': host,
            'mac': mac,
            'version': request.current_version,
            'desktop_snapshot': target.get('hub_desktop') if request.product == 'desktop' else None,
        },
    )
    if task.get('agent_id') != aid or task.get('status') != 'queued' or task.get('command') != command or not task.get('id'):
        raise HTTPException(409, 'Task not queued')
    return {'status': 'queued', 'product': request.product, 'version': wanted}
