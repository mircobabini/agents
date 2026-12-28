#!/usr/bin/env python
"""Render a HyperFrames composition directory to renders/<name>-<res>.mp4.

Runs `hyperframes check --json` first (lint errors stop the render unless
--force), then `hyperframes render`, then measures the result: duration, size,
resolution, and EBU R128 loudness (integrated LUFS + true peak).
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, ffprobe, human_size, inside, main_wrapper, measure_loudness, progress, rel,
    run, workspace_root,
)

EPILOG = """examples:
  python render.py options/a-prism                 # renders/a-prism-1080p.mp4
  python render.py options/a-prism --res 4k --quality delivery
  python render.py options/b-slam --name b-slam-v2 --fps 60

environment:
  HYPERFRAMES_BIN            hyperframes executable (default: hyperframes on PATH, else npx hyperframes)
  HYPERFRAMES_BROWSER_PATH   chrome-headless-shell binary, passed through to hyperframes
  JOB_CPU_QUOTA, JOB_MEM_MAX  caps set by the job jail (e.g. 400%, 8G); size the default --workers
  VIDEO_RENDER_LOCK          lock file renders wait on (default renders/.render.lock), so parallel
                             jobs in one project render one at a time; "off" disables it
"""

RES = {"1080p": "1080p", "4k": "4k"}


def hyperframes_cmd() -> list[str]:
    explicit = os.environ.get("HYPERFRAMES_BIN")
    if explicit:
        return [explicit]
    found = shutil.which("hyperframes")
    if found:
        return [found]
    if shutil.which("npx"):
        return ["npx", "--yes", "hyperframes"]
    raise ScriptError("hyperframes not found (set HYPERFRAMES_BIN or put it on PATH)")


def cgroup_cpus() -> float | None:
    """CPU limit from the cgroup v2 hierarchy (cpu.max), walking up from this process's cgroup."""
    try:
        line = Path("/proc/self/cgroup").read_text().strip().splitlines()[0]
        cg = line.split("::", 1)[1] if "::" in line else ""
    except (OSError, IndexError):
        return None
    limit = None
    path = Path("/sys/fs/cgroup") / cg.lstrip("/")
    root = Path("/sys/fs/cgroup")
    while True:
        try:
            quota, period = (path / "cpu.max").read_text().split()
            if quota != "max":
                cpus = int(quota) / int(period)
                limit = cpus if limit is None else min(limit, cpus)
        except (OSError, ValueError):
            pass
        if path == root or root not in path.parents:
            break
        path = path.parent
    return limit


def cgroup_mem() -> int | None:
    try:
        line = Path("/proc/self/cgroup").read_text().strip().splitlines()[0]
        cg = line.split("::", 1)[1]
        raw = (Path("/sys/fs/cgroup") / cg.lstrip("/") / "memory.max").read_text().strip()
        return None if raw == "max" else int(raw)
    except (OSError, IndexError, ValueError):
        return None


def env_cpus() -> float | None:
    """CPU cap a job jail passes in (JOB_CPU_QUOTA=400% means 4 CPUs); the jail has no /sys."""
    m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*%?\s*", os.environ.get("JOB_CPU_QUOTA", ""))
    return float(m.group(1)) / 100 if m and float(m.group(1)) > 0 else None


def env_mem() -> int | None:
    m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*([KMGT]?)B?\s*", os.environ.get("JOB_MEM_MAX", ""), re.I)
    if not m:
        return None
    mult = {"": 1, "K": 1 << 10, "M": 1 << 20, "G": 1 << 30, "T": 1 << 40}[m.group(2).upper()]
    return int(float(m.group(1)) * mult) or None


def default_workers() -> tuple[int, str]:
    try:
        avail = len(os.sched_getaffinity(0))
    except AttributeError:
        avail = os.cpu_count() or 1
    quota, source = cgroup_cpus(), "cgroup cpu.max"
    if not quota:
        quota, source = env_cpus(), "JOB_CPU_QUOTA"
    cpus = min(avail, quota) if quota else avail
    source = source if quota else "nproc"
    workers = max(1, int(cpus))
    mem = cgroup_mem() or env_mem()
    if mem:
        # each worker is a Chrome process; leave room for ffmpeg and the page itself
        workers = max(1, min(workers, int(mem / (700 * 1024 * 1024))))
        source += " + memory.max"
    return min(workers, 16), source


