"""Check the inventory backup block set before any recovery process starts."""
import pytest

from scripts.itinvent_pilot.network_backup import checksum, decrypt, validate_blocks


def test_exact_block_set_and_order(tmp_path):
    parts = []
    for index in range(2):
        path = tmp_path / f"block-{index:04d}.cms"
        path.write_bytes(b"fixture")
        parts.append(dict(name=path.name, bytes=7, plain=3, sha256=checksum(path)))
    validate_blocks(tmp_path, parts)
    for invalid in ([], parts[:1], parts[::-1], [parts[0], parts[0]],
                    [parts[0], dict(parts[1], bytes=42)]):
        with pytest.raises(RuntimeError, match="block"):
            next(decrypt([], None, None, tmp_path, invalid))
    (tmp_path / "block-0001.cms").unlink()
    with pytest.raises(RuntimeError, match="block"):
        next(decrypt([], None, None, tmp_path, parts))
