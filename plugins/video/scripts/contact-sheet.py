#!/usr/bin/env python
"""Tile frames from a video into one PNG with each frame's timestamp burned in.

Pick frames with --times, --every N, or --at-beats beats.json (downbeats by
default). --between adds the midpoint between each pair of picked times, which
is where empty-frame flashes and half-finished transitions show up.
"""

from __future__ import annotations

import json
import math
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, ffprobe, inside, main_wrapper, need, parse_times, rel, resolve_input, run,
    workspace_root,
)

EPILOG = """examples:
  python contact-sheet.py renders/a-1080p.mp4 --at-beats beats.json --between
  python contact-sheet.py renders/a-1080p.mp4 --times 0.19,2.51,4.83,5.9
  python contact-sheet.py renders/a-1080p.mp4 --every 0.5 --cols 6 --out renders/a-every.png
"""


def pick_times(args, ws: Path, duration: float) -> list[tuple[float, str]]:
    picked: list[tuple[float, str]] = []
    if args.times:
        picked += [(t, "") for t in parse_times(args.times)]
    if args.every:
        n = int(math.floor(duration / args.every)) + 1
        picked += [(round(i * args.every, 3), "") for i in range(n)]
    if args.at_beats:
        data = json.loads(resolve_input(ws, args.at_beats).read_text())
        if args.beats_kind == "downbeats":
            picked += [(t, f"bar {i + 1}") for i, t in enumerate(data.get("downbeats", []))]
        elif args.beats_kind == "beats":
            picked += [(g["t"], f"beat {g['beat']}") for g in data.get("grid", [])]
        else:
            picked += [(s["t"], "section") for s in data.get("sections", [])]
    if not picked:
        raise ScriptError("pick frames with --times, --every, or --at-beats")
    if args.include_end:
        picked.append((duration, "end"))
    picked = sorted({round(t, 3): lbl for t, lbl in picked}.items())
    if args.between:
        mids = [((a[0] + b[0]) / 2, "between") for a, b in zip(picked, picked[1:])]
        picked = sorted(picked + mids)
    out = []
    for t, lbl in picked:
        if t < 0 or t > duration + 0.05:
            continue
        out.append((min(t, max(0.0, duration - 0.04)), lbl))
    if len(out) > args.max_frames:
        raise ScriptError(f"{len(out)} frames requested; raise --max-frames or pick fewer")
    return out


def grab(video: Path, t: float, width: int, dst: Path, duration: float) -> bool:
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{t:.3f}", "-i", str(video),
         "-frames:v", "1", "-vf", f"scale={width}:-2", str(dst)], check=False)
    if dst.exists() and dst.stat().st_size > 0:
        return True
    # seeking at the very end yields nothing; take the last decodable frame instead
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-sseof", "-0.25", "-i", str(video),
         "-update", "1", "-vf", f"scale={width}:-2", str(dst)], check=False)
    return dst.exists() and dst.stat().st_size > 0


def load_font(size: int):
    from PIL import ImageFont
    for path in ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                 "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def build_sheet(frames: list[tuple[float, str, Path | None]], tile_w: int, cols: int, out: Path,
                title: str) -> tuple[int, int]:
    from PIL import Image, ImageDraw

    sizes = []
    for _, _, p in frames:
        if p:
            with Image.open(p) as im:
                sizes.append(im.size)
    tile_h = max((h for _, h in sizes), default=int(tile_w * 9 / 16))
    label_h = max(22, tile_w // 14)
    pad = 8
    head = label_h + pad
    cols = max(1, min(cols, len(frames)))
    rows = math.ceil(len(frames) / cols)
    W = pad + cols * (tile_w + pad)
    H = head + pad + rows * (tile_h + label_h + pad)
    sheet = Image.new("RGB", (W, H), (24, 24, 24))
    draw = ImageDraw.Draw(sheet)
    font = load_font(int(label_h * 0.62))
    draw.text((pad, pad // 2 + 2), title, fill=(230, 230, 230), font=font)
    for i, (t, lbl, p) in enumerate(frames):
        r, c = divmod(i, cols)
        x = pad + c * (tile_w + pad)
        y = head + pad + r * (tile_h + label_h + pad)
        if p:
            with Image.open(p) as im:
                sheet.paste(im.convert("RGB"), (x, y))
        else:
            draw.rectangle([x, y, x + tile_w, y + tile_h], fill=(90, 0, 0))
            draw.text((x + 10, y + 10), "no frame", fill=(255, 255, 255), font=font)
        text = f"{t:.2f}s" + (f"  {lbl}" if lbl else "")
        draw.rectangle([x, y + tile_h, x + tile_w, y + tile_h + label_h], fill=(0, 0, 0))
        draw.text((x + 6, y + tile_h + (label_h - font.size) // 2 - 1), text, fill=(255, 214, 10), font=font)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp.png")
    sheet.save(tmp, optimize=True)
    tmp.replace(out)
    return W, H


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("video", help="video file")
    p.add_argument("--times", help="comma-separated times in seconds")
    p.add_argument("--every", type=float, help="one frame every N seconds")
    p.add_argument("--at-beats", help="beats.json from beat-map")
    p.add_argument("--beats-kind", choices=["downbeats", "beats", "sections"], default="downbeats",
                   help="which beat-map times to use with --at-beats (default: downbeats)")
    p.add_argument("--between", action="store_true", help="add the midpoint between each pair of times")
    p.add_argument("--include-end", action="store_true", help="add the last frame")
    p.add_argument("--cols", type=int, default=4, help="tiles per row (default 4)")
    p.add_argument("--width", type=int, default=480, help="tile width in px (default 480)")
    p.add_argument("--max-frames", type=int, default=64)
    p.add_argument("--out", help="output PNG (default renders/<video-stem>-sheet.png)")
    args = p.parse_args()
    ws = workspace_root(args)
    need("ffmpeg")
    video = resolve_input(ws, args.video)
    info = ffprobe(video)
    duration = info["duration"]
    times = pick_times(args, ws, duration)
    out = inside(ws, args.out or f"renders/{video.stem}-sheet.png")
    frames: list[tuple[float, str, Path | None]] = []
    with tempfile.TemporaryDirectory() as td:
        for i, (t, lbl) in enumerate(times):
            dst = Path(td) / f"f{i:03d}.png"
            frames.append((t, lbl, dst if grab(video, t, args.width, dst, duration) else None))
        W, H = build_sheet(frames, args.width, args.cols, out, f"{video.name}  ({duration:.2f}s)")
    missing = [round(t, 3) for t, _, p in frames if p is None]
    emit({
        "ok": not missing, "path": rel(ws, out), "width": W, "height": H,
        "frames": [{"t": round(t, 3), "label": lbl} for t, lbl, _ in frames],
        "missing": missing,
    }, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
