import re
from collections import Counter
from functools import cached_property

from backend.services import inventory_health

UNKNOWN = 'Нет данных'
NO_ROOM = 'Без помещения'


def block(value):
    return value if isinstance(value, dict) else {}


def rows(value):
    return value if isinstance(value, list) else []


def text(value):
    return value.strip()[:160] if isinstance(value, str) else ''


def version(value):
    raw = text(value)
    if not re.fullmatch(r'[0-9]{1,5}(?:\.[0-9]{1,5}){2,3}', raw):
        return None
    return (tuple(map(int, raw.split('.'))) + (0,))[:4]


def number(value):
    if type(value) in (int, float) and value == value:
        return value
    return None


def stamp(value, now):
    return value if type(value) is int and 0 < value <= now else 0


def _match(entries):
    best_key = None
    best_text = None
    bad_match = False
    matched = False
    malformed = False
    for item in entries:
        if not isinstance(item, dict):
            malformed = True
            continue
        name = text(item.get('display_name'))
        if not name:
            malformed = True
            continue
        if item.get('scope') == 'portable':
            continue
        if name.casefold() in ('hub desktop', 'hub-it desktop'):
            matched = True
            parsed = version(item.get('display_version'))
            if parsed:
                if best_key is None or parsed > best_key:
                    best_key, best_text = parsed, text(item.get('display_version'))
            else:
                bad_match = True
    return best_key, best_text, bad_match, matched, malformed


class SoftwareSnapshot(dict):
    # Only wraps the existing immutable in-memory list cache; never write this to the store.
    @cached_property
    def desktop_match(self):
        return _match(rows(self.get('items')))


def cache_row(row):
    result = dict(row)
    software = row.get('software_inventory')
    if isinstance(software, dict) and not isinstance(software, SoftwareSnapshot):
        result['software_inventory'] = SoftwareSnapshot(software)
    return result


def desktop(row, now):
    software = block(row.get('software_inventory'))
    runtime = block(row.get('agent_runtime'))
    observation = block(runtime.get('hub_desktop'))
    observed_at = stamp(observation.get('checked_at'), now)
    obs_state = observation.get('state')
    obs_version = text(observation.get('version'))
    obs_key = version(obs_version)
    obs_positive = bool(observed_at and obs_state == 'installed' and obs_key)

    collected_at = stamp(software.get('collected_at'), now)

    def result(version_text, checked, state, source):
        return {'version': version_text, 'checked_at': checked or None, 'state': state, 'source': source}

    # A fresh positive agent observation newer than any inventory is conclusive:
    # no software parsing or comparison can contradict it.
    if obs_positive and observed_at > collected_at:
        return result(obs_version, observed_at, 'installed', 'agent')

    items = software.get('items')
    entries = items if isinstance(items, list) else []
    partial = bool(
        not isinstance(items, list)
        or software.get('partial')
        or software.get('truncated')
        or software.get('error')
    )
    if isinstance(software, SoftwareSnapshot):
        best_key, best_text, bad_match, matched, malformed = software.desktop_match
    else:
        best_key, best_text, bad_match, matched, malformed = _match(entries)

    count = number(software.get('count'))
    if count is None:
        count = number(software.get('total_count'))
    complete = bool(count is None or count == len(entries))
    usable = bool(collected_at and not partial and not bad_match and not malformed and complete)
    inv_positive = bool(usable and best_key)
    explicit_empty = bool(isinstance(items, list) and not entries and count == 0)

    if obs_positive and inv_positive:
        if obs_key == best_key or observed_at == collected_at:
            if obs_key == best_key:
                if observed_at >= collected_at:
                    return result(obs_version, observed_at, 'installed', 'agent')
                return result(best_text, collected_at, 'installed', 'inventory')
            high = obs_version if obs_key > best_key else best_text
            return result(high, observed_at, 'unknown', 'conflict')
        if observed_at > collected_at:
            return result(obs_version, observed_at, 'installed', 'agent')
        return result(best_text, collected_at, 'installed', 'inventory')
    if obs_positive:
        if usable and not matched and collected_at > observed_at and (entries or explicit_empty):
            return result(None, collected_at, 'absent', 'inventory')
        return result(obs_version, observed_at, 'installed', 'agent')
    if observed_at and obs_state in ('unknown', 'not_registered') and observed_at >= collected_at:
        return result(None, observed_at, 'unknown', 'agent')
    if inv_positive:
        if observed_at >= collected_at and obs_state in ('unknown', 'not_registered'):
            return result(best_text, collected_at, 'unknown', 'inventory')
        return result(best_text, collected_at, 'installed', 'inventory')
    if observed_at >= collected_at and obs_state in ('unknown', 'not_registered'):
        return result(None, observed_at, 'unknown', 'agent')
    if usable and not matched and (entries or explicit_empty):
        return result(None, collected_at, 'absent', 'inventory')
    checked = max(observed_at, collected_at)
    return result(None, checked, 'unknown', 'agent' if observed_at >= collected_at and observed_at else 'inventory')


