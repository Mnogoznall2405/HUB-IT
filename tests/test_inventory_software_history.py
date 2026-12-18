from backend.services.inventory_software_history import LIMIT, apply


def item(name='Writer', version='1', **fields):
    return dict(display_name=name, display_version=version, publisher='Vendor', **fields)


def update(previous, at, items, **fields):
    snapshot = dict(items=items, collected_at=at, **fields)
    merged = {**previous, 'software_inventory': snapshot}
    apply(previous, merged, snapshot, 10000)
    return merged


def test_baseline_normalization_and_exact_version_switch():
    first = update({}, 1, [item(), item('Reader')])
    assert first['software_history']['state'] == 'baseline'
    same = update(first, 2, [item(' reader '), item('WRITER'), item('writer')])
    assert not same['software_history']['events']
    changed = update(same, 3, [item('Writer', '2'), item('Editor')])
    events = changed['software_history']['events']
    assert [(e['name'], e['kind']) for e in events] == [('Editor', 'appeared'), ('reader', 'missing'), ('Writer', 'version')]
    assert (events[-1]['before'], events[-1]['after'], events[-1]['at']) == ('1', '2', 3)
    assert update(changed, 4, [item('Writer','2'), item('Editor')])['software_history']['events'] == events
    assert not same['software_history']['events']


def test_parallel_versions_unknown_version_and_distinct_scopes():
    first = update({}, 1, [item(), item(version='2'), item('App', ''), item(scope='store')])
    second = update(first, 2, [item(), item(version='3'), item('App', '1'), item(version='5', scope='store')])
    events = second['software_history']['events']
    assert [(e['kind'], e.get('before'), e.get('after')) for e in events] == [
        ('metadata', '', '1'), ('appeared', None, '3'), ('missing', '2', None), ('version', '1', '5')]
    assert events[-1]['scope'] == 'store'


def test_stale_and_incomplete_snapshots_do_not_fabricate_history():
    first = update({}, 10, [item()])
    for at in (10, 7, None, True, 10001):
        assert update(first, at, [item('Bogus')]) == first
    for items, flags in [([], {}), ([None], {}), ([item()] * 2500, {}), ([item()], {'partial': True}),
                         ([item()], {'truncated': True}), ([item()], {'error': 'failed'}), ([item()], {'count': 2})]:
        skipped = update(first, 11, items, **flags)
        assert skipped['software_history']['state'] == 'incomplete'
        assert not update(skipped, 12, [item('New')])['software_history']['events']


def test_portable_is_independent_and_requires_two_complete_lists():
    before = update({}, 1, [item()], portable={'items': [item(version='4')]})
    after = update(before, 2, [item(version='2')], portable={'items': [item(version='5')]})
    assert [(e['scope'], e['after']) for e in after['software_history']['events']] == [('machine', '2'), ('portable', '5')]
    for files in (None, {'items': [], 'truncated': True}):
        observed = update(before, 2, [item(version='2')], portable=files)
        assert not observed['software_history']['portable_compared']
        assert [e['scope'] for e in observed['software_history']['events']] == ['machine']


def test_retention_and_allowlist():
    state = update({}, 1, [item()])
    for at in range(2, LIMIT + 6):
        state = update(state, at, [item(version=str(at), install_location='private-path')])
    events = state['software_history']['events']
    assert len(events) == LIMIT and events[0]['at'] == LIMIT + 5
    assert 'private-path' not in str(events)
