#!/usr/bin/env python
"""Map a song: tempo, beats, downbeats/bars, energy, and section-change candidates.

Writes beats.json (default) and prints a short JSON result with the summary line.
All times are seconds from the start of the analyzed file.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, inside, main_wrapper, now_iso, rel, resolve_input, workspace_root, write_json,
)

EPILOG = """examples:
  python beat-map.py audio/clip.wav
  python beat-map.py audio/source.wav --meter 3 --bpm 96 --out beats.json
  python beat-map.py audio/clip.wav --downbeat 0.19     # trust a known first downbeat

notes:
  The beat grid is fitted to librosa's tracked beats, then shifted to the actual
  onsets (beat trackers often run 20-60 ms late). The first downbeat is the first
  strong onset on the grid unless bar accents clearly disagree; check the summary,
  and pass --downbeat when your ear says otherwise.
"""


def analyze(path: Path, meter: int, bpm_hint: float | None, downbeat: float | None,
            max_duration: float | None, sections_max: int) -> dict:
    import numpy as np
    import librosa

    sr = 22050
    hop = 256
    y, sr = librosa.load(str(path), sr=sr, mono=True, duration=max_duration)
    duration = float(len(y) / sr)
    if duration < 2.0:
        raise ScriptError("audio is shorter than 2 s; nothing to map")

    onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop)
    # low band (kick/bass) accent envelope, used to score bar phase
    mel = librosa.feature.melspectrogram(y=y, sr=sr, hop_length=hop, n_mels=64, fmax=8000)
    low = librosa.onset.onset_strength(S=librosa.power_to_db(mel[:6]), sr=sr, hop_length=hop)
    times = librosa.times_like(onset_env, sr=sr, hop_length=hop)

    kw = {"start_bpm": bpm_hint} if bpm_hint else {}
    tempo, beat_frames = librosa.beat.beat_track(onset_envelope=onset_env, sr=sr, hop_length=hop,
                                                 tightness=100, **kw)
    tempo = float(np.atleast_1d(tempo)[0])
    tracked = librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop)
    if len(tracked) < 4 or tempo <= 0:
        raise ScriptError("could not find a steady beat")

    # regular grid: least-squares fit of beat index vs time
    period0 = 60.0 / tempo
    idx = np.round((tracked - tracked[0]) / period0)
    period, intercept = np.polyfit(idx, tracked, 1)
    period = float(period)

    def grid_from(anchor: float) -> np.ndarray:
        k0 = int(np.floor((anchor - 0.0) / period + 1e-9))
        start = anchor - k0 * period
        if start < -0.02:
            start += period
        return np.arange(start, duration + 1e-6, period)

    tracker_grid = grid_from(float(intercept))
    norm_on = onset_env / (onset_env.max() or 1.0)
    frame_t = hop / sr

    def comb(period_s: float, phases: np.ndarray, t_lo: float = 0.0, t_hi: float | None = None) -> np.ndarray:
        """Mean onset strength sampled on a beat comb, one score per candidate phase."""
        t_hi = duration if t_hi is None else t_hi
        ks = np.arange(0, int(np.ceil(duration / period_s)) + 1)
        pts = phases[:, None] + ks[None, :] * period_s
        mask = (pts >= t_lo) & (pts < t_hi)
        vals = np.interp(pts / frame_t, np.arange(len(norm_on)), norm_on)
        return np.where(mask, vals, 0).sum(axis=1) / np.maximum(1, mask.sum(axis=1))

    # comb search: refine phase (2 ms steps, within +/-tol of the tracker grid; trackers run late)
    # and, for short clips where the tracker saw few beats, the period (+/-0.6%)
    tol = min(0.08, period * 0.2)
    span = 0.006 if len(tracked) < 48 else 0.0
    best = (-1.0, period, float(tracker_grid[0]))
    for cand in period * (1 + np.linspace(-span, span, 61 if span else 1)):
        phases = float(tracker_grid[0]) + np.arange(-tol, tol + 1e-9, 0.002)
        scores = comb(cand, phases)
        i = int(np.argmax(scores))
        if scores[i] > best[0]:
            best = (float(scores[i]), float(cand), float(phases[i]))
    period = best[1]
    grid = grid_from(best[2])
    shift = float(best[2] - tracker_grid[0])
    tol = min(0.08, period * 0.2)

    onset_frames = librosa.onset.onset_detect(onset_envelope=onset_env, sr=sr, hop_length=hop,
                                              backtrack=False, units="frames")
    onsets = librosa.frames_to_time(onset_frames, sr=sr, hop_length=hop)
    strengths = onset_env[onset_frames] if len(onset_frames) else np.array([])
    hits = 0
    for g in grid:
        if len(onsets) and float(np.min(np.abs(onsets - g))) <= tol:
            hits += 1
    matched = hits / max(1, len(grid))
    beats_shifted = tracked + shift

    def env_at(env: np.ndarray, t: float) -> float:
        f = int(round(t * sr / hop))
        lo, hi = max(0, f - 2), min(len(env), f + 3)
        return float(env[lo:hi].max()) if hi > lo else 0.0

    # first strong onset = first onset above 30% of the 95th-percentile strength
    first_strong = None
    if len(strengths):
        thresh = 0.3 * float(np.percentile(strengths, 95))
        for t, s in zip(onsets, strengths):
            if s >= thresh:
                first_strong = float(t)
                break

    norm_low = low / (low.max() or 1.0)
    phase_scores = []
    for p in range(meter):
        pts = grid[p::meter]
        if len(pts) == 0:
            phase_scores.append(0.0)
            continue
        s = np.mean([0.6 * env_at(norm_low, t) + 0.4 * env_at(norm_on, t) for t in pts])
        phase_scores.append(float(s))

    method = "accent"
    first_onset_phase = None
    if first_strong is not None:
        k = int(np.argmin(np.abs(grid - first_strong)))
        if abs(grid[k] - first_strong) <= tol:
            first_onset_phase = k % meter
    accent_phase = int(np.argmax(phase_scores))
    if downbeat is not None:
        k = int(np.argmin(np.abs(grid - downbeat)))
        phase = k % meter
        method = "override"
    elif first_onset_phase is None:
        phase = accent_phase
    else:
        # keep the first-onset phase unless accents favour another phase by >25%
        fo = phase_scores[first_onset_phase]
        if accent_phase != first_onset_phase and phase_scores[accent_phase] > fo * 1.25:
            phase, method = accent_phase, "accent"
        else:
            phase, method = first_onset_phase, "first-strong-onset"
    sorted_scores = sorted(phase_scores, reverse=True)
    confidence = 0.0 if sorted_scores[0] == 0 else round(
        float((sorted_scores[0] - (sorted_scores[1] if len(sorted_scores) > 1 else 0)) / sorted_scores[0]), 3)
    agree = first_onset_phase is not None and first_onset_phase == accent_phase

    downbeats = grid[phase::meter]
    bar_len = period * meter
    bars = []
    for n, t in enumerate(downbeats, start=1):
        bars.append({"bar": n, "start": round(float(t), 3), "end": round(float(min(t + bar_len, duration)), 3)})

    # beat labels on the grid
    grid_beats = []
    for k, t in enumerate(grid):
        pos = (k - phase) % meter + 1
        grid_beats.append({"t": round(float(t), 3), "beat": int(pos)})

    # RMS energy per 0.5 s
    win = int(sr * 0.5)
    energy = []
    peak_rms = 1e-9
    raw = []
    for start in range(0, len(y), win):
        seg = y[start:start + win]
        if len(seg) < win * 0.25:
            break
        r = float(np.sqrt(np.mean(seg ** 2)) + 1e-12)
        raw.append((start / sr, r))
        peak_rms = max(peak_rms, r)
    for t, r in raw:
        energy.append({"t": round(t, 2), "rms": round(r, 5), "db": round(20 * np.log10(r), 1),
                       "level": round(r / peak_rms, 3)})

    sections = section_candidates(y, sr, hop, grid, downbeats, meter, duration, sections_max)

    tempo_grid = 60.0 / period
    fd = float(downbeats[0]) if len(downbeats) else 0.0
    sec_txt = ", ".join(f"{s['t']:.2f}s" for s in sections[:4]) or "none found"
    summary = (
        f"{tempo_grid:.1f} BPM, {meter}/4, first downbeat {fd:.2f}s ({method}), bar {bar_len:.2f}s, "
        f"{len(bars)} bars in {duration:.1f}s; grid shifted {shift * 1000:+.0f} ms to onsets "
        f"({matched:.0%} of beats matched); section changes: {sec_txt}"
    )

    return {
        "version": 1,
        "generated_at": now_iso(),
        "summary": summary,
        "duration": round(duration, 3),
        "tempo": round(tempo_grid, 2),
        "tempo_tracker": round(tempo, 2),
        "beat_period": round(period, 4),
        "meter": meter,
        "bar_length": round(bar_len, 4),
        "first_downbeat": round(fd, 3),
        "downbeat_method": method,
        "downbeat_confidence": confidence,
        "downbeat_methods_agree": agree,
        "first_strong_onset": None if first_strong is None else round(first_strong, 3),
        "phase_check": {
            "shift_ms": round(shift * 1000, 1),
            "matched_fraction": round(matched, 3),
            "tolerance_ms": round(tol * 1000, 1),
            "note": "shift = onset-fitted grid minus the tracker's grid (negative = tracker ran late)",
        },
        "phase_scores": [round(s, 4) for s in phase_scores],
        "beats": [round(float(t), 3) for t in grid],
        "grid": grid_beats,
        "beats_tracked": [round(float(t), 3) for t in beats_shifted],
        "downbeats": [round(float(t), 3) for t in downbeats],
        "bars": bars,
        "onsets": [round(float(t), 3) for t in onsets],
        "energy": energy,
        "sections": sections,
    }


def section_candidates(y, sr, hop, grid, downbeats, meter, duration, limit):
    """Novelty peaks on a beat-synchronous self-similarity matrix, snapped to downbeats."""
    import numpy as np
    import librosa
    from scipy.ndimage import gaussian_filter1d
    from scipy.signal import find_peaks

    if len(grid) < meter * 6:
        return []
    frames = librosa.time_to_frames(grid, sr=sr, hop_length=hop)
    mfcc = librosa.feature.mfcc(y=y, sr=sr, hop_length=hop, n_mfcc=13)
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop)
    rms = librosa.feature.rms(y=y, hop_length=hop)
    feats = np.vstack([
        librosa.util.normalize(mfcc, axis=1),
        chroma,
        librosa.util.normalize(rms, axis=1),
    ])
    sync = librosa.util.sync(feats, frames, aggregate=np.median)
    sync = librosa.util.normalize(sync, axis=0)
    ssm = sync.T @ sync
    n = ssm.shape[0]
    half = max(2, meter * 2)
    ker_axis = np.arange(-half, half)
    g = np.exp(-0.5 * ((ker_axis + 0.5) / (half / 2)) ** 2)
    kernel = np.outer(g, g) * np.outer(np.sign(ker_axis + 0.5), np.sign(ker_axis + 0.5))
    padded = np.pad(ssm, half, mode="edge")
    nov = np.zeros(n)
    for i in range(n):
        block = padded[i:i + 2 * half, i:i + 2 * half]
        nov[i] = float(np.sum(block * kernel))
    nov = np.maximum(nov, 0)
    nov = gaussian_filter1d(nov, 1.0)
    if nov.max() <= 0:
        return []
    nov = nov / nov.max()
    peaks, props = find_peaks(nov, height=0.25, distance=meter * 4)
    out = []
    bounds = (meter * 2, n - meter * 2)
    for p in peaks:
        if p < bounds[0] or p > bounds[1]:
            continue
        t = float(grid[min(p, len(grid) - 1)])
        snapped = float(downbeats[int(np.argmin(np.abs(downbeats - t)))]) if len(downbeats) else t
        out.append({"t": round(snapped, 3), "raw_t": round(t, 3), "strength": round(float(nov[p]), 3)})
    out.sort(key=lambda s: -s["strength"])
    out = out[:limit]
    out.sort(key=lambda s: s["t"])
    # drop duplicates created by snapping
    dedup = []
    for s in out:
        if dedup and abs(dedup[-1]["t"] - s["t"]) < 1e-3:
            if s["strength"] > dedup[-1]["strength"]:
                dedup[-1] = s
            continue
        dedup.append(s)
    return dedup


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("audio", help="audio file (wav/mp3/...)")
    p.add_argument("--out", default="beats.json", help="output JSON path in the workspace (default: beats.json)")
    p.add_argument("--meter", type=int, default=4, help="beats per bar (default: 4)")
    p.add_argument("--bpm", type=float, help="tempo hint for the tracker (e.g. when it locks to half/double time)")
    p.add_argument("--downbeat", type=float, help="force the bar phase so this time is a downbeat")
    p.add_argument("--max-duration", type=float, help="analyze only the first N seconds")
    p.add_argument("--sections", type=int, default=8, help="max section-change candidates (default: 8)")
    args = p.parse_args()
    ws = workspace_root(args)
    src = resolve_input(ws, args.audio)
    if args.meter < 2 or args.meter > 12:
        raise ScriptError("--meter must be between 2 and 12")
    out = inside(ws, args.out)
    data = analyze(src, args.meter, args.bpm, args.downbeat, args.max_duration, args.sections)
    data["source"] = rel(ws, src)
    write_json(out, data)
    emit({
        "ok": True,
        "path": rel(ws, out),
        "summary": data["summary"],
        "tempo": data["tempo"],
        "meter": data["meter"],
        "first_downbeat": data["first_downbeat"],
        "bar_length": data["bar_length"],
        "downbeats": data["downbeats"][:16],
        "sections": [s["t"] for s in data["sections"]],
        "phase_shift_ms": data["phase_check"]["shift_ms"],
    }, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