def _bool(value):
    return value if type(value) is bool else None


def _last_seen_age(row, now):
    seen = stamp(row.get('last_seen_at'), now)
    return now - seen if seen else None


def _account_flags(snapshot, now):
    flags = set()
    if block(block(snapshot).get('policy')).get('auto_logon') is True:
        flags.add('account_auto_logon')
    for account in rows(block(snapshot).get('items')):
        if not isinstance(account, dict) or account.get('kind') != 'local' or account.get('enabled') is not True:
            continue
        if account.get('password_required') is False:
            flags.add('account_optional')
            if account.get('direct_admin') is True:
                flags.add('account_admin_optional')
        last_set = stamp(account.get('password_last_set'), now)
        if not last_set:
            flags.add('account_no_date')
        if account.get('locked') is True:
            flags.add('account_locked')
        if last_set and now - last_set > 180 * 86400:
            flags.add('account_old')
        if account.get('password_expires') is False:
            flags.add('account_never_expires')
    return sorted(flags)


def facts(row, now, targets):
    result = {}
    runtime = block(row.get('agent_runtime'))
    os_info = block(row.get('os_info'))
    security = block(row.get('security'))
    defender = block(security.get('defender'))
    ops = block(row.get('ops_health'))
    profiles = block(row.get('user_profile_sizes'))
    info = desktop(row, now)
    scan_state = inventory_health.scan_observation(runtime, now)
    agent_version = text(runtime.get('agent_version'))
    result.update({
        'agent_version': agent_version,
        'os_name': text(os_info.get('caption')) or text(os_info.get('release')),
        'desktop_version': info['version'],
        'desktop_checked_at': info['checked_at'],
        'desktop_state': info['state'],
        'desktop_source': info['source'],
        'last_full_snapshot_at': stamp(row.get('last_full_snapshot_at'), now) or None,
        'system_serial': text(row.get('system_serial')),
        'ws_connected': _bool(runtime.get('inventory_ws_connected')),
        'scan_state': scan_state.get('state'),
        'scan_alive': scan_state.get('alive'),
        'defender_realtime': _bool(defender.get('realtime')),
        'profile_bytes': profiles.get('total_size_bytes') if type(profiles.get('total_size_bytes')) in (int, float) else None,
        'disk_free_gb': number(ops.get('system_drive_free_gb')),
    })
    flags = []
    status = text(row.get('status')).casefold()
    if status == 'online':
        flags.append('online')
    elif status == 'offline':
        flags.append('offline')

    checked = info['checked_at'] if type(info['checked_at']) is int else 0
    published = targets.get('published', 0) if type(targets.get('published', 0)) is int else 0
    fresh = bool(checked and now - checked <= 300 and checked >= published)
    desktop_target = version(targets.get('desktop'))
    agent_target = version(targets.get('agent'))
    if fresh and info['state'] == 'absent':
        flags.append('desktop_missing')
    age = _last_seen_age(row, now)
    identity_conflict = bool(
        block(row.get('inventory_identity')).get('conflict')
        or row.get('identity_conflict')
        or (number(row.get('merged_hosts_count')) or 0) > 1
        or row.get('alias_macs')
    )
    actionable = bool(
        status == 'online'
        and not row.get('is_hidden')
        and not identity_conflict
        and age is not None
        and age <= 300
    )
    if (
        actionable
        and fresh
        and info['state'] == 'installed'
        and desktop_target
        and version(info['version'])
        and version(info['version']) < desktop_target
    ):
        flags.append('desktop_update')
    if actionable and agent_target and version(agent_version) and version(agent_version) < agent_target:
        flags.append('agent_update')
    if 'desktop_update' in flags or 'agent_update' in flags:
        flags.append('updates')

    free = number(ops.get('system_drive_free_gb'))
    percent = number(ops.get('system_drive_percent'))
    if ops.get('low_disk') is True or ops.get('system_drive_low_disk') is True or row.get('low_disk') is True or (free is not None and free < 10) or (percent is not None and percent >= 95):
        flags.append('disk')
    if scan_state.get('alive') is False or scan_state.get('state') in ('unconfirmed', 'stale'):
        flags.append('scan')
    if result['defender_realtime'] is False:
        flags.append('protection')
    if ops.get('pending_reboot') is True or row.get('pending_reboot') is True:
        flags.append('reboot')
    if targets.get('include_accounts'):
        flags.extend(_account_flags(row.get('windows_accounts'), now))
    full_at = result['last_full_snapshot_at']
    if not full_at or now - full_at > 24 * 60 * 60:
        flags.append('stale')
    if row.get('is_unassigned') is True:
        flags.append('unassigned')
    if row.get('has_hardware_changes') is True or (number(row.get('changes_count_30d')) or 0) > 0:
        flags.append('changed')
    bad_smart = {'warning', 'fail', 'failed', 'critical', 'unhealthy'}
    if any(text(drive.get('health_status')).casefold() in bad_smart for drive in rows(row.get('storage')) if isinstance(drive, dict)):
        flags.append('smart')
    if age is None or age > 24 * 60 * 60:
        flags.append('silent')
    dead_letters = any((number(runtime.get(key)) or 0) > 0 for key in ('inventory_dead_letter_depth', 'scan_dead_letter_depth'))
    if dead_letters:
        flags.append('dead_letters')
    if any(flag in flags for flag in ('disk', 'scan', 'protection', 'reboot', 'stale', 'unassigned', 'smart', 'silent', 'dead_letters')):
        flags.append('attention')
    result['flags'] = flags
    return result


