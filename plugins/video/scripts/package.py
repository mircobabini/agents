#!/usr/bin/env python
"""Build a delivery zip: videos, original + as-used assets, the music clip, the
project source, and a generated README.txt with timings and sources.

The manifest is JSON (default: deliver.json in the workspace). Every key is
optional; missing keys fall back to the standard project layout:

  {
    "name": "acme-intro",                    zip basename and top-level folder
    "title": "Acme intro",                   README heading (default: brief.json title)
    "out": "artifacts/acme-intro.zip",
    "videos": ["renders/a-4k.mp4", {"src": "renders/a-1080p.mp4", "as": "acme-intro-1080p.mp4",
                                     "note": "1080p version"}],
    "stills": ["renders/a-last-frame.png"],
    "originals": ["assets/originals"],       default: assets/originals
    "used": ["assets/used"],                 default: assets/used
    "music": ["audio/clip.mp3"],             default: every clip in audio/meta.json (mp3)
    "project": ["options/a-prism"],          default: every options/<name>/
    "include": [{"src": "notes/credits.txt", "dst": "credits.txt"}],
    "readme": {"timing": [{"time": "0.19s", "beat": "Bar 1 downbeat", "what": "Logo lands"}],
               "notes": ["Use a licensed copy of the song for anything public."]}
  }

Timing rows fall back to brief.json "timeline". The zip is deterministic
(sorted entries, fixed timestamps), so re-running with the same inputs produces
the same bytes.
"""

from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, ffprobe, human_size, inside, iter_files, main_wrapper, rel, resolve_input,
    slugify, workspace_root,
)

EPILOG = """examples:
  python package.py                          # uses deliver.json if present, else defaults
  python package.py --manifest deliver.json
  python package.py --name acme-intro --project options/a-prism
"""

EXCLUDE_DIRS = {"renders", ".hyperframes", "node_modules", ".jail-home", ".cache", "__pycache__", ".git",
                ".venv", "dist", ".tmp"}
EXCLUDE_GLOBS = ["*.tmp", "*.tmp.*", ".DS_Store", "*.pyc"]
STORED = {".mp4", ".mov", ".webm", ".mp3", ".m4a", ".aac", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".zip"}
FIXED_TIME = (2020, 1, 1, 0, 0, 0)


def load_json(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text())
    except ValueError as err:
        raise ScriptError(f"{path.name} is not valid JSON: {err}")


def as_list(v) -> list:
    if v is None:
        return []
    return v if isinstance(v, list) else [v]


def describe_video(p: Path) -> str:
    try:
        info = ffprobe(p)
    except ScriptError:
        return ""
    v, a = info.get("video") or {}, info.get("audio") or {}
    parts = [f"{info['duration']:.1f}s"]
    if v:
        parts.append(f"{v.get('width')}x{v.get('height')}")
        if v.get("fps"):
            parts.append(f"{v['fps']:g}fps")
    names = {"h264": "H.264", "hevc": "HEVC", "aac": "AAC", "mp3": "MP3", "opus": "Opus", "vp9": "VP9"}
    codecs = " + ".join(names.get(c, c.upper()) for c in (v.get("codec"), a.get("codec")) if c)
    if codecs:
        parts.append(codecs)
    parts.append(human_size(info["size"]))
    return ", ".join(parts)


