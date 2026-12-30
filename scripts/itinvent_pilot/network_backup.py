"""CMS block helpers used by the inventory backup job."""
import hashlib
import os
import subprocess as sp

CHUNK = 2 ** 20


def require(test, reason):
    if not test:
        raise RuntimeError(reason)


def checksum(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def encrypt(cmd, cms, cert, folder, limit=128*CHUNK, *, source_env=None):
    archive = hashlib.sha256()
    n = 0
    seal = [*cms, "-encrypt", "-stream", "-outform", "DER", "-aes-256-cbc", str(cert)]
    parts = []
    with sp.Popen(cmd, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.DEVNULL, env=source_env) as src:
        with src.stdout:
            while first := src.stdout.read(CHUNK):
                name = f"block-{len(parts):04d}.cms"
                block = folder / name
                length = 0
                with block.open("xb") as f, sp.Popen(seal, stdin=sp.PIPE, stdout=f, stderr=sp.DEVNULL) as enc:
                    with enc.stdin:
                        data = first
                        while data:
                            enc.stdin.write(data)
                            archive.update(data)
                            length += len(data)
                            if length >= limit:
                                break
                            data = src.stdout.read(CHUNK)
                    require(enc.wait() == 0, "encryption failed")
                    f.flush()
                    os.fsync(f.fileno())
                n += length
                size = block.stat().st_size
                require(size > length, "short ciphertext")
                parts.append(dict(name=name, bytes=size, plain=length, sha256=checksum(block)))
                if len(parts) % 4 == 0:
                    print("encrypted parts, MiB", len(parts), n//CHUNK, flush=True)
        require(src.wait() == 0 and n, "remote stream failed")
    return n, archive.hexdigest(), parts


def validate_blocks(folder, parts):
    """Reject missing, extra or reordered segments before streaming into pg_restore."""
    require(isinstance(parts, list) and parts, "empty block manifest")
    expected = {f"block-{i:04d}.cms" for i in range(len(parts))}
    require({p.name for p in folder.iterdir()} == expected, "unexpected block set")
    for i, block in enumerate(parts):
        name = f"block-{i:04d}.cms"
        path = folder / name
        require(isinstance(block, dict) and block.get("name") == name
                and type(block.get("bytes")) is int and 0 < block["bytes"] < 132*CHUNK
                and type(block.get("plain")) is int and 0 < block["plain"] < block["bytes"]
                and not path.is_symlink() and path.is_file() and path.stat().st_size == block["bytes"],
                "invalid backup block")


def decrypt(cms, cert, recovery, folder, parts):
    validate_blocks(folder, parts)
    dec = [*cms, "-decrypt", "-inform", "DER", "-recip", str(cert), "-inkey", str(recovery)]
    for i, block in enumerate(parts):
        name = f"block-{i:04d}.cms"
        path = folder / name
        require(block["name"] == name and path.stat().st_size == block["bytes"]
                and block["bytes"] < 132*CHUNK, "missing or unexpected block")
        ciphertext = path.read_bytes()
        require(hashlib.sha256(ciphertext).hexdigest() == block["sha256"], "ciphertext changed")
        proc = sp.run(dec, input=ciphertext, stdout=sp.PIPE, stderr=sp.DEVNULL, timeout=120)
        del ciphertext
        require(proc.returncode == 0 and len(proc.stdout) == block["plain"], "block decryption failed")
        yield proc.stdout
        del proc
        if (i + 1) % 4 == 0:
            print("verified segments", i+1, flush=True)
