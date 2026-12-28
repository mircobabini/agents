#!/usr/bin/env python
"""Measure loudness (EBU R128) and optionally normalize with two-pass loudnorm.

Measuring prints integrated LUFS, true peak, and LRA. --normalize runs ffmpeg
loudnorm twice (measure, then apply with linear gain where possible) and copies
any video stream untouched. Default target: -14 LUFS / -1.5 dBTP.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, ffprobe, inside, main_wrapper, measure_loudness, need, rel, resolve_input, run,
    workspace_root,
)

EPILOG = """examples:
  python loudness.py renders/a-prism-1080p.mp4
  python loudness.py renders/a-prism-1080p.mp4 --normalize            # writes renders/a-prism-1080p-norm.mp4
  python loudness.py audio/clip.wav --normalize --target -16 --in-place
"""

AUDIO_CODECS = {".mp4": ["-c:a", "aac", "-b:a", "256k"], ".m4a": ["-c:a", "aac", "-b:a", "256k"],
                ".mov": ["-c:a", "aac", "-b:a", "256k"], ".mp3": ["-c:a", "libmp3lame", "-b:a", "256k"],
                ".wav": ["-c:a", "pcm_s16le"], ".webm": ["-c:a", "libopus", "-b:a", "192k"]}


def loudnorm_pass1(src: Path, target: float, tp: float, lra: float) -> dict:
    proc = run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(src), "-map", "0:a:0",
                "-af", f"loudnorm=I={target}:TP={tp}:LRA={lra}:print_format=json", "-f", "null", "-"], check=False)
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", proc.stderr or "", re.S)
    if not m:
        raise ScriptError("loudnorm measurement failed (does the file have audio?)")
    return json.loads(m.group(0))


def normalize(src: Path, dst: Path, target: float, tp: float, lra: float) -> dict:
    m = loudnorm_pass1(src, target, tp, lra)
    af = (f"loudnorm=I={target}:TP={tp}:LRA={lra}:measured_I={m['input_i']}:measured_TP={m['input_tp']}:"
          f"measured_LRA={m['input_lra']}:measured_thresh={m['input_thresh']}:offset={m['target_offset']}:"
          f"linear=true:print_format=json")
    info = ffprobe(src)
    sr = (info.get("audio") or {}).get("sample_rate") or 48000
    codec = AUDIO_CODECS.get(dst.suffix.lower(), ["-c:a", "aac", "-b:a", "256k"])
    video = ["-map", "0:v?", "-c:v", "copy"] if "video" in info else []
    tmp = dst.with_name(dst.stem + ".tmp" + dst.suffix)
    # loudnorm flushes extra samples at the end; -t keeps the original length
    proc = run(["ffmpeg", "-hide_banner", "-nostats", "-y", "-i", str(src), *video, "-map", "0:a:0",
                "-af", af, "-ar", str(sr), *codec, "-t", f"{info['duration']:.3f}", *(["-movflags", "+faststart"] if dst.suffix == ".mp4" else []),
                str(tmp)])
    mode = None
    m2 = re.search(r"\{[^{}]*\"normalization_type\"[^{}]*\}", proc.stderr or "", re.S)
    if m2:
        mode = json.loads(m2.group(0)).get("normalization_type")
    tmp.replace(dst)
    return {"pass1": {k: m[k] for k in ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")},
            "normalization_type": mode}


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("file", help="audio or video file")
    p.add_argument("--normalize", action="store_true", help="write a normalized copy")
    p.add_argument("--target", type=float, default=-14.0, help="integrated loudness target in LUFS (default -14)")
    p.add_argument("--true-peak", type=float, default=-1.5, help="true-peak ceiling in dBTP (default -1.5)")
    p.add_argument("--lra", type=float, default=11.0, help="loudness range target in LU (default 11)")
    p.add_argument("--out", help="output path (default <stem>-norm.<ext> next to the input)")
    p.add_argument("--in-place", action="store_true", help="replace the input file (writes via a temp file)")
    p.add_argument("--tolerance", type=float, default=0.5,
                   help="skip normalizing when already within this many LU of the target and under the ceiling")
    args = p.parse_args()
    ws = workspace_root(args)
    need("ffmpeg")
    src = resolve_input(ws, args.file)
    before = measure_loudness(src)
    if before is None or before.get("integrated_lufs") is None:
        raise ScriptError("no measurable audio in the file")
    result: dict = {"ok": True, "file": rel(ws, src), "before": before,
                    "target": {"integrated_lufs": args.target, "true_peak_dbtp": args.true_peak}}
    if not args.normalize:
        delta = before["integrated_lufs"] - args.target
        result["within_target"] = (abs(delta) <= args.tolerance and
                                   (before["true_peak_dbtp"] or -99) <= args.true_peak + 0.1)
        result["delta_lu"] = round(delta, 1)
        emit(result, args, ws)
        return
    if args.in_place:
        dst = inside(ws, src)
    else:
        dst = inside(ws, args.out or src.with_name(f"{src.stem}-norm{src.suffix}"))
    ok_already = (abs(before["integrated_lufs"] - args.target) <= args.tolerance
                  and (before["true_peak_dbtp"] or -99) <= args.true_peak + 0.1)
    if ok_already and (args.in_place or dst.exists()):
        result.update({"skipped": "already within tolerance", "path": rel(ws, dst), "after": before})
        emit(result, args, ws)
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    # the encoder can push true peak back over the ceiling; tighten the target and retry once or twice
    tp_target = args.true_peak
    work_src = src
    if args.in_place:
        work_src = src.with_name(src.stem + ".orig" + src.suffix)
        src.replace(work_src)
    try:
        for attempt in range(3):
            result["loudnorm"] = normalize(work_src, dst, args.target, tp_target, args.lra)
            after = measure_loudness(dst)
            over = (after.get("true_peak_dbtp") or -99) - args.true_peak
            if over <= 0.1 or attempt == 2:
                break
            tp_target = round(tp_target - over - 0.1, 2)
    finally:
        if args.in_place and work_src.exists():
            if dst.exists():
                work_src.unlink()
            else:
                work_src.replace(src)
    result["loudnorm"]["true_peak_target_used"] = tp_target
    result["path"] = rel(ws, dst)
    result["after"] = after
    result["within_target"] = (abs((after.get("integrated_lufs") or 0) - args.target) <= 1.0
                               and (after.get("true_peak_dbtp") or -99) <= args.true_peak + 0.1)
    emit(result, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