def collect(ws: Path, man: dict, brief: dict, meta: dict, name: str) -> list[tuple[Path, str, str]]:
    """(source path, archive path, note) for every file in the package."""
    files: list[tuple[Path, str, str]] = []
    for v in as_list(man.get("videos")):
        spec = v if isinstance(v, dict) else {"src": v}
        src = resolve_input(ws, spec["src"])
        files.append((src, f"video/{spec.get('as') or src.name}", spec.get("note", "")))
    for s in as_list(man.get("stills")):
        spec = s if isinstance(s, dict) else {"src": s}
        src = resolve_input(ws, spec["src"])
        files.append((src, f"video/{spec.get('as') or src.name}", spec.get("note", "")))

    def add_tree(entries, default: str, prefix: str) -> None:
        paths = as_list(entries) if entries is not None else ([default] if (ws / default).exists() else [])
        for entry in paths:
            src = resolve_input(ws, entry)
            if src.is_file():
                files.append((src, f"{prefix}/{src.name}", ""))
                continue
            for f in iter_files(src, EXCLUDE_DIRS, EXCLUDE_GLOBS):
                if f.name.startswith("."):
                    continue
                files.append((f, f"{prefix}/{f.relative_to(src).as_posix()}", ""))

    add_tree(man.get("originals"), "assets/originals", "assets/originals")
    add_tree(man.get("used"), "assets/used", "assets/as-used")

    music = man.get("music")
    if music is None:
        music = [c["files"]["mp3"] for c in (meta.get("clips") or {}).values()
                 if (ws / c.get("files", {}).get("mp3", "")).is_file()]
    for m in as_list(music):
        src = resolve_input(ws, m)
        files.append((src, f"music/{src.name}", ""))

    project = man.get("project")
    if project is None:
        opts = ws / "options"
        project = [rel(ws, d) for d in sorted(opts.iterdir()) if d.is_dir()] if opts.is_dir() else []
    for d in as_list(project):
        src = resolve_input(ws, d)
        for f in iter_files(src, EXCLUDE_DIRS, EXCLUDE_GLOBS):
            if f.name.startswith(".") or any(part.startswith(".") for part in f.relative_to(src).parts[:-1]):
                continue
            files.append((f, f"project/{src.name}/{f.relative_to(src).as_posix()}", ""))

    for inc in as_list(man.get("include")):
        src = resolve_input(ws, inc["src"])
        files.append((src, inc.get("dst") or src.name, inc.get("note", "")))

    seen: dict[str, Path] = {}
    out = []
    for src, arc, note in files:
        if arc in seen:
            if seen[arc] != src:
                raise ScriptError(f"two files map to {arc}: {seen[arc]} and {src}")
            continue
        seen[arc] = src
        out.append((src, arc, note))
    out.sort(key=lambda x: x[1])
    return out