@contextlib.contextmanager
def render_lock(ws: Path, name: str):
    """Hold an exclusive lock while rendering; other renders of this project wait their turn."""
    setting = os.environ.get("VIDEO_RENDER_LOCK", "")
    if setting.lower() == "off":
        yield 0.0
        return
    path = Path(setting) if setting else ws / "renders" / ".render.lock"
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a+") as fh:
        t0 = time.time()
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            progress(f"render: {name} waiting for another render in this project")
            fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield round(time.time() - t0, 1)
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def run_check(cmd: list[str], comp: Path, env: dict[str, str]) -> dict:
    proc = run([*cmd, "check", str(comp), "--json"], check=False, env=env, timeout=600)
    text = proc.stdout.strip()
    start = text.find("{")
    try:
        data = json.loads(text[start:]) if start >= 0 else {}
    except ValueError:
        data = {}
    if not data:
        return {"ok": proc.returncode == 0, "errors": None, "warnings": None,
                "raw": (proc.stderr or proc.stdout)[-800:]}
    errors, warnings, findings = 0, 0, []
    for section in ("lint", "runtime", "layout", "motion", "contrast"):
        part = data.get(section) or {}
        errors += int(part.get("errorCount") or 0)
        warnings += int(part.get("warningCount") or 0)
        for f in part.get("findings") or []:
            if f.get("severity") in ("error", "warning") and len(findings) < 12:
                findings.append({"section": section, "severity": f.get("severity"), "code": f.get("code"),
                                 "message": (f.get("message") or "")[:240]})
    lint_errors = int((data.get("lint") or {}).get("errorCount") or 0)
    return {"ok": bool(data.get("ok")), "errors": errors, "lint_errors": lint_errors, "warnings": warnings,
            "findings": findings}


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("composition", help="composition directory (contains index.html), e.g. options/a-prism")
    p.add_argument("--res", choices=sorted(RES), default="1080p", help="output resolution (default 1080p)")
    p.add_argument("--fps", help="frame rate (default: the composition's, else 30)")
    p.add_argument("--quality", choices=["draft", "looks", "delivery", "standard", "high"],
                   help="hyperframes quality preset (default: hyperframes' own, 'looks')")
    p.add_argument("--workers", help="parallel render workers (default: from cgroup CPU quota or nproc)")
    p.add_argument("--name", help="output basename (default: the composition dir name)")
    p.add_argument("--out", help="output path (default renders/<name>-<res>.mp4)")
    p.add_argument("--no-check", action="store_true", help="skip `hyperframes check`")
    p.add_argument("--force", action="store_true", help="render even when check reports lint errors")
    args = p.parse_args()
    ws = workspace_root(args)
    comp = inside(ws, args.composition)
    if not (comp / "index.html").exists():
        raise ScriptError(f"no index.html in {rel(ws, comp)}")
    name = args.name or comp.name
    out = inside(ws, args.out or f"renders/{name}-{args.res}.mp4")
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = hyperframes_cmd()
    env = dict(os.environ)

    check = None
    if not args.no_check:
        check = run_check(cmd, comp, env)
        if (check.get("lint_errors") or 0) > 0 and not args.force:
            emit({"ok": False, "error": "hyperframes check reported lint errors; fix them or pass --force",
                  "check": check}, args, ws)
            sys.exit(1)

    if args.workers:
        workers, wsrc = args.workers, "flag"
    else:
        n, wsrc = default_workers()
        workers = str(n)
    render = [*cmd, "render", str(comp), "-o", str(out), "--resolution", RES[args.res], "--workers", workers]
    if args.fps:
        render += ["--fps", str(args.fps)]
    if args.quality:
        render += ["--quality", args.quality]
    with render_lock(ws, name) as waited:
        progress(f"render: {name} {args.res} started ({workers} workers)")
        t0 = time.time()
        proc = run(render, check=False, env=env, timeout=3600)
        elapsed = round(time.time() - t0, 1)
    log = re.sub(r"\x1b\[[0-9;]*m", "", (proc.stdout or "") + (proc.stderr or ""))
    if proc.returncode != 0 or not out.exists():
        emit({"ok": False, "error": f"hyperframes render failed (exit {proc.returncode})",
              "log_tail": log.strip()[-2000:], "check": check}, args, ws)
        sys.exit(1)
    info = ffprobe(out)
    loud = measure_loudness(out)
    capture = None
    m = re.search(r"\b(beginframe|screenshot)\b[^\n]*", log)
    if m:
        capture = m.group(0).strip()[:200]
    progress(f"render: {name} {args.res} done in {elapsed}s ({human_size(info['size'])})")
    emit({
        "ok": True, "path": rel(ws, out), "composition": rel(ws, comp), "res": args.res,
        "duration": info["duration"], "size": info["size"], "size_human": human_size(info["size"]),
        "video": info.get("video"), "audio": info.get("audio"), "loudness": loud,
        "render_seconds": elapsed, "lock_wait_seconds": waited, "workers": int(workers) if str(workers).isdigit() else workers,
        "workers_source": wsrc, "capture": capture, "check": check,
    }, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