def _room(row):
    return text(row.get('location_name')) or NO_ROOM


def _version_match(item, needle):
    if not needle or not re.fullmatch(r'[0-9.]{1,32}', needle):
        return True
    return needle in text(item.get('agent_version')) or needle in text(item.get('desktop_version'))


def _software_names(row):
    software = block(row.get('software_inventory'))
    seen = set()
    for item in rows(software.get('items')):
        if not isinstance(item, dict):
            continue
        name = text(item.get('display_name'))
        key = name.casefold()
        if name and key not in seen:
            seen.add(key)
            yield name


def _drive_label(row):
    drives = [text(item.get('health_status')) for item in rows(row.get('storage')) if isinstance(item, dict) and text(item.get('health_status'))]
    if not drives:
        return UNKNOWN
    priority = ('critical', 'failed', 'fail', 'unhealthy', 'warning')
    lowered = [value.casefold() for value in drives]
    for wanted in priority:
        if wanted in lowered:
            return drives[lowered.index(wanted)]
    return drives[0]


def _memory_label(row):
    memory = block(row.get('memory'))
    total = number(memory.get('total_gb')) or number(row.get('ram_gb'))
    return f'{total:g} GB' if total is not None else UNKNOWN


def select_records(records, now, options):
    room = text(options.get('room')).casefold()
    scoped = [row for row in records if isinstance(row, dict) and (not room or _room(row).casefold() == room)]
    needs_facts = bool(options.get('summary') or options.get('quick') or options.get('version_q'))
    if not needs_facts:
        return scoped, None

    enriched = [{**row, **facts(row, now, options)} for row in scoped]
    needle = text(options.get('version_q'))
    enriched = [row for row in enriched if _version_match(row, needle)]
    quick = text(options.get('quick'))
    filtered = [row for row in enriched if not quick or quick in row['flags']]
    if not options.get('summary'):
        return filtered, None

    summary_rows = enriched
    branches = Counter(text(row.get('branch_name')) or UNKNOWN for row in summary_rows)
    rooms = {}
    for row in summary_rows:
        branch = text(row.get('branch_name')) or UNKNOWN
        rooms.setdefault(branch, Counter())[_room(row)] += 1
    software_counts = {}
    if options.get('analytics'):
        for row in summary_rows:
            for name in _software_names(row):
                key = name.casefold()
                if key not in software_counts:
                    software_counts[key] = [name, 0]
                software_counts[key][1] += 1
    counts = Counter(flag for row in summary_rows for flag in row['flags'])
    summary = {
        'total': len(summary_rows),
        'counts': dict(counts),
        'branches': dict(branches),
        'rooms': {branch: dict(values) for branch, values in rooms.items()},
        'versions': dict(Counter(text(row.get('agent_version')) or UNKNOWN for row in summary_rows)),
        'windows': dict(Counter(text(row.get('os_name')) or UNKNOWN for row in summary_rows)),
        'outlook': dict(Counter(text(row.get('outlook_status')) or UNKNOWN for row in summary_rows)),
        'desktop_versions': dict(Counter(text(row.get('desktop_version')) or UNKNOWN for row in summary_rows)),
        'drives': dict(Counter(_drive_label(row) for row in summary_rows)),
        'memory': dict(Counter(_memory_label(row) for row in summary_rows)),
        'software': [
            {'name': name, 'count': count}
            for name, count in sorted(software_counts.values(), key=lambda item: (-item[1], item[0].casefold()))[:12]
        ],
    }
    return filtered, summary


