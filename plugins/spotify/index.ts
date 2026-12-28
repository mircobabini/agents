/**
 * Spotify Plugin for Stranger Agents.
 *
 * Gives a workspace agent read-only access to one Spotify account's listening
 * history: recently played tracks, top artists/tracks, and an aggregated
 * listening profile with artist genres.
 *
 * Single-account by design — the operator authorizes once (authorization code
 * flow) and the refresh token lives server-side. Only workspaces whose
 * manifest grants `spotify: { tools: [spotifyListening] }` see the tool.
 *
 * Configuration (env vars):
 *   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET   app credentials
 *   SPOTIFY_TOKEN_FILE     JSON file holding { refresh_token } (rotated tokens are written back)
 *   SPOTIFY_REFRESH_TOKEN  alternative to SPOTIFY_TOKEN_FILE
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tool } from "ai";
import { z } from "zod";
import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";

const API = "https://api.spotify.com/v1";
const GENRE_TTL_MS = 24 * 3600 * 1000;

const SPOTIFY_PROMPT = `## Spotify Listening

**spotifyListening** reads the workspace owner's real Spotify history (read-only).

- \`view: "recent"\` — last ~50 plays with timestamps, artists, album, and artist genres.
- \`view: "top"\` — top artists or tracks for short_term (~4 weeks), medium_term (~6 months), or long_term.
- \`view: "profile"\` — aggregated: recent genres and artists by weight, top artists, top tracks. Best starting point for "what have I been into lately" or writing songs that fit their taste.

Genres mostly come from MusicBrainz community tags (Spotify returns none for dev-mode apps) — treat them as hints, and when an artist has none, infer the sound from the artist yourself. Use listening data as taste context; don't recite the list back unless asked.`;

type SpotifyArtist = { id: string; name: string; genres?: string[] };
type SpotifyTrack = { name: string; artists: SpotifyArtist[]; album?: { name: string } };
type SpotifyBody = Record<string, unknown> & { error?: { message?: string } };

type Token = { access_token?: string; refresh_token?: string; expires_at?: number; [k: string]: unknown };

let memToken: Token | null = null;
const genreCache = new Map<string, { name: string; genres: string[]; fetched: number }>();

function readToken(): Token | null {
  const file = process.env.SPOTIFY_TOKEN_FILE?.trim();
  if (file) {
    try {
      return JSON.parse(readFileSync(file, "utf-8")) as Token;
    } catch {
      /* fall through to env */
    }
  }
  const refresh = process.env.SPOTIFY_REFRESH_TOKEN?.trim();
  return refresh ? { refresh_token: refresh } : null;
}

