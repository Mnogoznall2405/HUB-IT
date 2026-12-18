"""Decide the next manual maintenance step from one consistent, read-only snapshot."""
import re


SOURCE = '1.4.26'
TARGET = '1.4.37'
TARGET_EXE = '435106a6c398965b3b1ec46861701489791d6db4dc3fafd5f92db35adbc7eb2e'
MSI = '5238cbbe674aa97eb7a8432fe9624b2b4c154c168f6e21fe2921c31892125803'
GATE = 'e8d5a0104f2cbaf8a02cb2ae159c3db788c3a03b05a283af3e9a47617fed8cc9'
RECOVERY = 'dd39c72e42ab6f39ca991e25dc4dd91c5ceb0645b1ea168aabbcb1f33b9798f3'
PINS = 'fd85a450c1ec270227494f5a28362412b126b4d66d4b70352ad9858ed6ede52c'


def _stamp(value, now):
    return type(value) is int and 0 < value <= now


def _after(row, receipt, baseline, now):
    if not isinstance(receipt, dict):
        return 'MISSING_RECEIPT'
    start, finish = receipt.get('started'), receipt.get('finished')
    if not (_stamp(start, now) and _stamp(finish, now) and baseline['captured'] < start <= finish):
        return 'INVALID_TIME'
    if (receipt.get('host') != row['host'] or receipt.get('binding') != row['binding']
            or receipt.get('anchor') != row['anchor'] or receipt.get('msi') != MSI
            or receipt.get('exe') != TARGET_EXE or type(receipt.get('exit')) is not int
            or receipt['exit'] != 0 or receipt.get('task_ok') is not True):
        return 'INSTALL_NOT_CONFIRMED'
    if row.get('enrolled') is not True or row.get('identity_ok') is not True:
        return 'IDENTITY_MISMATCH'
    if (not re.fullmatch('[0-9a-f]{64}', str(receipt.get('identity', '')))
            or row.get('identity') != receipt['identity']):
        return 'IDENTITY_MISMATCH'
    full, seen, scan, ack = (row.get(k) for k in ('full','seen','scan','ack'))
    if not all(_stamp(t, now) for t in (full,seen,scan)) or not (finish < full < seen and finish < scan):
        return 'WAIT_NEW_REPORTS'
    if not (row.get('delivery') == 'ack' and _stamp(ack, now) and full <= ack <= seen):
        return 'WAIT_ACK'
    if row.get('last_failure') is not None and not (_stamp(row['last_failure'], now) and row['last_failure'] < start):
        return 'DELIVERY_FAILURE'
    return 'ACCEPTED'


def decide(hosts, baseline, snapshot, receipts):
    now = snapshot['observed']
    if (type(now) is not int or not _stamp(baseline['captured'], now) or len(hosts) != 5
            or len(set(hosts)) != 5 or set(baseline['bindings']) != set(hosts)
            or not set(receipts) <= set(hosts) or not isinstance(snapshot['rows'], list)):
        raise ValueError('Invalid wave inputs')
    grouped = {host: [] for host in hosts}
    for row in snapshot['rows']:
        grouped[row['host']].append(row)
    states = {}
    for host in hosts:
        if len(grouped[host]) != 1:
            states[host] = 'MISSING_OR_DUPLICATE'
            continue
        row = grouped[host][0]
        bound = baseline['bindings'][host]
        if (not all(re.fullmatch('[0-9a-f]{64}', str(bound.get(k,''))) and row.get(k) == bound[k]
                    for k in ('anchor','binding')) or row.get('bound') is not True):
            states[host] = 'BINDING_CHANGED'
        elif row.get('healthy') is not True:
            states[host] = 'UNHEALTHY'
        elif row.get('scan_version') != row.get('inventory_version'):
            states[host] = 'VERSION_DISAGREEMENT'
        elif row.get('scan_version') == TARGET:
            states[host] = _after(row, receipts.get(host), baseline, now)
        elif (row.get('scan_version') == SOURCE and row.get('enrolled') is False
              and row.get('source_ok') is True and host not in receipts):
            states[host] = 'SOURCE_READY'
        else:
            states[host] = 'UNEXPECTED_SOURCE_OR_ROLLBACK'
    accepted = [h for h in hosts if states[h] == 'ACCEPTED']
    blocked = [h for h in hosts if states[h] not in ('ACCEPTED','SOURCE_READY')]
    reason = None
    if snapshot.get('pilot_ok') is not True:
        reason = 'PILOT'
    elif blocked:
        reason = 'CHECK_HOSTS'
    elif accepted != hosts[:len(accepted)]:
        reason = 'OUT_OF_ORDER'
    elif any(receipts[b]['started'] <= receipts[a]['finished'] for a,b in zip(accepted,accepted[1:])):
        reason = 'OVERLAPPING_INSTALLS'
    complete = not reason and len(accepted) == len(hosts)
    return dict(states=states, hold=reason, complete=complete,
                next_host=None if reason or complete else hosts[len(accepted)])