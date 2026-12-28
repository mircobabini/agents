/**
 * Optional team roster for the chat system prompt (TEAM_ROSTER_PATH).
 *
 * Accepts either `{ people: { <slug>: Person } }` (object map keyed by slug)
 * or a bare `Person[]`. Former members (status "former" / "inactive", or a
 * `left_date`) are skipped.
 */
import { readFileSync, statSync } from "node:fs";

export type RosterPerson = {
  name: string;
  aliases: string[];
  emails: string[];
  role: string | null;
  team: string | null;
  pronouns: string | null;
};

type RawPerson = Record<string, unknown>;

const MAX_ROSTER_PEOPLE = 60;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function strList(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
}

function isFormer(raw: RawPerson): boolean {
  const status = str(raw.status)?.toLowerCase();
  return status === "former" || status === "inactive" || Boolean(str(raw.left_date));
}

function toPerson(raw: RawPerson): RosterPerson | null {
  const name = str(raw.full_name) ?? str(raw.name);
  if (!name) return null;
  const emails = [...strList(raw.emails), ...strList(raw.email)].map((e) => e.toLowerCase());
  const role = str(raw.role);
  return {
    name,
    aliases: strList(raw.aliases).filter((a) => a !== name),
    emails: [...new Set(emails)],
    role: role && !/^TODO/i.test(role) ? role : null,
    team: str(raw.team),
    pronouns: str(raw.pronouns),
  };
}

export function parseRoster(data: unknown): RosterPerson[] {
  let rawPeople: unknown[] = [];
  if (Array.isArray(data)) {
    rawPeople = data;
  } else if (data && typeof data === "object") {
    const people = (data as Record<string, unknown>).people;
    if (Array.isArray(people)) rawPeople = people;
    else if (people && typeof people === "object") rawPeople = Object.values(people);
  }
  return rawPeople
    .filter((p): p is RawPerson => Boolean(p) && typeof p === "object" && !Array.isArray(p))
    .filter((p) => !isFormer(p))
    .map(toPerson)
    .filter((p): p is RosterPerson => p !== null)
    .slice(0, MAX_ROSTER_PEOPLE);
}

export function findRosterPerson(roster: RosterPerson[], email: string | undefined): RosterPerson | null {
  const needle = email?.trim().toLowerCase();
  if (!needle) return null;
  return roster.find((p) => p.emails.includes(needle)) ?? null;
}

export function formatRoster(roster: RosterPerson[]): string {
  return roster
    .map((p) => {
      const bits = [p.name];
      if (p.aliases.length) bits.push(`aka ${p.aliases.join(", ")}`);
      if (p.role) bits.push(p.role);
      if (p.pronouns) bits.push(p.pronouns);
      if (p.emails.length) bits.push(p.emails.join(", "));
      return `- ${bits.join(" | ")}`;
    })
    .join("\n");
}

let cache: { path: string; mtimeMs: number; roster: RosterPerson[] } | null = null;
let warnedRosterError: string | null = null;

/** Load and cache the roster; re-reads when the file changes. Missing or bad file → []. */
export function loadTeamRoster(path: string): RosterPerson[] {
  if (!path) return [];
  try {
    const { mtimeMs } = statSync(path);
    if (cache && cache.path === path && cache.mtimeMs === mtimeMs) return cache.roster;
    const roster = parseRoster(JSON.parse(readFileSync(path, "utf8")));
    cache = { path, mtimeMs, roster };
    return roster;
  } catch (err) {
    const key = `${path}:${(err as { code?: string })?.code ?? (err as Error)?.message}`;
    if (warnedRosterError !== key) {
      warnedRosterError = key;
      console.warn(`[team-roster] could not load ${path}: ${(err as Error)?.message ?? err}`);
    }
    return [];
  }
}

/** Prompt section for the roster; null when empty or the viewer doesn't see team context (invited non-admins). */
export function teamRosterBlock(roster: RosterPerson[], seesTeamContext: boolean): string | null {
  if (!roster.length || !seesTeamContext) return null;
  return `## Team Roster\nPeople who work here. Use it to recognize names and emails; it does not tell you who is typing (see Active User).\n${formatRoster(roster)}`;
}