function persistToken(token: Token) {
  memToken = token;
  const file = process.env.SPOTIFY_TOKEN_FILE?.trim();
  if (!file) return;
  try {
    writeFileSync(file, JSON.stringify(token, null, 2), { mode: 0o600 });
  } catch (err) {
    console.warn(`[spotify] could not write token file: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function accessToken(): Promise<string> {
  const id = process.env.SPOTIFY_CLIENT_ID?.trim();
  const secret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  if (!id || !secret) throw new Error("Spotify is not configured (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET missing).");
  // Re-read the file each refresh so a token rotated by another process is picked up.
  const current = memToken?.access_token && (memToken.expires_at || 0) > Date.now() + 60_000 ? memToken : readToken();
  if (!current?.refresh_token) throw new Error("Spotify account not authorized yet (no refresh token).");
  if (current.access_token && (current.expires_at || 0) > Date.now() + 60_000) {
    memToken = current;
    return current.access_token;
  }
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: current.refresh_token }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Spotify token refresh failed: ${body.error || res.status} ${body.error_description || ""}`.trim());
  const next: Token = {
    ...current,
    access_token: String(body.access_token),
    refresh_token: (body.refresh_token as string) || current.refresh_token,
    expires_at: Date.now() + Number(body.expires_in || 3600) * 1000,
  };
  persistToken(next);
  return next.access_token as string;
}

async function api(path: string, params: Record<string, string | number> = {}): Promise<SpotifyBody | null> {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken()}` } });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get("retry-after")) || 2) * 1000));
      continue;
    }
    if (res.status === 204) return null;
    const body = (await res.json().catch(() => ({}))) as SpotifyBody;
    if (!res.ok) throw new Error(`Spotify ${path} → ${res.status}: ${body.error?.message || "request failed"}`);
    return body;
  }
  throw new Error(`Spotify ${path} → rate limited`);
}

// The CLI (scripts/lib/spotify.mjs) caches MusicBrainz genres beside the token file; dev-mode Spotify genres are empty.
function sharedArtistCache(): Record<string, { genres?: string[] }> {
  const file = process.env.SPOTIFY_TOKEN_FILE?.trim();
  if (!file) return {};
  try {
    return JSON.parse(readFileSync(join(dirname(file), "artist-cache.json"), "utf-8"));
  } catch {
    return {};
  }
}

async function genresFor(ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const shared = sharedArtistCache();
  for (const id of ids) {
    if (shared[id]?.genres?.length) {
      out.set(id, shared[id].genres!);
      continue;
    }
    const hit = genreCache.get(id);
    if (hit && Date.now() - hit.fetched < GENRE_TTL_MS) {
      out.set(id, hit.genres);
      continue;
    }
    try {
      const a = await api(`/artists/${id}`);
      const entry = { name: String(a?.name || id), genres: (a?.genres as string[] | undefined) || [], fetched: Date.now() };
      genreCache.set(id, entry);
      out.set(id, entry.genres);
    } catch {
      out.set(id, []);
    }
  }
  return out;
}

async function recent(limit: number) {
  const body = await api("/me/player/recently-played", { limit: Math.min(50, Math.max(1, limit)) });
  const items = (body?.items || []) as Array<{ played_at: string; track: SpotifyTrack }>;
  const genres = await genresFor([...new Set(items.flatMap((it) => it.track.artists.map((a) => a.id)))]);
  return items.map((it) => ({
    played_at: it.played_at,
    track: it.track.name,
    artists: it.track.artists.map((a) => a.name),
    album: it.track.album?.name,
    genres: [...new Set(it.track.artists.flatMap((a) => genres.get(a.id) || []))],
  }));
}

async function top(type: "artists" | "tracks", range: string, limit: number) {
  const body = await api(`/me/top/${type}`, { time_range: range, limit: Math.min(50, Math.max(1, limit)) });
  const items = (body?.items || []) as Array<SpotifyArtist & Partial<SpotifyTrack>>;
  const shared = type === "artists" ? sharedArtistCache() : {};
  return items.map((it) =>
    type === "artists"
      ? { name: it.name, genres: it.genres?.length ? it.genres : shared[it.id]?.genres || [] }
      : { name: it.name, artists: (it.artists || []).map((a) => a.name), album: it.album?.name },
  );
}

function tally(values: string[]) {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

async function profile() {
  const plays = await recent(50);
  const [topArtists, topTracks] = await Promise.all([
    top("artists", "short_term", 30).catch(() => []),
    top("tracks", "short_term", 20).catch(() => []),
  ]);
  return {
    window: plays.length ? { from: plays.at(-1)!.played_at, to: plays[0].played_at } : null,
    recentGenres: tally(plays.flatMap((p) => p.genres)).slice(0, 25).map(([genre, weight]) => ({ genre, weight })),
    recentArtists: tally(plays.flatMap((p) => p.artists)).slice(0, 25).map(([name, plays]) => ({ name, plays })),
    topArtists4wk: topArtists,
    topTracks4wk: topTracks,
    recentTracks: plays.slice(0, 20).map((p) => `${p.artists.join(", ")} — ${p.track}`),
  };
}

const spotifyTools = {
  spotifyListening: tool({
    description:
      "Read the workspace owner's Spotify listening history (read-only). view 'recent' = last plays with genres, 'top' = top artists/tracks for a time range, 'profile' = aggregated genres/artists/top items.",
    inputSchema: z.object({
      view: z.enum(["recent", "top", "profile"]).describe("recent | top | profile"),
      type: z.enum(["artists", "tracks"]).optional().describe("For view 'top' (default artists)"),
      range: z.enum(["short_term", "medium_term", "long_term"]).optional().describe("For view 'top': ~4 weeks, ~6 months, or years (default short_term)"),
      limit: z.number().optional().describe("Max items, 1-50 (default 50 for recent, 20 for top)"),
    }),
    execute: async ({ view, type, range, limit }) => {
      try {
        if (view === "recent") return { tracks: await recent(limit || 50) };
        if (view === "top") return { items: await top(type || "artists", range || "short_term", limit || 20) };
        return await profile();
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  }),
};

const spotifyPlugin: StrangerAgentsPlugin = {
  name: "spotify",
  label: "Spotify",
  description: "Read-only Spotify listening history (recently played, top artists/tracks, genres) for one authorized account",

  register() {
    if (!process.env.SPOTIFY_CLIENT_ID || (!process.env.SPOTIFY_TOKEN_FILE && !process.env.SPOTIFY_REFRESH_TOKEN)) {
      console.warn("[spotify] plugin loaded but SPOTIFY_CLIENT_ID / SPOTIFY_TOKEN_FILE are unset — spotifyListening will return an error");
    }

    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "spotify", "tools", "spotifyListening")) return tools;
      return { ...tools, ...spotifyTools };
    });

    addFilter("system:promptSections", (sections: unknown[], context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "spotify", "context", "spotify-listening")) return sections;
      return [...sections, { id: "spotify-listening", plugin: "spotify", content: SPOTIFY_PROMPT }];
    });
  },
};

export default spotifyPlugin;
