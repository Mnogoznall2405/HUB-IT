"""Focused optional playback-variant encoding tests."""
from __future__ import annotations

import hashlib
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.chat import video_compress


def test_encode_playback_uses_no_clobber_staging_and_validates_output(tmp_path, monkeypatch):
    source = tmp_path / "source.mp4"
    target = tmp_path / ".variants" / "attachment-play720.mp4"
    payload = b"x" * (1024 * 1024)
    source.write_bytes(payload)
    commands = []

    def fake_run(cmd, **kwargs):
        commands.append((cmd, kwargs))
        assert "-n" in cmd
        assert "libopenh264" in cmd
        assert "+faststart" in cmd
        assert "-protocol_whitelist" in cmd
        output = Path(cmd[-1])
        output.write_bytes(b"optimized")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(video_compress, "_bundled_tool", lambda name: f"/trusted/{name}.exe")
    monkeypatch.setattr(video_compress.subprocess, "run", fake_run)
    monkeypatch.setattr(video_compress, "PLAYBACK_MIN_BYTES", 1)
    monkeypatch.setattr(
        video_compress,
        "_probe_video_info_with_tool",
        lambda path, _ffprobe=None: {"width": 1280, "height": 720, "duration": 2.0} if Path(path).read_bytes() == b"optimized" else {},
    )

    assert video_compress.encode_playback(source, target, 720) is True
    assert target.read_bytes() == b"optimized"
    assert source.read_bytes() == payload
    assert not list(target.parent.glob("*.part"))
    assert commands[0][1]["timeout"] == 300
    assert commands[0][1]["stdout"] is subprocess.DEVNULL
    assert commands[0][1]["stderr"] is subprocess.DEVNULL

    target.write_bytes(b"existing")
    assert video_compress.encode_playback(source, target, 720) is False
    assert target.read_bytes() == b"existing"


@pytest.mark.skipif(
    not os.environ.get("HUBIT_TEST_BUNDLED_FFMPEG_BIN"),
    reason="real bundled ffmpeg subprocesses run only in the explicit local synthetic check",
)
def test_bundled_ffmpeg_generates_valid_playback_variant(tmp_path, monkeypatch):
    tool_dir = Path(os.environ["HUBIT_TEST_BUNDLED_FFMPEG_BIN"])
    ffmpeg = tool_dir / "ffmpeg.exe"
    ffprobe = tool_dir / "ffprobe.exe"
    assert ffmpeg.is_file() and ffprobe.is_file()
    monkeypatch.setattr(video_compress, "_bundled_tool", lambda name: str(tool_dir / f"{name}.exe"))
    monkeypatch.setattr(video_compress, "PLAYBACK_MIN_BYTES", 1)

    source = tmp_path / "source-1080.mp4"
    subprocess.run(
        [
            str(ffmpeg), "-nostdin", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=2",
            "-c:v", "mpeg4", "-q:v", "2", str(source),
        ],
        check=True,
        timeout=60,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    original_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    target = tmp_path / ".variants" / "attachment-play720.mp4"

    assert video_compress.encode_playback(source, target, 720) is True
    assert hashlib.sha256(source.read_bytes()).hexdigest() == original_hash
    info = video_compress.probe_video_info(target)
    assert info["height"] == 720
    assert info["width"] > 0
    assert 1.5 <= float(info["duration"]) <= 2.5
    data = target.read_bytes()
    assert 0 < data.find(b"moov") < data.find(b"mdat")

    published = target.read_bytes()
    assert video_compress.encode_playback(source, target, 720) is False
    assert target.read_bytes() == published