COMMON_DETAIL_FIELDS = {
    'mac_address', 'hostname', 'status', 'last_seen_at', 'is_hidden', 'hidden_at',
    'last_full_snapshot_at', 'last_inventory_refresh_id', 'agent_runtime', 'diagnostics',
    'database_id', 'database_name', 'branch_no', 'branch_name', 'location_name', 'branch_source',
    'assignment_source', 'is_unassigned', 'inventory_inv_no', 'inventory_model_name', 'it_object_ref',
    'user_login', 'user_full_name', 'timestamp', 'age_seconds', 'inventory_identity', 'system_serial',
    'ip_primary', 'ip_list', 'network_link', 'ops_health', 'os_info', 'cpu_model', 'ram_gb',
    'current_user', 'ram_used_percent', 'cpu_load_percent', 'uptime_seconds', 'last_reboot_at', 'report_type',
    'last_change_at', 'changes_count_30d', 'has_hardware_changes',
}

SECTION_FIELDS = {
    'overview': set(),
    'system': {
        'network', 'monitors', 'usb_devices', 'recent_changes', 'storage', 'hardware_passport',
        'logical_disks', 'memory', 'cpu', 'motherboard', 'bios', 'display', 'printers', 'battery',
        'resource_history',
    },
    'files': {'user_profile_sizes', 'outlook'},
    'security': {'security', 'updates', 'windows_accounts'},
    'software': {'software_inventory', 'software_history'},
    'agent': {'resource_history', 'last_full_collection', 'hardware_passport', 'network', 'recent_changes', 'storage', 'monitors'},
}


def project(row, section, now):
    if section == 'full':
        return dict(row)
    allowed = set(COMMON_DETAIL_FIELDS) | SECTION_FIELDS.get(section, set())
    result = {key: row[key] for key in allowed if key in row}
    if section == 'files':
        result.update({key: row[key] for key in row if key.startswith('outlook_')})
    if section not in ('full', 'system', 'agent'):
        for key in ('changes_count_30d', 'has_hardware_changes', 'last_change_at'):
            result.pop(key, None)
    result['desktop_observation'] = desktop(row, now)
    return result
