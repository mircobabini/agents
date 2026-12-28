#!/usr/bin/env python
"""Pull logo candidates from company websites into assets/originals/<slug>/.

For each URL it looks at: inline <svg> in the header/nav or marked as a logo
(or naming the site), <img> with "logo"/"brand" in class/id/alt/src (largest
srcset entry), JSON-LD "logo", og:image, apple-touch-icon and SVG/large icons.
Each candidate is saved as found, with dimensions, format, transparency, and
dominant colors recorded in candidates.json, plus contact-sheet.png showing
every candidate on mid-gray so dark and light logos are both visible.

Candidates are ranked by score (higher = more likely the primary logo). Look at
the contact sheet before choosing; copy or recolor the chosen file into
assets/used/ rather than editing the original.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import sys
import tempfile
import urllib.error
import urllib.request
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, inside, main_wrapper, now_iso, rel, resolve_input, run, slugify, workspace_root,
    write_json,
)

EPILOG = """examples:
  python fetch-logos.py https://www.example.com
  python fetch-logos.py https://acme.example https://globex.example --max 10
  python fetch-logos.py https://acme.example --slug acme
"""

UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/126.0 Safari/537.36")
MAX_BYTES = 15 * 1024 * 1024
LOGO_RE = re.compile(r"logo|brand|wordmark|site-?mark", re.I)
CONTEXT_TAGS = {"header", "nav"}
HINT_ATTRS = ("class", "id", "aria-label", "aria-labelledby", "title", "alt", "data-testid", "data-name")


def fetch(url: str, timeout: float = 20.0, limit: int = MAX_BYTES) -> tuple[bytes, str, str]:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = resp.read(limit + 1)
        if len(data) > limit:
            raise ScriptError(f"{url} is larger than {limit // (1024 * 1024)} MB")
        return data, resp.geturl(), resp.headers.get("Content-Type", "")


class PageParser(HTMLParser):
    def __init__(self, raw: str):
        super().__init__(convert_charrefs=True)
        self.raw = raw
        self.line_starts = [0]
        for m in re.finditer("\n", raw):
            self.line_starts.append(m.end())
        self.stack: list[tuple[str, dict]] = []
        self.svg_depth = 0
        self.svg_start = 0
        self.svg_ctx: dict = {}
        self.svgs: list[dict] = []
        self.imgs: list[dict] = []
        self.links: list[dict] = []
        self.metas: dict[str, str] = {}
        self.base: str | None = None
        self.title_parts: list[str] = []
        self.in_title = False
        self.ld_json: list[str] = []
        self.in_ld = False
        self.svg_count_in_header = 0

    page_host = ""

    def is_home(self, href: str | None) -> bool:
        if href is None:
            return False
        u = urlparse(href.strip())
        if u.netloc and (u.hostname or "").removeprefix("www.") != self.page_host:
            return False
        return u.path in ("", "/", "./") and not u.query and (u.netloc != "" or href.strip() in ("/", "./"))

    def char_offset(self) -> int:
        line, col = self.getpos()
        return self.line_starts[line - 1] + col

    def context(self, extra: dict | None = None) -> dict:
        tags = [t for t, _ in self.stack]
        hint_txt = " ".join(" ".join(str(v) for k, v in a.items() if k in HINT_ATTRS) for _, a in self.stack[-6:])
        if extra:
            hint_txt += " " + " ".join(str(v) for k, v in extra.items() if k in HINT_ATTRS or k == "src")
        home_link = any(t == "a" and self.is_home(a.get("href")) for t, a in self.stack)
        return {
            "in_header": any(t in CONTEXT_TAGS for t in tags) or any(
                "header" in (a.get("class") or "") or "header" in (a.get("id") or "") for _, a in self.stack[-8:]),
            "logo_hint": bool(LOGO_RE.search(hint_txt)),
            "home_link": home_link,
            "hint_text": hint_txt.strip()[:200],
        }

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        if self.svg_depth:
            if tag == "svg":
                self.svg_depth += 1
            return
        if tag == "svg":
            self.svg_depth = 1
            self.svg_start = self.char_offset()
            self.svg_ctx = self.context(a)
            self.svg_ctx["attrs"] = a
            return
        if tag == "base" and a.get("href"):
            self.base = a["href"]
        if tag == "title":
            self.in_title = True
        if tag == "script" and "ld+json" in (a.get("type") or ""):
            self.in_ld = True
        if tag == "meta":
            key = (a.get("property") or a.get("name") or "").lower()
            if key and a.get("content"):
                self.metas[key] = a["content"]
        if tag == "link":
            self.links.append(a)
        if tag in ("img", "source"):
            ctx = self.context(a)
            self.imgs.append({"tag": tag, "attrs": a, "ctx": ctx,
                              "in_picture": any(t == "picture" for t, _ in self.stack)})
        if tag not in ("img", "meta", "link", "br", "hr", "input", "source", "base"):
            self.stack.append((tag, a))

    def handle_startendtag(self, tag, attrs):
        if tag == "svg" and not self.svg_depth:
            return
        self.handle_starttag(tag, attrs)
        if tag not in ("img", "meta", "link", "br", "hr", "input", "source", "base") and self.stack \
                and self.stack[-1][0] == tag and not self.svg_depth:
            self.stack.pop()

    def handle_endtag(self, tag):
        if self.svg_depth:
            if tag == "svg":
                self.svg_depth -= 1
                if self.svg_depth == 0:
                    start = self.char_offset()
                    end = self.raw.find(">", start)
                    markup = self.raw[self.svg_start:end + 1]
                    ctx = self.svg_ctx
                    if ctx.get("in_header"):
                        self.svg_count_in_header += 1
                        ctx["header_index"] = self.svg_count_in_header
                    self.svgs.append({"markup": markup, "ctx": ctx})
            return
        if tag == "title":
            self.in_title = False
        if tag == "script":
            self.in_ld = False
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                break

    def handle_data(self, data):
        if self.in_title:
            self.title_parts.append(data)
        if self.in_ld:
            self.ld_json.append(data)


def best_from_srcset(srcset: str) -> tuple[str | None, float]:
    best, best_w = None, -1.0
    for part in srcset.split(","):
        bits = part.strip().split()
        if not bits:
            continue
        w = 1.0
        if len(bits) > 1:
            d = bits[1]
            try:
                w = float(d[:-1]) * (1 if d.endswith("w") else 1000)
            except ValueError:
                w = 1.0
        if w > best_w:
            best, best_w = bits[0], w
    return best, best_w


def svg_dims(markup: str) -> tuple[float | None, float | None]:
    i = markup.lower().find("<svg")
    head = markup[i:markup.find(">", i) + 1] if i >= 0 else ""

    def attr(name):
        m = re.search(rf'\b{name}\s*=\s*["\']?\s*([\d.]+)(px)?\s*["\']?', head)
        return float(m.group(1)) if m else None

    w, h = attr("width"), attr("height")
    vb = re.search(r'viewBox\s*=\s*["\']\s*([-\d.]+)[\s,]+([-\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)', head)
    if vb and (w is None or h is None):
        vw, vh = float(vb.group(3)), float(vb.group(4))
        if w is None and h is None:
            w, h = vw, vh
        elif w is None and vh:
            w = h * vw / vh
        elif h is None and vw:
            h = w * vh / vw
    return w, h


def svg_colors(markup: str) -> dict:
    found: dict[str, int] = {}
    for m in re.finditer(r"#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b", markup):
        h = m.group(1).lower()
        if len(h) == 3:
            h = "".join(c * 2 for c in h)
        found["#" + h] = found.get("#" + h, 0) + 1
    for m in re.finditer(r"rgb\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)", markup):
        h = "#%02x%02x%02x" % tuple(int(x) for x in m.groups())
        found[h] = found.get(h, 0) + 1
    ordered = sorted(found.items(), key=lambda kv: -kv[1])
    return {"declared": [c for c, _ in ordered[:6]], "current_color": "currentcolor" in markup.lower()}


def standalone_svg(markup: str, raw_html: str) -> str:
    """Make an inline <svg> renderable on its own: namespace, and inline any referenced <symbol>s."""
    svg = re.sub(r"<(/?)svg\b", r"<\1svg", markup, flags=re.I)
    if "xmlns=" not in svg[:svg.find(">")]:
        svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"', 1)
    if "xlink:" in svg and "xmlns:xlink" not in svg[:svg.find(">")]:
        svg = svg.replace("<svg", '<svg xmlns:xlink="http://www.w3.org/1999/xlink"', 1)
    refs = re.findall(r'<use[^>]+(?:xlink:)?href\s*=\s*["\']#([^"\']+)["\']', svg)
    defs = []
    for ref in dict.fromkeys(refs):
        m = re.search(rf'<symbol[^>]*\bid\s*=\s*["\']{re.escape(ref)}["\'][\s\S]*?</symbol>', raw_html)
        if m and m.group(0) not in svg:
            defs.append(m.group(0))
    if defs:
        close = svg.find(">") + 1
        svg = svg[:close] + "<defs>" + "".join(defs) + "</defs>" + svg[close:]
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + svg + "\n"


def rasterize_svg(path: Path, width: int, out: Path) -> bool:
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-width", str(width), "-keep_ar", "1",
         "-i", str(path), "-frames:v", "1", str(out)], check=False)
    return out.exists() and out.stat().st_size > 0


def raster_info(data: bytes) -> dict | None:
    from PIL import Image
    try:
        im = Image.open(io.BytesIO(data))
        im.load()
    except Exception:
        return None
    info = {"format": (im.format or "").lower(), "width": im.width, "height": im.height}
    rgba = im.convert("RGBA")
    alpha = rgba.getchannel("A")
    lo, _ = alpha.getextrema()
    info["transparent"] = lo < 250
    info["colors"] = dominant_colors(rgba)
    return info


def dominant_colors(rgba) -> list[dict]:
    small = rgba.copy()
    small.thumbnail((128, 128))
    getter = getattr(small, "get_flattened_data", None) or small.getdata
    px = [p for p in getter() if p[3] >= 128]
    if not px:
        return []
    from PIL import Image
    flat = Image.new("RGB", (len(px), 1))
    flat.putdata([p[:3] for p in px])
    q = flat.quantize(colors=6, method=Image.Quantize.MEDIANCUT)
    pal = q.getpalette() or []
    counts = sorted(q.getcolors() or [], reverse=True)
    total = sum(c for c, _ in counts) or 1
    out = []
    for c, idx in counts[:4]:
        r, g, b = pal[idx * 3: idx * 3 + 3]
        out.append({"hex": "#%02x%02x%02x" % (r, g, b), "share": round(c / total, 3)})
    return out


def site_name(parser: PageParser, host: str) -> str:
    for key in ("og:site_name", "application-name", "apple-mobile-web-app-title"):
        if parser.metas.get(key):
            return parser.metas[key].strip()
    title = " ".join("".join(parser.title_parts).split())
    if title:
        parts = [p.strip() for p in re.split(r"\s[|–—\-:]\s", title) if p.strip()]
        if parts:
            return min(parts, key=len) if len(parts) > 1 else parts[0]
    return host.split(".")[0]


def jsonld_logos(blobs: list[str]) -> list[str]:
    found: list[str] = []

    def walk(o):
        if isinstance(o, dict):
            for k, v in o.items():
                if k.lower() == "logo":
                    if isinstance(v, str):
                        found.append(v)
                    elif isinstance(v, dict) and isinstance(v.get("url"), str):
                        found.append(v["url"])
                    elif isinstance(v, list):
                        for x in v:
                            walk({"logo": x})
                else:
                    walk(v)
        elif isinstance(o, list):
            for x in o:
                walk(x)

    for b in blobs:
        try:
            walk(json.loads(b))
        except ValueError:
            continue
    return found


def gather(page_url: str, html_text: str, max_n: int) -> tuple[list[dict], str]:
    parser = PageParser(html_text)
    parser.page_host = (urlparse(page_url).hostname or "").removeprefix("www.")
    try:
        parser.feed(html_text)
        parser.close()
    except Exception as err:  # malformed markup: keep whatever was parsed before the failure
        print(f"fetch-logos: HTML parse stopped early: {err}", file=sys.stderr)
    base = urljoin(page_url, parser.base) if parser.base else page_url
    host = (urlparse(page_url).hostname or "").removeprefix("www.")
    name = site_name(parser, host)
    name_keys = {k for k in {name.lower(), host.split(".")[0].lower()} if len(k) >= 3}
    cands: list[dict] = []

    def names_site(text: str) -> bool:
        t = text.lower()
        return any(k in t for k in name_keys)

    for s in parser.svgs:
        ctx, markup = s["ctx"], s["markup"]
        w, h = svg_dims(markup)
        label = " ".join(re.findall(r"<title[^>]*>([^<]*)</title>", markup)) + " " + ctx.get("hint_text", "")
        score, why = 0, []
        if ctx.get("in_header"):
            score += 3
            why.append("in header/nav")
            if ctx.get("header_index") == 1:
                score += 1
                why.append("first svg in header")
        if ctx.get("logo_hint") or LOGO_RE.search(label):
            score += 3
            why.append("marked logo/brand")
        if names_site(label):
            score += 2
            why.append("names the site")
        if ctx.get("home_link"):
            score += 2
            why.append("links home")
        if (ctx.get("attrs") or {}).get("aria-hidden") == "true" and not ctx.get("logo_hint"):
            score -= 2
            why.append("aria-hidden (decorative)")
        small = (w or 0) < 40 and (h or 0) < 40
        if small and score < 5:
            continue
        if score < 3:
            continue
        if (w and h) and w / max(h, 1) > 1.6:
            score += 1
            why.append("wordmark proportions")
        cands.append({"kind": "inline-svg", "url": None, "markup": markup, "score": score, "why": why})

    for im in parser.imgs:
        a, ctx = im["attrs"], im["ctx"]
        src = a.get("src") or a.get("data-src") or ""
        srcset = a.get("srcset") or a.get("data-srcset") or ""
        if srcset:
            best, _ = best_from_srcset(srcset)
            if best:
                src = best
        if not src or src.startswith("data:") and len(src) < 200:
            continue
        hint = " ".join([a.get("class", ""), a.get("id", ""), a.get("alt", ""), src, ctx.get("hint_text", "")])
        score, why = 0, []
        if LOGO_RE.search(hint):
            score += 3
            why.append("logo/brand in class/alt/src")
        if ctx.get("in_header"):
            score += 2
            why.append("in header/nav")
        if ctx.get("home_link"):
            score += 2
            why.append("links home")
        if names_site(a.get("alt", "")):
            score += 2
            why.append("alt names the site")
        if score < 3:
            continue
        cands.append({"kind": "img", "url": urljoin(base, src), "score": score, "why": why})

    for u in jsonld_logos(parser.ld_json):
        cands.append({"kind": "jsonld-logo", "url": urljoin(base, u), "score": 5, "why": ["JSON-LD logo"]})
    og = parser.metas.get("og:image") or parser.metas.get("twitter:image")
    if og:
        cands.append({"kind": "og-image", "url": urljoin(base, og), "score": 1,
                      "why": ["og:image (often a social card, sometimes the logo)"]})
    icons = []
    for ln in parser.links:
        relv = (ln.get("rel") or "").lower()
        href = ln.get("href")
        if not href:
            continue
        if "apple-touch-icon" in relv:
            icons.append({"kind": "touch-icon", "url": urljoin(base, href), "score": 2,
                          "why": ["apple-touch-icon (square mark)"]})
        elif "icon" in relv and ("svg" in (ln.get("type") or "") or href.lower().endswith(".svg")):
            icons.append({"kind": "icon-svg", "url": urljoin(base, href), "score": 2, "why": ["SVG favicon (mark)"]})
        elif "icon" in relv:
            sizes = ln.get("sizes") or ""
            m = re.match(r"(\d+)x", sizes)
            if m and int(m.group(1)) >= 128:
                icons.append({"kind": "icon", "url": urljoin(base, href), "score": 1, "why": [f"icon {sizes}"]})
    cands += icons

    seen, uniq = set(), []
    for c in sorted(cands, key=lambda c: -c["score"]):
        # inline copies of one logo (desktop + mobile header) differ only in ids; compare their geometry
        geometry = ""
        if c["url"] is None:
            geometry = "".join(re.findall(r'\sd="([^"]+)"', c["markup"]))
            geometry += "|" + ",".join(svg_colors(c["markup"])["declared"]) if geometry else ""
        key = c["url"] or hashlib.sha1((geometry or c["markup"]).encode()).hexdigest()
        if key in seen:
            continue
        seen.add(key)
        uniq.append(c)
    return uniq[:max_n], name


def ext_for(fmt: str, url: str | None) -> str:
    fmt = (fmt or "").lower()
    if fmt in ("jpeg", "jpg"):
        return "jpg"
    if fmt:
        return fmt
    if url:
        suffix = Path(urlparse(url).path).suffix.lstrip(".").lower()
        if suffix:
            return suffix
    return "bin"


def contact_sheet(items: list[dict], out_dir: Path, out: Path, title: str) -> None:
    from PIL import Image, ImageDraw, ImageFont

    def font(size):
        for p in ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                pass
        try:
            return ImageFont.load_default(size=size)
        except TypeError:
            return ImageFont.load_default()

    tile_w, tile_h, label_h, pad, cols = 340, 200, 40, 10, 3
    n = max(1, len(items))
    cols = min(cols, n)
    rows = (n + cols - 1) // cols
    W = pad + cols * (tile_w + pad)
    H = 40 + rows * (tile_h + label_h + pad) + pad
    sheet = Image.new("RGB", (W, H), (40, 40, 40))
    d = ImageDraw.Draw(sheet)
    f_title, f_lbl = font(18), font(13)
    d.text((pad, 10), title, fill=(235, 235, 235), font=f_title)
    with tempfile.TemporaryDirectory() as td:
        for i, it in enumerate(items):
            r, c = divmod(i, cols)
            x, y = pad + c * (tile_w + pad), 40 + r * (tile_h + label_h + pad)
            d.rectangle([x, y, x + tile_w, y + tile_h], fill=(128, 128, 128))
            img = None
            path = out_dir / it["file"]
            try:
                if it["format"] == "svg":
                    png = Path(td) / f"{i}.png"
                    if rasterize_svg(path, 600, png):
                        img = Image.open(png).convert("RGBA")
                else:
                    img = Image.open(path)
                    img.load()
                    img = img.convert("RGBA")
            except Exception:
                img = None
            if img is not None:
                img.thumbnail((tile_w - 24, tile_h - 24))
                sheet.paste(img, (x + (tile_w - img.width) // 2, y + (tile_h - img.height) // 2), img)
            else:
                d.text((x + 10, y + 10), "could not render", fill=(255, 255, 255), font=f_lbl)
            dims = f"{int(it['width'])}x{int(it['height'])}" if it.get("width") and it.get("height") else "?"
            line1 = f"#{it['rank']} {it['kind']}  score {it['score']}"
            line2 = f"{it['format']} {dims}{'  transparent' if it.get('transparent') else ''}"
            d.text((x + 2, y + tile_h + 4), line1, fill=(255, 214, 10), font=f_lbl)
            d.text((x + 2, y + tile_h + 21), line2, fill=(220, 220, 220), font=f_lbl)
    tmp = out.with_suffix(".tmp.png")
    sheet.save(tmp, optimize=True)
    tmp.replace(out)


def process(ws: Path, url: str, slug: str | None, max_n: int, html_file: Path | None = None) -> dict:
    if not url.startswith(("http://", "https://")):
        url = "https://" + url
    host = (urlparse(url).hostname or "site").removeprefix("www.")
    slug = slug or slugify(host.replace(".", "-"), "site")
    out_dir = inside(ws, f"assets/originals/{slug}")
    out_dir.mkdir(parents=True, exist_ok=True)
    try:
        if html_file:
            body, final_url, ctype = html_file.read_bytes(), url, "text/html; charset=utf-8"
        else:
            body, final_url, ctype = fetch(url)
    except (urllib.error.URLError, OSError, ScriptError) as err:
        return {"ok": False, "url": url, "slug": slug, "error": f"could not fetch page: {err}"}
    charset = "utf-8"
    m = re.search(r"charset=([\w-]+)", ctype or "")
    if m:
        charset = m.group(1)
    html_text = body.decode(charset, errors="replace")
    cands, name = gather(final_url, html_text, max_n)

    prev = out_dir / "candidates.json"
    old_files = set()
    if prev.exists():
        try:
            old_files = {c["file"] for c in json.loads(prev.read_text()).get("candidates", [])}
        except (ValueError, KeyError):
            old_files = set()

    items, errors = [], []
    for c in cands:
        rank = len(items) + 1
        try:
            if c["kind"] == "inline-svg":
                data = standalone_svg(c["markup"], html_text).encode()
                src_url = final_url
            else:
                if c["url"].startswith("data:"):
                    errors.append({"url": c["url"][:60], "error": "data: URL skipped"})
                    continue
                data, src_url, _ = fetch(c["url"])
        except (urllib.error.URLError, OSError, ScriptError) as err:
            errors.append({"url": c.get("url"), "error": str(err)[:200]})
            continue
        head = data[:2048].lstrip().lower()
        is_svg = head.startswith(b"<svg") or (head.startswith(b"<?xml") and b"<svg" in data[:4096].lower())
        rec = {"rank": rank, "kind": c["kind"], "score": c["score"], "why": c["why"],
               "source_url": src_url if c["kind"] != "inline-svg" else None, "page_url": final_url,
               "bytes": len(data), "sha1": hashlib.sha1(data).hexdigest()}
        if is_svg:
            text = data.decode("utf-8", errors="replace")
            w, h = svg_dims(text)
            colors = svg_colors(text)
            # no declared fill: the page's CSS colors it, so it renders black on its own
            colors["styled_by_page_css"] = not colors["declared"] and not colors["current_color"]
            rec.update({"format": "svg", "width": w, "height": h, "vector": True, "transparent": True,
                        "colors": colors})
        else:
            info = raster_info(data)
            if not info:
                errors.append({"url": c.get("url"), "error": "not an image"})
                continue
            rec.update(info)
            rec["vector"] = False
        fname = f"{rank:02d}-{c['kind']}.{ext_for(rec['format'], c.get('url'))}"
        (out_dir / fname).write_bytes(data)
        rec["file"] = fname
        if rec["format"] == "svg":
            with tempfile.TemporaryDirectory() as td:
                png = Path(td) / "r.png"
                if rasterize_svg(out_dir / fname, 400, png):
                    from PIL import Image
                    with Image.open(png) as im:
                        rec["colors"]["rendered"] = dominant_colors(im.convert("RGBA"))
                    rec["renders"] = True
                else:
                    rec["renders"] = False
        items.append(rec)

    for stale in old_files - {i["file"] for i in items}:
        p = out_dir / stale
        if p.exists() and p.parent == out_dir:
            p.unlink()
    sheet = out_dir / "contact-sheet.png"
    contact_sheet(items, out_dir, sheet, f"{name} - {final_url}")
    manifest = {"page_url": final_url, "requested_url": url, "site_name": name, "slug": slug,
                "fetched_at": now_iso(), "candidates": items, "errors": errors,
                "contact_sheet": "contact-sheet.png"}
    write_json(prev, manifest)
    return {"ok": True, "url": final_url, "slug": slug, "site_name": name, "dir": rel(ws, out_dir),
            "candidates_json": rel(ws, prev), "contact_sheet": rel(ws, sheet), "count": len(items),
            "top": [{"file": i["file"], "kind": i["kind"], "format": i["format"], "score": i["score"],
                     "width": i.get("width"), "height": i.get("height")} for i in items[:5]],
            "errors": errors,
            **({"hint": "no logo candidates found on this page; try the About/press page or ask for a file"}
               if not items else {})}


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("urls", nargs="+", help="company website URL(s)")
    p.add_argument("--slug", help="folder name under assets/originals/ (only with a single URL)")
    p.add_argument("--max", type=int, default=12, help="max candidates per site (default 12)")
    p.add_argument("--html", help="read the page from this saved HTML file instead of fetching it "
                                  "(single URL; the URL is still used to resolve links)")
    args = p.parse_args()
    ws = workspace_root(args)
    if (args.slug or args.html) and len(args.urls) > 1:
        raise ScriptError("--slug and --html work with a single URL")
    html_file = resolve_input(ws, args.html) if args.html else None
    results = [process(ws, u, args.slug, args.max, html_file) for u in args.urls]
    emit({"ok": all(r["ok"] for r in results), "sites": results}, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
