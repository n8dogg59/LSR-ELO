// src/engine/weekly.ts
//
// Goal of this module (high level):
// - Parse the “Weekly Results” CSV tab into normalized entries we can use for weighting.
// - Build a WeeklyContext that lets Elo:
//    1) Detect whether a tournament-weekend-age has multiple divisions (Open/Club/etc).
//    2) Look up a team’s division letter for that tournament-weekend-age.
//    3) Get the set of teams (“entrants”) in a tournament-weekend-age so Elo can infer
//       event difficulty from the strength of the field.
//    4) Map “event abbreviations” from Weekly Results (Countdown, CTPL#1, etc.) to the full
//       Event Name strings in the Results export (and vice versa), using match participation.
//
// Key idea:
// - Weekly Results uses short-ish “event abbreviations” in the concatenate column.
// - Results export uses full Event Name strings.
// - We learn a mapping by looking at: “which Results Event Name did the same teams play
//   on the same weekend?” and picking the most common match.
//
// IMPORTANT nuance (10/11 merge):
// - Your Elo merges ages 10 and 11 into one pool ("10/11").
// - To make Weekly Results join work consistently, we normalize weekly age key "11" -> "10"
//   when building lookup keys. (weekly.ts does this in normalizeAgeKey()).

import type { DedupedMatch } from "@/engine/dedupe";

// Raw row shape from Weekly Results CSV export (headers must match exactly)
export type WeeklyRow = {
  "11 digit": string;     // team code
  "Date/Tourn": string;   // e.g. "13-Dec" (represents the tournament weekend date)
  concatenate: string;    // e.g. "Countdown -16C (78) -36th"
};

// Parsed, normalized weekly entry that we can join to Results matches
export type WeeklyEntry = {
  team_code: string;      // UPPERCASE team code
  weekend: string;        // YYYY-MM-DD (Saturday / tournament weekend)
  event_abbrev: string;   // "Countdown", "CTPL#1", "MLK-SA", etc.
  age: string;            // "16", "10", "11"
  div_letter: string;     // "O", "C", "N", "" (no letter)
};

// The context object consumed by elo.ts
export type WeeklyContext = {
  // For each event-weekend-age, do we see ANY team with a division letter?
  // If yes, Elo uses ONLY division weights (Open/Club/etc).
  // key: `${weekend}|${eventAbbrev}|${age}`
  eventHasDivisions: Set<string>;

  // Per-team division letter lookup
  // key: `${team}|${weekend}|${eventAbbrev}|${age}` -> letter (or "")
  teamEntryDiv: Map<string, string>;

  // Learned mapping between Weekly event abbreviations and Results Event Name strings.
  // Used so Elo can join a match's Results event string -> weekly abbrev.
  abbrevToEventName: Map<string, string>;
  eventNameToAbbrev: Map<string, string>;

  // Entrants (unique team codes) for each event-weekend-age.
  // Elo uses this to infer tournament difficulty when the event has no divisions.
  // key: `${weekend}|${eventAbbrev}|${age}`
  eventEntrants: Map<string, Set<string>>;
};

// ---------------------------------------------------------------------------
// String/date helpers
// ---------------------------------------------------------------------------

// Normalize strings to reduce join problems from odd whitespace.
function norm(s: any) {
  return String(s ?? "").trim().replace(/\s+/g, " ");
}

