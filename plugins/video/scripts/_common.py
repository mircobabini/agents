"""Shared helpers for the video plugin scripts (stdlib only).

Every script resolves a workspace root (--workspace, $VIDEO_WORKSPACE, or the
current directory), refuses to write outside it, and prints one JSON object
to stdout as its result.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Iterable


class ScriptError(Exception):
    pass


def base_parser(description: str, epilog: str | None = None) -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description=description,
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument(
        "--workspace",
        default=os.environ.get("VIDEO_WORKSPACE") or os.getcwd(),
        help="project workspace root (default: $VIDEO_WORKSPACE or the current directory)",
    )
    p.add_argument("--json-out", help="also write the JSON result to this workspace path")
    return p


def workspace_root(args: argparse.Namespace) -> Path:
    root = Path(args.workspace).resolve()
    if not root.is_dir():
        raise ScriptError(f"workspace not found: {root}")
    return root


def inside(ws: Path, path: str | os.PathLike[str]) -> Path:
    """Resolve a path against the workspace and refuse anything outside it."""
    p = Path(path)
    if not p.is_absolute():
        p = ws / p
    p = p.resolve()
    if p != ws and ws not in p.parents:
        raise ScriptError(f"path is outside the workspace: {path}")
    return p


def resolve_input(ws: Path, path: str | os.PathLike[str]) -> Path:
    """Inputs may live anywhere readable; relative paths are workspace-relative."""
    p = Path(path)
    if not p.is_absolute():
        p = ws / p
    p = p.resolve()
    if not p.exists():
        raise ScriptError(f"input not found: {path}")
    return p


def rel(ws: Path, p: Path) -> str:
    try:
        return str(p.resolve().relative_to(ws))
    except ValueError:
        return str(p)


def emit(result: dict[str, Any], args: argparse.Namespace | None = None, ws: Path | None = None) -> None:
    text = json.dumps(result, indent=2)
    if args is not None and getattr(args, "json_out", None) and ws is not None:
        out = inside(ws, args.json_out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text + "\n")
    print(text)


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    tmp.replace(path)


def progress(line: str) -> None:
    """Append a milestone line to $JOB_PROGRESS_FILE when a job runner set one."""
    target = os.environ.get("JOB_PROGRESS_FILE")
    if not target:
        return
    try:
        with open(target, "a", encoding="utf-8") as fh:
            fh.write(line.rstrip("\n") + "\n")
    except OSError:
        pass


def need(tool: str) -> str:
    found = shutil.which(tool)
    if not found:
        raise ScriptError(f"required tool not on PATH: {tool}")
    return found


def run(cmd: list[str], *, check: bool = True, cwd: Path | None = None, env: dict[str, str] | None = None,
        timeout: float | None = None) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        cmd, cwd=cwd, env=env, timeout=timeout, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if check and proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-1500:]
        raise ScriptError(f"{Path(cmd[0]).name} failed (exit {proc.returncode}): {tail}")
    return proc


def ffprobe(path: Path) -> dict[str, Any]:
    need("ffprobe")
    proc = run([
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(path),
    ])
    data = json.loads(proc.stdout or "{}")
    fmt = data.get("format", {})
    info: dict[str, Any] = {
        "duration": round(float(fmt.get("duration", 0) or 0), 3),
        "size": int(fmt.get("size", 0) or 0),
        "format": fmt.get("format_name"),
    }
    for s in data.get("streams", []):
        if s.get("codec_type") == "video" and "video" not in info:
            fps = s.get("avg_frame_rate") or s.get("r_frame_rate") or "0/1"
            num, _, den = fps.partition("/")
            try:
                fps_val = round(float(num) / float(den or 1), 3)
            except (ValueError, ZeroDivisionError):
                fps_val = 0.0
            info["video"] = {
                "codec": s.get("codec_name"), "width": s.get("width"), "height": s.get("height"), "fps": fps_val,
            }
        if s.get("codec_type") == "audio" and "audio" not in info:
            info["audio"] = {
                "codec": s.get("codec_name"), "sample_rate": int(s.get("sample_rate", 0) or 0),
                "channels": s.get("channels"),
            }
    return info


def measure_loudness(path: Path) -> dict[str, Any] | None:
    """EBU R128 integrated loudness and true peak via ffmpeg ebur128. None if the file has no audio."""
    need("ffmpeg")
    proc = run([
        "ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-map", "0:a:0?",
        "-af", "ebur128=peak=true", "-f", "null", "-",
    ], check=False)
    text = proc.stderr or ""
    summary = text[text.rfind("Summary:"):] if "Summary:" in text else ""
    if not summary:
        return None
    i = re.search(r"I:\s*(-?[\d.]+|-inf)\s*LUFS", summary)
    lra = re.search(r"LRA:\s*(-?[\d.]+)\s*LU", summary)
    peak = re.search(r"True peak:\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS", summary, re.S)

    def num(m: re.Match[str] | None) -> float | None:
        if not m or m.group(1) == "-inf":
            return None
        return float(m.group(1))

    return {"integrated_lufs": num(i), "true_peak_dbtp": num(peak), "lra_lu": num(lra)}


def human_size(n: int) -> str:
    size = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024 or unit == "GB":
            return f"{size:.0f} {unit}" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024
    return f"{n} B"


def slugify(text: str, fallback: str = "item") -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s[:60] or fallback


def parse_times(text: str) -> list[float]:
    out: list[float] = []
    for part in re.split(r"[,\s]+", text.strip()):
        if part:
            out.append(float(part))
    return out


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def main_wrapper(fn) -> None:
    """Run a script entry point; errors print as JSON with exit status 1."""
    try:
        fn()
    except ScriptError as err:
        print(json.dumps({"ok": False, "error": str(err)}), file=sys.stdout)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)


def iter_files(root: Path, exclude_dirs: Iterable[str] = (), exclude_globs: Iterable[str] = ()) -> Iterable[Path]:
    ex_dirs = set(exclude_dirs)
    globs = list(exclude_globs)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in ex_dirs)
        for name in sorted(filenames):
            p = Path(dirpath) / name
            if any(p.match(g) for g in globs):
                continue
            yield p
