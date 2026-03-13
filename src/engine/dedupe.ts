// src/engine/dedupe.ts
//
// Goal of this module:
// - Take the raw “Results” export rows (where each match is often reported twice:
//   once from Team A’s perspective and once from Team B’s perspective)
// - Deduplicate them into ONE row per match (winner/loser/tie)
// - Produce a diagnostics report that highlights weird cases (single-reported matches,
//   contradictory outcomes, groups with unexpected row counts, etc.)
// - Return a “matches_for_elo” list that excludes forfeits and unknown outcomes.

export type RawResultRow = {
  "Event Name": string;
  "Match Date": string;
  "Team Code": string;
  "Team Name": string;
  "Opposing Team Code": string;
  "Opposing Team Name": string;
  Outcome: string;
};

export type DedupedMatch = {
  // Stable ID that should uniquely identify a match in the export.
  // We build it from: event name + match day + unordered pair of team codes.
  match_id: string;

  event: string;

  // Date-only key (UTC) used to group and sort matches.
  match_date: string; // YYYY-MM-DD (UTC)

  // Winner/loser codes/names.
  // For a TIE, winner_* and loser_* are populated with the two teams from the first row in the group.
  winner_code: string;
  winner_name: string;
  loser_code: string;
  loser_name: string;

  // Result category:
  // - WIN: we determined which team won
  // - TIE: tie outcome
  // - UNKNOWN: could not confidently determine (data inconsistency)
  result: "WIN" | "TIE" | "UNKNOWN";

  // True if the win/loss was by forfeit, or the losing row indicates forfeit.
  // We exclude these from Elo because forfeits often aren’t “true strength” signals.
  is_forfeit: boolean;

  // How many raw rows were grouped into this single deduped match.
  // Typically should be 2 (double-reported), but can be 1 (single-reported) or >2 (weird).
  source_rows: number;

  // Human-readable label for anomalies:
  // SINGLE_REPORTED, SINGLE_REPORTED_TIE, UNKNOWN_OUTCOME, ANOMALY_GROUP:...
  notes: string;
};

export type DedupeReportRow = {
  // A row to make anomalies visible (trust builder).
  match_id: string;
  event: string;
  match_date: string;

  // Unordered pair of team codes
  pair: string;

  // Number of raw rows in this group
  group_size: number;

  // Reason this group is in the report
  notes: string;
};

// Normalize a value to a predictable string form:
// - convert null/undefined to ""
// - trim outer whitespace
// - collapse internal whitespace to single spaces
function norm(v: any) {
  return String(v ?? "").trim().replace(/\s+/g, " ");
}