function toIsoDay(d: Date) {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// Weekly Results "Date/Tourn" appears to be like "13-Dec" without a year.
// We infer year based on season logic:
// - Aug-Dec => previous year (2025)
// - Jan-Jul => current year (2026)
// Adjust these if your ranking season year shifts.
function parseWeeklyDateToWeekend(dateTourn: string): string | null {
  const s = norm(dateTourn);
  if (!s) return null;

  // Parse day-month first using a dummy year (2000) to get month/day reliably.
  const d = new Date(`${s}-2000`);
  if (Number.isNaN(d.getTime())) return null;

  const month = d.getMonth() + 1;
  const day = d.getDate();

  const year = month >= 8 ? 2025 : 2026;

  // Treat this as Saturday of the tournament weekend (Weekly Results essentially provides the weekend date).
  const weekend = new Date(Date.UTC(year, month - 1, day));
  return toIsoDay(weekend);
}

// ---------------------------------------------------------------------------
// Parse concatenate column into (event_abbrev, age, division letter)
// ---------------------------------------------------------------------------
//
// Examples:
//   "Countdown -16C (78) -36th"   => event_abbrev="Countdown", age="16", div_letter="C"
//   "SoTxPL#1 -16O (12) -4th"     => event_abbrev="SoTxPL#1", age="16", div_letter="O"
//   "CTPL#1 -18s (7) -2nd"        => event_abbrev="CTPL#1", age="18", div_letter=""   (the "s" is not a division)
//   "MLK-SA -16s (30) -5th"       => event_abbrev="MLK-SA", age="16", div_letter=""
//
// IMPORTANT: event names can contain hyphens, so we match the FIRST " - <age><letter?>" occurrence.
export function parseConcatenate(
  concat: string
): { event_abbrev: string; age: string; div_letter: string } | null {
  const t = norm(concat);
  if (!t) return null;

  // Match:
  //   group 1: everything up to the first " - <2 digits><optional letter>"
  //   group 2: the 2-digit age
  //   group 3: an optional letter (division or the trailing 's')
  const m = t.match(/^(.*?)(?:\s*-\s*)(\d{2})([A-Za-z])?/);
  if (!m) return null;

  const event_abbrev = norm(m[1]);
  const age = m[2];

  let letter = (m[3] ?? "").toUpperCase();

  // In many rows you see "-16s" / "-18s" meaning just age group (no division),
  // so treat "S" as "no division letter".
  if (letter === "S") letter = "";

  return { event_abbrev, age, div_letter: letter };
}

// ---------------------------------------------------------------------------
// Convert WeeklyRow[] -> WeeklyEntry[]
// ---------------------------------------------------------------------------
// This normalizes team_code casing and converts Date/Tourn into a YYYY-MM-DD weekend key.
export function parseWeeklyRows(rows: WeeklyRow[]): WeeklyEntry[] {
  const out: WeeklyEntry[] = [];

  for (const r of rows) {
    const team_code = norm(r["11 digit"]).toUpperCase();
    if (!team_code) continue;

    const weekend = parseWeeklyDateToWeekend(r["Date/Tourn"]);
    if (!weekend) continue;

    const parsed = parseConcatenate(r.concatenate);
    if (!parsed) continue;

    out.push({
      team_code,
      weekend,
      event_abbrev: parsed.event_abbrev,
      age: parsed.age,
      div_letter: parsed.div_letter,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Results-side helper: compute weekend key from match date
// ---------------------------------------------------------------------------
// We map match_date -> Saturday of that weekend so it lines up with Weekly Results date logic.
function saturdayOfMatch(matchDateISO: string): string {
  const d = new Date(`${matchDateISO}T00:00:00Z`);
  const day = d.getUTCDay(); // 0 Sun, 6 Sat
  const diff = 6 - day;
  const sat = new Date(d.getTime() + diff * 24 * 60 * 60 * 1000);
  return toIsoDay(sat);
}

// ---------------------------------------------------------------------------
// Age-key normalization (10/11 merge support)
// ---------------------------------------------------------------------------
// Because Elo merges ages 10 and 11, we store weekly keys under a normalized age:
// - "11" => "10"
// This ensures a match in the merged 10/11 pool can find weekly division/entrants info reliably.
function normalizeAgeKey(age: string): string {
  const a = norm(age);
  return a === "11" ? "10" : a;
}

// ---------------------------------------------------------------------------
// Build WeeklyContext
// ---------------------------------------------------------------------------
// Inputs:
// - dedupedMatches: Elo-ready deduped matches (from Results export)
// - weeklyEntries: parsed weekly entries (from Weekly Results tab)
//
// Outputs:
// - eventHasDivisions: which event-weekend-age have any division letters
// - teamEntryDiv: lookup per team per event-weekend-age
// - eventEntrants: entrants list per event-weekend-age
// - eventNameToAbbrev / abbrevToEventName: mapping between Results event strings and weekly abbrevs
export function buildWeeklyContext(
  dedupedMatches: DedupedMatch[],
  weeklyEntries: WeeklyEntry[]
): WeeklyContext {
  const eventHasDivisions = new Set<string>();
  const teamEntryDiv = new Map<string, string>();
  const eventEntrants = new Map<string, Set<string>>();

  // -------------------------------------------------------------------------
  // 1) Build “division presence”, “team division letter”, and “entrants” maps
  // -------------------------------------------------------------------------
  // We build keys using normalized ages (11 -> 10) to support the 10/11 merged pool.
  for (const e of weeklyEntries) {
    const ageKey = normalizeAgeKey(e.age);

    // eventKey groups all teams in the same tournament weekend + event abbreviation + age bucket
    const eventKey = `${e.weekend}|${e.event_abbrev}|${ageKey}`;

    // Entrants set collects every team_code that appears in Weekly Results for that eventKey
    if (!eventEntrants.has(eventKey)) eventEntrants.set(eventKey, new Set());
    eventEntrants.get(eventKey)!.add(e.team_code);

    // If any team has a division letter, we treat this eventKey as “has divisions”
    if (e.div_letter) eventHasDivisions.add(eventKey);

    // Per-team division letter lookup
    const teamKey = `${e.team_code}|${e.weekend}|${e.event_abbrev}|${ageKey}`;
    teamEntryDiv.set(teamKey, e.div_letter); // may be "" (no division)
  }

  // -------------------------------------------------------------------------
  // 2) Learn mapping from weekly event abbreviations -> full Results Event Name
  // -------------------------------------------------------------------------
  // Weekly uses event_abbrev (Countdown, CTPL#1, etc.).
  // Results matches have a full event name string (m.event).
  //
  // We learn mapping by:
  // - For each team + weekend, record which Results event strings they played in.
  // - For each weekly entry, count occurrences of those Results event strings for its event_abbrev.
  // - Pick the most frequent Results event string as the mapping for that abbrev.
  //
  // This approach is robust even when event names differ slightly from abbrev strings.

  // Map: "TEAM|WEEKEND" -> Set of Results Event Names they appear in on that weekend
  const matchesByTeamWeekend = new Map<string, Set<string>>();

  for (const m of dedupedMatches) {
    const weekend = saturdayOfMatch(m.match_date);
    const ev = m.event;

    const w = (m.winner_code || "").toUpperCase();
    const l = (m.loser_code || "").toUpperCase();
    if (!w || !l) continue;

    const k1 = `${w}|${weekend}`;
    const k2 = `${l}|${weekend}`;

    if (!matchesByTeamWeekend.has(k1)) matchesByTeamWeekend.set(k1, new Set());
    if (!matchesByTeamWeekend.has(k2)) matchesByTeamWeekend.set(k2, new Set());

    matchesByTeamWeekend.get(k1)!.add(ev);
    matchesByTeamWeekend.get(k2)!.add(ev);
  }

  // Map: event_abbrev -> Map<Results Event Name, count>
  const abbrevCounts = new Map<string, Map<string, number>>();

  for (const e of weeklyEntries) {
    const key = `${e.team_code}|${e.weekend}`;
    const evSet = matchesByTeamWeekend.get(key);
    if (!evSet || evSet.size === 0) continue;

    if (!abbrevCounts.has(e.event_abbrev)) abbrevCounts.set(e.event_abbrev, new Map());
    const c = abbrevCounts.get(e.event_abbrev)!;

    for (const evName of evSet.values()) {
      c.set(evName, (c.get(evName) ?? 0) + 1);
    }
  }

  // Final mappings:
  // - abbrevToEventName: Weekly abbrev -> best matching Results event string
  // - eventNameToAbbrev: Results event string -> Weekly abbrev
  const abbrevToEventName = new Map<string, string>();
  const eventNameToAbbrev = new Map<string, string>();

  for (const [abbrev, counts] of abbrevCounts.entries()) {
    let bestName = "";
    let best = 0;

    // Choose the Results event string with the highest support count for this abbrev.
    for (const [name, n] of counts.entries()) {
      if (n > best) {
        best = n;
        bestName = name;
      }
    }

    // If we found a candidate, store it.
    if (bestName) {
      abbrevToEventName.set(abbrev, bestName);
      eventNameToAbbrev.set(bestName, abbrev);
    }
  }

  return {
    eventHasDivisions,
    teamEntryDiv,
    abbrevToEventName,
    eventNameToAbbrev,
    eventEntrants,
  };
}