"""Bounded changes between software observations, not proof of installation times."""
from itertools import islice


LIMIT = 100


def _text(value):
    return ' '.join(value.split()) if isinstance(value, str) else ''


def _index(snapshot, *, portable=False):
    if not isinstance(snapshot, dict) or any(snapshot.get(k) for k in ('truncated', 'partial', 'error')):
        return None
    items = snapshot.get('items')
    if not isinstance(items, list) or (not portable and not 0 < len(items) < 2500) or (portable and len(items) > 256):
        return None
    for field in ('count', 'total_count'):
        if field in snapshot and (type(snapshot[field]) is not int or snapshot[field] != len(items)):
            return None
    index = {}
    for item in items:
        if not isinstance(item, dict) or not (name := _text(item.get('display_name'))):
            return None
        if any(item.get(k) is not None and not isinstance(item[k], str) for k in ('publisher', 'display_version', 'scope')):
            return None
        publisher = _text(item.get('publisher'))
        scope = 'portable' if portable else _text(item.get('scope')).casefold() or 'machine'
        if not portable and scope not in ('machine', 'user', 'store'):
            return None
        key = (scope, name.casefold(), publisher.casefold())
        version = _text(item.get('display_version'))
        index.setdefault(key, {})[version.casefold()] = (name, publisher, version)
    return index


def _changes(before, after, at):
    for key in sorted(before.keys() | after.keys()):
        old, new = before.get(key, {}), after.get(key, {})
        removed, added = old.keys() - new.keys(), new.keys() - old.keys()
        if not removed and not added:
            continue
        name, publisher, _ = next(iter((new or old).values()))
        base = {'at': at, 'name': name[:200], 'publisher': publisher[:160], 'scope': key[0]}
        # Do not guess a pairing if multiple versions of one product coexist.
        if len(old) == len(new) == 1:
            source = old[next(iter(removed))][2]
            target = new[next(iter(added))][2]
            yield {**base, 'kind': 'version' if source and target else 'metadata',
                   'before': source[:96], 'after': target[:96]}
            continue
        for version in sorted(added):
            yield {**base, 'kind': 'appeared', 'after': new[version][2][:96]}
        for version in sorted(removed):
            yield {**base, 'kind': 'missing', 'before': old[version][2][:96]}


def _stamp(snapshot, now):
    value = snapshot.get('collected_at') if isinstance(snapshot, dict) else None
    return value if type(value) is int and 0 < value <= now else None


def apply(previous: dict | None, merged: dict, snapshot: dict, now: int) -> None:
    """Called inside the host merge lock, only for a full report carrying software."""
    previous = previous or {}
    prior = previous.get('software_inventory')
    at, prior_at = _stamp(snapshot, now), _stamp(prior, now)
    if prior_at and (not at or at <= prior_at):
        merged['software_inventory'] = prior
        return
    prior_history = previous.get('software_history') or {}
    prior_events = prior_history.get('events', []) if isinstance(prior_history, dict) else []
    events = prior_events[:LIMIT] if isinstance(prior_events, list) else []
    result = {'events': events, 'state': 'incomplete', 'portable_compared': False}
    merged['software_history'] = result
    current = _index(snapshot) if at else None
    if current is None:
        return
    old = _index(prior) if prior_at else None
    if old is None:
        result['state'] = 'baseline'
        return
    old_files = _index(prior.get('portable'), portable=True)
    new_files = _index(snapshot.get('portable'), portable=True)
    if old_files is not None and new_files is not None:
        old.update(old_files)
        current.update(new_files)
        result['portable_compared'] = True
    changes = list(islice(_changes(old, current, at), LIMIT + 1))
    result.update(state='compared', compared_from=prior_at, events=(changes + events)[:LIMIT])