// Parse the raw match date from the export.
// Export sometimes includes Excel serial dates (all digits) or date strings.
function parseMatchDate(raw: string): Date | null {
  const s = norm(raw);
  if (!s) return null;

  // Excel serial date (all digits)
  // Excel stores dates as days since 1899-12-30 (with quirks); this origin matches your earlier work.
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    const origin = Date.UTC(1899, 11, 30); // 1899-12-30
    return new Date(origin + n * 24 * 60 * 60 * 1000);
  }

  // Otherwise attempt standard JS date parsing.
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Convert a Date to YYYY-MM-DD using UTC fields.
// Important: using UTC avoids timezone shifting that could move a match into the wrong day.
function isoDayUTC(d: Date) {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// Normalize the Outcome text into one of these buckets.
// This simplifies later “who won?” logic.
function outcomeType(outcome: string) {
  const o = norm(outcome).toLowerCase();
  if (o === "won") return "WON";
  if (o === "lost") return "LOST";
  if (o === "tie") return "TIE";
  if (o === "forfeit") return "FORFEIT";
  if (o === "won by forfeit") return "WON_BY_FORFEIT";
  return "UNKNOWN";
}

export function dedupeResults(rows: RawResultRow[]) {
  const matches: DedupedMatch[] = [];
  const report: DedupeReportRow[] = [];

  // ------------------------------------------------------------
  // 1) Filter & normalize raw rows
  // ------------------------------------------------------------
  // We normalize key string fields and keep only rows where Outcome is present.
  // Some exports might include blank lines or summary rows; this helps ignore them.
  const filtered = rows
    .map((r) => ({
      event: norm(r["Event Name"]),
      matchDateRaw: norm(r["Match Date"]),
      teamCode: norm(r["Team Code"]),
      teamName: norm(r["Team Name"]),
      oppCode: norm(r["Opposing Team Code"]),
      oppName: norm(r["Opposing Team Name"]),
      outcome: norm(r.Outcome),
    }))
    .filter((r) => r.outcome);

  // ------------------------------------------------------------
  // 2) Group rows into candidate “same match” buckets
  // ------------------------------------------------------------
  // We assume a match is uniquely identified by:
  //   (event name) + (match day) + (unordered pair of team codes)
  //
  // Why unordered pair?
  // - The match is double-reported: Team A row shows opponent Team B, and vice versa.
  // - Sorting the two codes makes the key consistent no matter which side reported it.
  //
  // Potential limitations:
  // - If two teams play multiple times the same day in the same event, this will COLLIDE.
  //   (Not typical for volleyball, but it’s possible in some formats.)
  const groups = new Map<string, any[]>();

  for (const r of filtered) {
    const d = parseMatchDate(r.matchDateRaw);
    if (!d || !r.event || !r.teamCode || !r.oppCode) continue;

    const dateKey = isoDayUTC(d);
    const pair = [r.teamCode, r.oppCode].sort().join("|");
    const match_id = `${r.event}|${dateKey}|${pair}`;

    if (!groups.has(match_id)) groups.set(match_id, []);
    groups.get(match_id)!.push({ ...r, dateKey, pair });
  }

  // ------------------------------------------------------------
  // 3) Reduce each group to exactly ONE deduped match
  // ------------------------------------------------------------
  // For each match_id group, we try to determine:
  // - WIN: winner/loser based on a WON row and a LOST row (ideal), or single-reported
  // - TIE: if tie rows exist and no win/loss rows exist
  // - UNKNOWN: contradictions or missing/unknown outcomes
  for (const [match_id, g] of groups.entries()) {
    const { event, dateKey, pair } = g[0];
    const group_size = g.length;

    // Partition group rows by normalized outcome types.
    const winRows = g.filter((x) =>
      ["WON", "WON_BY_FORFEIT"].includes(outcomeType(x.outcome))
    );
    const lossRows = g.filter((x) =>
      ["LOST", "FORFEIT"].includes(outcomeType(x.outcome))
    );
    const tieRows = g.filter((x) => outcomeType(x.outcome) === "TIE");

    let result: DedupedMatch["result"] = "UNKNOWN";
    let is_forfeit = false;
    let notes = "";

    let winner_code = "";
    let winner_name = "";
    let loser_code = "";
    let loser_name = "";

    // Case A: tie
    // If we see tie rows and no win/loss rows, treat as tie.
    // Even if it’s single-reported, we accept tie but mark it.
    if (tieRows.length >= 1 && winRows.length === 0 && lossRows.length === 0) {
      result = "TIE";

      // For ties, we simply store the two teams as they appear in the first row.
      // (You could also store both team codes in a separate structure, but this is sufficient for now.)
      winner_code = g[0].teamCode;
      winner_name = g[0].teamName;
      loser_code = g[0].oppCode;
      loser_name = g[0].oppName;

      if (group_size === 1) notes = "SINGLE_REPORTED_TIE";
    }

    // Case B: double-reported win/loss
    // Best case: at least one “won” row and at least one “lost” row exist.
    else if (winRows.length >= 1 && lossRows.length >= 1) {
      const w = winRows[0];
      const l = lossRows[0];

      result = "WIN";

      // Winner is the team from the won row; loser is from the lost row.
      winner_code = w.teamCode;
      winner_name = w.teamName;
      loser_code = l.teamCode;
      loser_name = l.teamName;

      // Forfeits:
      // - Winner might be "won by forfeit"
      // - Loser might be "forfeit"
      is_forfeit =
        outcomeType(w.outcome) === "WON_BY_FORFEIT" ||
        outcomeType(l.outcome) === "FORFEIT";
    }

    // Case C: single-reported win/loss
    // We only have 1 row in the group (source_rows === 1).
    // We still infer winner/loser from that row’s perspective.
    else if (group_size === 1) {
      const r = g[0];
      const ot = outcomeType(r.outcome);

      if (ot === "WON" || ot === "WON_BY_FORFEIT") {
        result = "WIN";
        winner_code = r.teamCode;
        winner_name = r.teamName;
        loser_code = r.oppCode;
        loser_name = r.oppName;
        is_forfeit = ot === "WON_BY_FORFEIT";
        notes = "SINGLE_REPORTED";
      } else if (ot === "LOST" || ot === "FORFEIT") {
        result = "WIN";
        // If Team A says “lost”, the opponent must be the winner.
        winner_code = r.oppCode;
        winner_name = r.oppName;
        loser_code = r.teamCode;
        loser_name = r.teamName;
        is_forfeit = ot === "FORFEIT";
        notes = "SINGLE_REPORTED";
      } else {
        // Outcome was blank or unrecognized
        notes = "UNKNOWN_OUTCOME";
      }
    }

    // Case D: anomaly group
    // Examples:
    // - group_size > 2
    // - contradictory outcomes (e.g., multiple WON rows and no LOST rows)
    // - mixed types that don’t form a coherent WIN or TIE story
    else {
      notes = `ANOMALY_GROUP:${g.map((x) => outcomeType(x.outcome)).join(",")}`;
    }

    // Record the deduped match (even if unknown) so we can count/report it.
    matches.push({
      match_id,
      event,
      match_date: dateKey,
      winner_code,
      winner_name,
      loser_code,
      loser_name,
      result,
      is_forfeit,
      source_rows: group_size,
      notes,
    });

    // Anything non-standard should be visible in a report:
    // - group_size != 2 (not clean double-report)
    // - result UNKNOWN (we couldn't determine winner/loser/tie)
    if (group_size !== 2 || result === "UNKNOWN") {
      report.push({
        match_id,
        event,
        match_date: dateKey,
        pair,
        group_size,
        notes:
          notes ||
          (group_size !== 2 ? "NON_STANDARD_GROUP_SIZE" : "UNKNOWN"),
      });
    }
  }

  // ------------------------------------------------------------
  // 4) Produce Elo-ready matches and summary stats
  // ------------------------------------------------------------
  // We exclude:
  // - forfeits (not a “true” strength signal)
  // - unknowns (unreliable/inconsistent rows)
  const matches_for_elo = matches.filter(
    (m) => !m.is_forfeit && m.result !== "UNKNOWN"
  );

  const singleReportedCount = matches_for_elo.filter((m) => m.source_rows === 1).length;

  // "Anomaly groups" count includes:
  // - groups with >2 source rows
  // - result UNKNOWN
  // - explicit ANOMALY_GROUP notes
  const anomalyGroupsCount = matches.filter(
    (m) =>
      m.source_rows > 2 ||
      m.result === "UNKNOWN" ||
      (m.notes ?? "").startsWith("ANOMALY_GROUP")
  ).length;

  // Summary is intended as a “trust builder” / coverage view.
  const summary = {
    // Outcome rows in upload (raw match rows with an Outcome value)
    total_match_rows_in_upload: filtered.length,

    // Unique matches after dedupe and after excluding forfeits/unknowns
    unique_deduped_matches: matches_for_elo.length,

    // How many deduped matches only had one raw row (missing the opposite side)
    single_reported_matches: singleReportedCount,
    single_reported_percent: matches_for_elo.length
      ? Math.round((singleReportedCount / matches_for_elo.length) * 1000) / 10
      : 0,

    // Ties in Elo-ready matches
    ties: matches_for_elo.filter((m) => m.result === "TIE").length,

    // Forfeits detected before filtering out
    forfeits_excluded: matches.filter((m) => m.is_forfeit).length,

    // Count of “weird” groups / unknowns / contradictions
    anomaly_groups: anomalyGroupsCount,

    // Extra context
    raw_rows: rows.length,
    unique_match_ids: groups.size,
  };

  return { matches: matches_for_elo, report, summary };
}