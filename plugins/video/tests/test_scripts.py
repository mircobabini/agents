"""Offline tests for the video plugin scripts.

Run with the toolchain python (needs numpy, librosa, Pillow, soundfile; ffmpeg on PATH):
  python -m unittest discover -s plugins/video/tests -v
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
PY = os.environ.get("VIDEO_PYTHON") or sys.executable


def have(mod: str) -> bool:
    try:
        __import__(mod)
        return True
    except ImportError:
        return False


HAVE_AUDIO = have("numpy") and have("librosa") and have("soundfile")
HAVE_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def script(ws: Path, name: str, *args: str, ok: bool = True) -> dict:
    proc = subprocess.run([PY, str(SCRIPTS / f"{name}.py"), "--workspace", str(ws), *args],
                          capture_output=True, text=True, timeout=300)
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        raise AssertionError(f"{name} printed non-JSON (exit {proc.returncode}):\n{proc.stdout}\n{proc.stderr}")
    if ok and proc.returncode != 0:
        raise AssertionError(f"{name} failed: {data}\n{proc.stderr}")
    if not ok and proc.returncode == 0:
        raise AssertionError(f"{name} unexpectedly succeeded: {data}")
    return data


def click_track(path: Path, bpm: float, first_downbeat: float, meter: int, seconds: float,
                pickup_beats: int = 0) -> None:
    """Clicks on every beat, a loud kick on each downbeat; optional quiet pickup beats before bar 1."""
    import numpy as np
    import soundfile as sf

    sr = 22050
    y = np.zeros(int(sr * seconds))
    period = 60.0 / bpm
    t_click = np.arange(int(0.03 * sr)) / sr
    click = np.sin(2 * np.pi * 2500 * t_click) * np.exp(-t_click * 120)
    t_kick = np.arange(int(0.12 * sr)) / sr
    kick = np.sin(2 * np.pi * 60 * t_kick * (1 + 2 * np.exp(-t_kick * 40))) * np.exp(-t_kick * 25)

    def put(sig, t, gain):
        i = int(round(t * sr))
        j = min(len(y), i + len(sig))
        if 0 <= i < len(y):
            y[i:j] += gain * sig[: j - i]

    for k in range(pickup_beats, 0, -1):
        put(click, first_downbeat - k * period, 0.08)
    k = 0
    while first_downbeat + k * period < seconds - 0.2:
        t = first_downbeat + k * period
        if k % meter == 0:
            put(kick, t, 0.9)
            put(click, t, 0.5)
        else:
            put(click, t, 0.35)
        k += 1
    sf.write(str(path), y.astype("float32"), sr)


def make_video(path: Path, seconds: float = 3.0, size: str = "320x180") -> None:
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"testsrc=size={size}:rate=30:duration={seconds}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={seconds}",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path),
    ], check=True)


def make_png(path: Path, color=(10, 60, 120, 255), size=(240, 80)) -> None:
    from PIL import Image
    im = Image.new("RGBA", size, (0, 0, 0, 0))
    for x in range(20, size[0] - 20):
        for y in range(20, size[1] - 20):
            im.putpixel((x, y), color)
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path)


class Base(unittest.TestCase):
    def setUp(self):
        self.ws = Path(tempfile.mkdtemp(prefix="video-test-")).resolve()

    def tearDown(self):
        shutil.rmtree(self.ws, ignore_errors=True)


class HelpTest(unittest.TestCase):
    def test_every_script_has_help(self):
        for p in sorted(SCRIPTS.glob("*.py")):
            if p.name.startswith("_"):
                continue
            proc = subprocess.run([PY, str(p), "--help"], capture_output=True, text=True, timeout=60)
            self.assertEqual(proc.returncode, 0, f"{p.name} --help failed: {proc.stderr}")
            self.assertIn("--workspace", proc.stdout)


@unittest.skipUnless(HAVE_AUDIO, "needs numpy, librosa, soundfile")
class BeatMapTest(Base):
    def test_click_track_tempo_and_downbeat(self):
        click_track(self.ws / "click.wav", bpm=120, first_downbeat=0.30, meter=4, seconds=20)
        out = script(self.ws, "beat-map", "click.wav")
        self.assertAlmostEqual(out["tempo"], 120, delta=1.0)
        self.assertAlmostEqual(out["first_downbeat"], 0.30, delta=0.03)
        data = json.loads((self.ws / "beats.json").read_text())
        self.assertAlmostEqual(data["bar_length"], 2.0, delta=0.03)
        d = data["downbeats"]
        self.assertTrue(all(abs((b - a) - 2.0) < 0.03 for a, b in zip(d, d[1:])))
        self.assertEqual(data["meter"], 4)
        self.assertIn("BPM", data["summary"])
        self.assertTrue(data["energy"] and "level" in data["energy"][0])

    def test_pickup_beats_resolved_by_accents(self):
        # two quiet pickup clicks before bar 1; the kick-heavy beat must win the bar phase
        click_track(self.ws / "pickup.wav", bpm=100, first_downbeat=1.5, meter=4, seconds=24, pickup_beats=2)
        out = script(self.ws, "beat-map", "pickup.wav", "--out", "pickup.json")
        self.assertAlmostEqual(out["first_downbeat"], 1.5, delta=0.04)

    def test_meter_flag_and_override(self):
        click_track(self.ws / "waltz.wav", bpm=90, first_downbeat=0.5, meter=3, seconds=20)
        out = script(self.ws, "beat-map", "waltz.wav", "--meter", "3", "--out", "w.json")
        self.assertAlmostEqual(out["bar_length"], 3 * 60 / 90, delta=0.04)
        self.assertAlmostEqual(out["first_downbeat"], 0.5, delta=0.04)
        forced = script(self.ws, "beat-map", "waltz.wav", "--meter", "3", "--downbeat", "1.17", "--out", "w2.json")
        self.assertAlmostEqual(forced["first_downbeat"] % (3 * 60 / 90), 1.167 % 2.0, delta=0.05)

    def test_refuses_output_outside_workspace(self):
        click_track(self.ws / "c.wav", bpm=120, first_downbeat=0.3, meter=4, seconds=6)
        out = script(self.ws, "beat-map", "c.wav", "--out", "/tmp/escape-beats.json", ok=False)
        self.assertIn("outside the workspace", out["error"])


@unittest.skipUnless(HAVE_FFMPEG and have("PIL"), "needs ffmpeg and Pillow")
class VideoScriptsTest(Base):
    def setUp(self):
        super().setUp()
        (self.ws / "renders").mkdir()
        make_video(self.ws / "renders" / "a-test-1080p.mp4")

    def test_contact_sheet(self):
        from PIL import Image
        out = script(self.ws, "contact-sheet", "renders/a-test-1080p.mp4", "--times", "0.5,1.5",
                     "--between", "--include-end", "--cols", "3", "--width", "160")
        self.assertTrue(out["ok"], out)
        self.assertEqual(len(out["frames"]), 5)  # 0.5, 1.0, 1.5, mid, end
        with Image.open(self.ws / out["path"]) as im:
            self.assertEqual(im.width, out["width"])
            self.assertGreater(im.height, 180)

    def test_contact_sheet_at_beats(self):
        (self.ws / "beats.json").write_text(json.dumps({"downbeats": [0.2, 1.2, 2.2], "grid": [], "sections": []}))
        out = script(self.ws, "contact-sheet", "renders/a-test-1080p.mp4", "--at-beats", "beats.json")
        self.assertEqual([f["label"] for f in out["frames"]], ["bar 1", "bar 2", "bar 3"])

    def test_contact_sheet_refuses_escape(self):
        out = script(self.ws, "contact-sheet", "renders/a-test-1080p.mp4", "--times", "1",
                     "--out", "../escape.png", ok=False)
        self.assertIn("outside the workspace", out["error"])

    def test_loudness_measure_and_normalize(self):
        m = script(self.ws, "loudness", "renders/a-test-1080p.mp4")
        self.assertIsNotNone(m["before"]["integrated_lufs"])
        n = script(self.ws, "loudness", "renders/a-test-1080p.mp4", "--normalize")
        self.assertEqual(n["path"], "renders/a-test-1080p-norm.mp4")
        self.assertAlmostEqual(n["after"]["integrated_lufs"], -14.0, delta=1.0)
        self.assertLessEqual(n["after"]["true_peak_dbtp"], -1.0)

    def test_review_page(self):
        make_video(self.ws / "renders" / "b-test-1080p.mp4", seconds=2)
        make_png(self.ws / "assets" / "used" / "acme.png")
        (self.ws / "artifacts").mkdir()
        (self.ws / "artifacts" / "acme-intro.zip").write_bytes(b"PK\x05\x06" + b"\0" * 18)
        spec = {
            "title": "Acme <intro>", "subtitle": "Synthetic test page",
            "hero": {"video": "renders/a-test-1080p.mp4", "caption": "1080p preview"},
            "downloads": [{"label": "Download zip", "href": "artifacts/acme-intro.zip"},
                          {"label": "1080p MP4", "href": "renders/a-test-1080p.mp4"}],
            "contents": [{"label": "video/", "text": "the masters"}],
            "timing": {"rows": [{"time": 0.19, "beat": "Bar 1", "what": "Acme lands"}], "note": "120 BPM"},
            "options": [{"title": "B: Slam", "description": "hard cuts", "video": "renders/b-test-1080p.mp4"}],
            "assets": [{"src": "assets/used/acme.png", "caption": "Acme logo"}],
            "notes": ["Synthetic."],
        }
        (self.ws / "review.json").write_text(json.dumps(spec))
        out = script(self.ws, "review-page", "review.json")
        page = (self.ws / "artifacts" / "review" / "index.html").read_text()
        self.assertEqual(out["videos"], 2)
        self.assertIn("Acme &lt;intro&gt;", page)
        self.assertIn('data-src="media/a-test-1080p.mp4"', page)
        self.assertIn("createObjectURL", page)
        self.assertIn("prefers-color-scheme: dark", page)
        self.assertNotIn("<video controls playsinline preload=\"none\" src=", page)
        self.assertNotRegex(page, r'(src|href)="https?://')
        self.assertNotIn("<link", page)
        review = self.ws / "artifacts" / "review"
        self.assertTrue((review / "media" / "a-test-1080p-poster.jpg").exists())
        self.assertTrue((review / "media" / "b-test-1080p-poster.jpg").exists())
        self.assertTrue((review / "acme-intro.zip").exists())
        self.assertTrue((review / "media" / "acme.png").exists())
        # the hero download reuses the copied hero video instead of duplicating it
        self.assertIn('href="media/a-test-1080p.mp4" download', page)
        again = script(self.ws, "review-page", "review.json")
        self.assertEqual(again["copied"], [])
        self.assertEqual(again["posters_generated"], [])


@unittest.skipUnless(HAVE_FFMPEG and have("PIL"), "needs ffmpeg and Pillow")
class PackageTest(Base):
    def setUp(self):
        super().setUp()
        ws = self.ws
        (ws / "renders").mkdir()
        make_video(ws / "renders" / "a-test-1080p.mp4", seconds=2)
        make_png(ws / "assets" / "originals" / "acme" / "01-img.png")
        (ws / "assets" / "originals" / "acme" / "candidates.json").write_text(
            json.dumps({"page_url": "https://acme.example/", "candidates": []}))
        make_png(ws / "assets" / "used" / "acme.png")
        (ws / "audio").mkdir()
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "sine=frequency=220:duration=2", str(ws / "audio" / "clip.mp3")], check=True)
        (ws / "audio" / "meta.json").write_text(json.dumps({
            "title": "Test Tone", "source": "https://media.example/tone", "source_type": "url",
            "clips": {"clip": {"start": 0, "duration": 2, "fade_out": 0.5,
                               "files": {"wav": "audio/clip.wav", "mp3": "audio/clip.mp3"}}}}))
        (ws / "beats.json").write_text(json.dumps({"tempo": 120.0, "meter": 4, "bar_length": 2.0,
                                                   "first_downbeat": 0.3}))
        (ws / "brief.json").write_text(json.dumps({
            "title": "Acme intro", "slug": "acme-intro",
            "timeline": [{"t": 0.3, "beat": "Bar 1 downbeat", "what": "Acme lands"}]}))
        opt = ws / "options" / "a-test"
        (opt / "assets").mkdir(parents=True)
        (opt / "index.html").write_text("<!doctype html><div data-composition-id='main'></div>")
        (opt / "assets" / "music.mp3").write_bytes((ws / "audio" / "clip.mp3").read_bytes())
        (opt / "renders").mkdir()
        (opt / "renders" / "junk.mp4").write_bytes(b"x")
        (opt / ".hyperframes").mkdir()
        (opt / ".hyperframes" / "state.json").write_text("{}")
        (ws / ".jail-home").mkdir()
        (ws / ".jail-home" / "secret").write_text("nope")
        (ws / "deliver.json").write_text(json.dumps({
            "videos": [{"src": "renders/a-test-1080p.mp4", "as": "acme-intro-1080p.mp4", "note": "preview"}],
            "project": ["options/a-test"],
            "readme": {"notes": ["Synthetic test package."]}}))

    def test_package(self):
        out = script(self.ws, "package")
        self.assertEqual(out["path"], "artifacts/acme-intro.zip")
        zp = self.ws / out["path"]
        with zipfile.ZipFile(zp) as zf:
            names = zf.namelist()
            readme = zf.read("acme-intro/README.txt").decode()
        self.assertIn("acme-intro/video/acme-intro-1080p.mp4", names)
        self.assertIn("acme-intro/music/clip.mp3", names)
        self.assertIn("acme-intro/assets/originals/acme/01-img.png", names)
        self.assertIn("acme-intro/assets/as-used/acme.png", names)
        self.assertIn("acme-intro/project/a-test/index.html", names)
        self.assertIn("acme-intro/project/a-test/assets/music.mp3", names)
        self.assertFalse([n for n in names if "/renders/" in n or ".hyperframes" in n or ".jail-home" in n], names)
        self.assertIn("120.0 BPM", readme)
        self.assertIn("Acme lands", readme)
        self.assertIn("https://media.example/tone", readme)
        self.assertIn("from https://acme.example/", readme)
        self.assertIn("Synthetic test package.", readme)
        first = hashlib.sha256(zp.read_bytes()).hexdigest()
        script(self.ws, "package")
        self.assertEqual(first, hashlib.sha256(zp.read_bytes()).hexdigest(), "package is not deterministic")


@unittest.skipUnless(HAVE_FFMPEG and have("PIL"), "needs ffmpeg and Pillow")
class FetchLogosOfflineTest(Base):
    def test_inline_svg_and_local_img(self):
        png = self.ws / "src" / "acme-logo.png"
        make_png(png, size=(400, 120))
        html = f"""<!doctype html><html><head><title>Acme Rockets | Home</title>
        <meta property="og:site_name" content="Acme"></head><body>
        <header class="site-header"><a href="/" class="brand">
          <svg width="200" height="40" viewBox="0 0 200 40" aria-label="Acme"><title>Acme</title>
            <rect x="0" y="0" width="200" height="40" fill="#0a3c78"/></svg></a>
          <nav><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg></nav>
        </header>
        <main><img class="logo-footer" alt="Acme logo" src="{png.as_uri()}"></main>
        </body></html>"""
        (self.ws / "page.html").write_text(html)
        out = script(self.ws, "fetch-logos", "https://acme.example/", "--html", "page.html", "--slug", "acme")
        site = out["sites"][0]
        self.assertTrue(site["ok"], site)
        cj = json.loads((self.ws / "assets/originals/acme/candidates.json").read_text())
        kinds = [c["kind"] for c in cj["candidates"]]
        self.assertEqual(kinds[0], "inline-svg")
        self.assertIn("img", kinds)
        svg = cj["candidates"][0]
        self.assertEqual((svg["width"], svg["height"]), (200.0, 40.0))
        self.assertIn("#0a3c78", svg["colors"]["declared"])
        img = next(c for c in cj["candidates"] if c["kind"] == "img")
        self.assertEqual((img["width"], img["height"]), (400, 120))
        self.assertTrue(img["transparent"])
        self.assertEqual(len(cj["candidates"]), 2, "decorative nav icon should be skipped")
        self.assertTrue((self.ws / "assets/originals/acme/contact-sheet.png").exists())


@unittest.skipUnless(HAVE_FFMPEG, "needs ffmpeg")
class FetchAudioLocalTest(Base):
    def test_local_file_clip(self):
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "sine=frequency=330:duration=5", str(self.ws / "song.wav")], check=True)
        out = script(self.ws, "fetch-audio", "song.wav", "--duration", "2", "--fade-out", "0.5")
        self.assertFalse(out["reused_download"])
        self.assertAlmostEqual(out["clip"]["duration"], 2.0, delta=0.01)
        self.assertTrue((self.ws / "audio" / "clip.mp3").exists())
        meta = json.loads((self.ws / "audio" / "meta.json").read_text())
        self.assertAlmostEqual(meta["duration"], 5.0, delta=0.05)
        again = script(self.ws, "fetch-audio", "song.wav", "--duration", "2", "--fade-out", "0.5")
        self.assertTrue(again["reused_download"])


if __name__ == "__main__":
    unittest.main()