def readme(ws: Path, man: dict, brief: dict, meta: dict, beats: dict, files, title: str) -> str:
    lines = [title, "=" * len(title), ""]
    vids = [(s, a, n) for s, a, n in files if a.startswith("video/")]
    if vids:
        lines.append("VIDEO")
        width = max(len(a) for _, a, _ in vids)
        for s, a, n in vids:
            desc = describe_video(s) if s.suffix.lower() in {".mp4", ".mov", ".webm"} else ""
            lines.append(f"  {a.ljust(width)}  {desc}{'. ' + n if n and desc else n}")
        lines.append("")

    timing = (man.get("readme") or {}).get("timing") or brief.get("timeline") or []
    if timing or beats:
        head = "TIMING"
        song = meta.get("title")
        bits = []
        if song:
            bits.append(f'"{song}"')
        if beats.get("tempo"):
            bits.append(f"{beats['tempo']:.1f} BPM")
        if beats.get("meter"):
            bits.append(f"{beats['meter']}/4")
        if beats.get("bar_length"):
            bits.append(f"one bar = {beats['bar_length']:.2f}s")
        if beats.get("first_downbeat") is not None:
            bits.append(f"first downbeat {beats['first_downbeat']:.2f}s")
        if bits:
            head += f" ({', '.join(bits)})"
        lines.append(head)
        for row in timing:
            if isinstance(row, dict):
                t = row.get("time") if row.get("time") is not None else row.get("t")
                t = f"{t:.2f}s" if isinstance(t, (int, float)) else str(t or "")
                lines.append(f"  {t:<10} {str(row.get('beat') or ''):<18} {row.get('what') or ''}".rstrip())
            else:
                lines.append(f"  {row}")
        lines.append("")

    mus = [(s, a) for s, a, _ in files if a.startswith("music/")]
    if mus:
        lines.append("MUSIC")
        clips = {Path(c.get("files", {}).get("mp3", "")).name: c for c in (meta.get("clips") or {}).values()}
        src_url = meta.get("webpage_url") or (meta.get("source") if meta.get("source_type") == "url" else None)
        for s, a in mus:
            c = clips.get(s.name)
            desc = ""
            if c:
                end = c["start"] + c["duration"]
                desc = f"{c['start']:.2f}s-{end:.2f}s of the track"
                if c.get("fade_out"):
                    desc += f", {c['fade_out']:.1f}s fade-out"
                desc += ", exactly as used"
            lines.append(f"  {a}  {desc}".rstrip())
        if meta.get("title") or src_url:
            lines.append(f"  Source: {meta.get('title') or ''}{' (' + src_url + ')' if src_url else ''}".rstrip())
        lines.append("  For anything public, use a properly licensed copy of the music.")
        lines.append("")

    assets = [a for _, a, _ in files if a.startswith("assets/")]
    if assets:
        lines.append("ASSETS")
        lines.append("  assets/originals/  files exactly as downloaded or supplied, one folder per source")
        lines.append("  assets/as-used/    the versions used in the video")
        for cj in sorted((ws / "assets" / "originals").glob("*/candidates.json")):
            try:
                data = json.loads(cj.read_text())
            except ValueError:
                continue
            if data.get("page_url"):
                lines.append(f"  {cj.parent.name}: from {data['page_url']}")
        for item in brief.get("assets") or []:
            if isinstance(item, dict) and item.get("name") and item.get("notes"):
                lines.append(f"  {item['name']}: {item['notes']}")
        lines.append("")

    projects = sorted({a.split("/")[1] for _, a, _ in files if a.startswith("project/")})
    if projects:
        lines.append("PROJECT")
        lines.append("  project/<name>/  HyperFrames source (HTML + GSAP). To re-render one:")
        lines.append(f"    cd project/{projects[0]} && npx hyperframes render --resolution 4k -o out-4k.mp4")
        for p in projects:
            lines.append(f"  project/{p}/")
        lines.append("")

    notes = (man.get("readme") or {}).get("notes") or []
    if notes:
        lines.append("NOTES")
        for n in notes:
            lines.append(f"  {n}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("--manifest", help="manifest JSON (default: deliver.json if it exists)")
    p.add_argument("--name", help="override the package name")
    p.add_argument("--project", action="append", help="composition dir to include (repeatable)")
    p.add_argument("--out", help="zip path (default artifacts/<name>.zip)")
    p.add_argument("--dry-run", action="store_true", help="list files without writing the zip")
    args = p.parse_args()
    ws = workspace_root(args)
    man_path = inside(ws, args.manifest) if args.manifest else ws / "deliver.json"
    if args.manifest and not man_path.exists():
        raise ScriptError(f"manifest not found: {args.manifest}")
    man = load_json(man_path)
    brief = load_json(ws / "brief.json")
    meta = load_json(ws / "audio" / "meta.json")
    beats = load_json(ws / "beats.json")
    if args.project:
        man["project"] = args.project
    title = man.get("title") or brief.get("title") or ws.name
    name = slugify(args.name or man.get("name") or brief.get("slug") or title, "package")
    out = inside(ws, args.out or man.get("out") or f"artifacts/{name}.zip")
    files = collect(ws, man, brief, meta, name)
    files = [(s, a, n) for s, a, n in files if s.resolve() != out]
    text = readme(ws, man, brief, meta, beats, files, title)
    listing = [{"path": f"{name}/{a}", "size": s.stat().st_size} for s, a, _ in files]
    if args.dry_run:
        emit({"ok": True, "dry_run": True, "name": name, "files": listing, "readme": text}, args, ws)
        return
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    with zipfile.ZipFile(tmp, "w") as zf:
        entries = [(f"{name}/README.txt", text.encode(), None)]
        entries += [(f"{name}/{a}", None, s) for s, a, _ in files]
        for arc, data, src in sorted(entries, key=lambda e: e[0]):
            zi = zipfile.ZipInfo(arc, FIXED_TIME)
            zi.external_attr = 0o644 << 16
            suffix = Path(arc).suffix.lower()
            zi.compress_type = zipfile.ZIP_STORED if suffix in STORED else zipfile.ZIP_DEFLATED
            if data is None:
                data = src.read_bytes()
            zf.writestr(zi, data)
    tmp.replace(out)
    size = out.stat().st_size
    emit({"ok": True, "path": rel(ws, out), "name": name, "size": size, "size_human": human_size(size),
          "file_count": len(files) + 1, "files": listing}, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
