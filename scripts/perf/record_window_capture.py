"""Capture a top-level window of a process into timestamped JPEG frames plus an optional MP4.

Used for startup-UX acceptance where CDP is unavailable (packaged upstream OpenCode Desktop).
Frames are read with PrintWindow(PW_RENDERFULLCONTENT), so capture does not depend on the
interactive console being unlocked or the window staying foreground; GPU-accelerated targets
may need their software-rendering switch to produce non-black frames. Timestamps use one
epoch-ms clock so frames line up with the startup probe evidence.
"""

import argparse
import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import struct
import subprocess
import sys
import time

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32

EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
PW_RENDERFULLCONTENT = 2


def window_rects(pid):
    found = []

    @EnumWindowsProc
    def callback(hwnd, _lparam):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if (pid and owner.value != pid) or not user32.IsWindowVisible(hwnd):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length == 0:
            return True
        rect = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        if rect.right - rect.left < 200 or rect.bottom - rect.top < 150:
            return True
        title = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, title, length + 1)
        found.append({"hwnd": hwnd, "title": title.value,
                      "rect": (rect.left, rect.top, rect.right, rect.bottom)})
        return True

    user32.EnumWindows(callback, 0)
    return found


def print_window(hwnd, width, height):
    from PIL import Image
    window_dc = user32.GetWindowDC(hwnd)
    memory_dc = gdi32.CreateCompatibleDC(window_dc)
    bitmap = gdi32.CreateCompatibleBitmap(window_dc, width, height)
    gdi32.SelectObject(memory_dc, bitmap)
    try:
        if not user32.PrintWindow(hwnd, memory_dc, PW_RENDERFULLCONTENT):
            return None
        header = ctypes.create_string_buffer(40)
        struct.pack_into("<IiiHHIIiiII", header, 0, 40, width, -height, 1, 32, 0, 0, 0, 0, 0, 0)
        pixels = ctypes.create_string_buffer(width * height * 4)
        if not gdi32.GetDIBits(memory_dc, bitmap, 0, height, pixels, header, 0):
            return None
        return Image.frombuffer("RGBA", (width, height), pixels, "raw", "BGRA")
    finally:
        user32.ReleaseDC(hwnd, window_dc)
        gdi32.DeleteDC(memory_dc)
        gdi32.DeleteObject(bitmap)


def encode_video(frames, out_dir):
    try:
        import imageio_ffmpeg
    except ImportError:
        return None
    if len(frames) < 2:
        return None
    listing = out_dir / "frames.txt"
    lines = []
    for current, following in zip(frames, frames[1:] + [None]):
        duration = ((following["t"] if following else current["t"] + 500) - current["t"]) / 1000
        lines += [f"file 'frames/{current['file']}'", f"duration {max(duration, 0.001):.3f}"]
    lines.append(f"file 'frames/{frames[-1]['file']}'")
    listing.write_text("\n".join(lines) + "\n", encoding="ascii")
    video = out_dir / "capture.mp4"
    subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error", "-f", "concat", "-safe", "0",
                    "-i", str(listing), "-vf", "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2", "-pix_fmt", "yuv420p",
                    str(video)], cwd=out_dir, check=True, timeout=300)
    return video.name


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pid", type=int, required=True, help="owner process id; 0 accepts any process")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--duration", type=float, default=30.0)
    parser.add_argument("--interval", type=float, default=0.2)
    parser.add_argument("--title", default=None, help="case-insensitive substring the window title must contain")
    args = parser.parse_args()
    if sys.platform != "win32":
        parser.error("Windows only")

    args.out.mkdir(parents=True, exist_ok=True)
    frames_dir = args.out / "frames"
    frames_dir.mkdir(exist_ok=True)
    started = time.time()
    deadline = started + args.duration
    frames = []
    black = 0
    while time.time() < deadline:
        candidates = window_rects(args.pid)
        if args.title:
            candidates = [c for c in candidates if args.title.lower() in c["title"].lower()]
        now = int(time.time() * 1000)
        if candidates:
            target = candidates[0]
            left, top, right, bottom = target["rect"]
            width, height = right - left, bottom - top
            image = print_window(target["hwnd"], width, height)
            if image is not None:
                lum = image.convert("L")
                histogram = lum.histogram()
                mean = sum(i * c for i, c in enumerate(histogram)) / (width * height)
                black += mean < 2
                file = f"{len(frames):04d}.jpg"
                image.convert("RGB").save(frames_dir / file, "JPEG", quality=72)
                frames.append({"file": file, "t": now, "title": target["title"],
                               "rect": target["rect"], "meanLuma": round(mean, 1)})
        time.sleep(args.interval)
    evidence = {"pid": args.pid, "frames": frames, "blackFrames": black,
                "startedEpochMs": int(started * 1000), "frameCount": len(frames)}
    (args.out / "capture.json").write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    video = encode_video(frames, args.out)
    print(json.dumps({"frames": len(frames), "blackFrames": black, "video": video, "out": str(args.out)}))
    return 0 if frames else 1


if __name__ == "__main__":
    raise SystemExit(main())
