"""Read-only bridge for a previously enrolled machine; never create or reset its identity."""
import hashlib
import json
import re
import stat
import uuid
from dataclasses import dataclass
from pathlib import Path


def _mac(value):
    if not isinstance(value, str) or not re.fullmatch(r'(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}', value):
        return ''
    octets = bytes.fromhex(value.replace('-', ''))
    return value.upper() if any(octets) and not octets[0] & 1 else ''


def _fields(pairs):
    if len(pairs) != len(dict(pairs)):
        raise ValueError('Duplicate inventory identity field')
    return dict(pairs)


def _read(path: Path):
    for node in (*reversed(path.parents), path):
        info = node.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError('Linked inventory identity path')
    if not stat.S_ISREG(info.st_mode) or info.st_size > 1024:
        raise ValueError('Invalid inventory identity file')
    with path.open('rb') as stream:
        raw = stream.read(1025)
    if len(raw) > 1024:
        raise ValueError('Oversized inventory identity')
    data = json.loads(raw.decode('utf-8'), object_pairs_hook=_fields)
    if not isinstance(data, dict) or set(data) != {'Id','AnchorMac'}:
        raise ValueError('Invalid inventory identity fields')
    uid, anchor = data['Id'], _mac(data['AnchorMac'])
    if not isinstance(uid, str) or not re.fullmatch(r'[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}', uid) or not anchor:
        raise ValueError('Invalid inventory identity')
    return uid, anchor


@dataclass(frozen=True)
class RecoveryIdentity:
    path: Path
    uid: str
    anchor: str
    hardware: str

    @classmethod
    def load(cls, root: Path, wmi):
        if not root.is_absolute() or '..' in root.parts:
            raise ValueError('Invalid inventory root')
        path = root / 'inventory_identity.json'
        uid, anchor = _read(path)
        if wmi is None:
            raise ValueError('Hardware identity unavailable')
        rows = wmi.WMI().Win32_ComputerSystemProduct()
        if len(rows) != 1:
            raise ValueError('Hardware identity unavailable')
        hardware = uuid.UUID(str(rows[0].UUID).strip())
        if hardware.int in (0, (1 << 128) - 1):
            raise ValueError('Invalid hardware identity')
        digest = hashlib.sha256(('hub-it/inventory/v1:' + hardware.hex).encode('ascii')).hexdigest()
        return cls(path, uid, anchor, digest)

    def apply(self, payload: dict) -> None:
        if _read(self.path) != (self.uid, self.anchor):
            raise ValueError('Inventory identity changed during recovery')
        runtime = payload['agent_runtime']
        observed = _mac(str(payload.get('mac_address') or '').replace(':', '-'))
        runtime.update(inventory_agent_id=self.uid, inventory_hardware_hash=self.hardware,
                       observed_mac_address=observed, inventory_identity_recovery=True)
        payload['mac_address'] = self.anchor