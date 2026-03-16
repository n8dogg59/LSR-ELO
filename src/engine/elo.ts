// src/engine/elo.ts
//
// Goal of this module (high level):
// - Take a list of deduped match outcomes (winner/loser/tie) and produce an Elo-style rating
//   for each team, split by age group.
// - Apply several "real-world cleanup" weights so results are more reasonable when data is incomplete:
//
//   1) Recency weighting: older matches matter less (volleyball teams change over the season).
//   2) Opponent confidence weighting: wins vs opponents with little data move ratings less.
//   3) Repeat-opponent cap: after teams play each other many times, additional matches count less
//      (reduces "pod inflation").
//   4) Event weighting using Weekly Results:
//        - If an event-weekend-age has divisions (O/C/etc), use ONLY division weight.
//        - If it has no divisions, infer tournament difficulty from the median rating of "known" entrants
//          right before that event (pre-event field strength).
//
// - Compute additional explainability metrics to help debug "why is this team ranked high?":
//   - SoS (strength of schedule) = median opponent rating at match time.
//   - WAE (wins above expectation) = sum of (actual - expected) across matches.
//   - WAE per match = WAE / matches.
//   - Quality wins = wins vs opponents above a threshold.
// - Finally produce a ranking sorted by ranking_score (a composite of conservative rating + other signals).

import type { DedupedMatch } from "@/engine/dedupe";
import type { WeeklyContext } from "@/engine/weekly";

export type EloRow = {
  age_group: string;
  rank: number;
  team_code: string;
  team_name: string;

  // Ratings
  rating: number;               // raw Elo
  conservative_rating: number;  // rating - conservativeMultiplier * uncertainty
  uncertainty: number;          // our "how much should we trust this yet?" proxy

  // Record
  matches: number;
  wins: number;
  losses: number;
  ties: number;

  // Explainability (debug/trust)
 sos_median: number;      // median opponent rating at match time
sos_top3: number;        // avg of 3 strongest opponents faced at match time
sos_bottom3: number;     // avg of 3 weakest opponents faced at match time
sos_loss_median: number; // median rating of teams you lost to at match time

wae: number;
wae_per_match: number;
quality_wins: number;

bad_loss_score: number;
weak_schedule_score: number;

  // Final sort key (what you rank by)
  ranking_score: number;
  weighted_matches: number;
};

const BASE = 1500;

// ---------------------------------------------------------------------------
// Elo math: expected score function
// ---------------------------------------------------------------------------
// Classic Elo expectation. If rA >> rB, expected ~1; if rA << rB, expected ~0.
function expected(rA: number, rB: number) {
  return 1 / (1 + Math.pow(10, (rB - rA) / 400));
}

// ---------------------------------------------------------------------------
// Age grouping logic
// ---------------------------------------------------------------------------
// Team codes are like g15STVAC2LS where characters 2-3 are the age (15).
// You decided to merge ages 10 and 11 into one "10/11" bucket.
function ageBucketFromCode(code: string): string {
  const m = /^g(\d{2})/i.exec(code.trim());
  if (!m) return "Unknown";
  const age = Number(m[1]);
  if (age === 10 || age === 11) return "10/11";
  return String(age);
}

// ---------------------------------------------------------------------------
// Date helpers: event weekend key
// ---------------------------------------------------------------------------
// Weekly Results provides a date representing the tournament weekend.
// Your Results matches have match_date per match. We map match_date -> Saturday of that weekend
// so we can join Results matches to Weekly entries.
function saturdayOfMatch(matchDateISO: string): string {
  const d = new Date(`${matchDateISO}T00:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun ... 6=Sat

  // Sunday belongs to the same tournament weekend as the previous Saturday.
  const diff = day === 0 ? -1 : 6 - day;

  const sat = new Date(d.getTime() + diff * 24 * 60 * 60 * 1000);

  const yyyy = sat.getUTCFullYear();
  const mm = String(sat.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(sat.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// ---------------------------------------------------------------------------
// Division weighting
// ---------------------------------------------------------------------------
// Weekly Results encode division letters in concatenate: "-16O" (Open), "-16C" (Club), etc.
// These are multipliers on match impact.
function getDivisionWeight(letter: string): number {
  const L = (letter || "").toUpperCase();
  if (L === "O") return 1.10; // Open matches count a bit more
  if (L === "C") return 0.95; // Club matches count a bit less
  return 1.0;                // unknown/none => neutral
}

// ---------------------------------------------------------------------------
// Recency weighting
// ---------------------------------------------------------------------------
// Matches older than halfLifeDays count half as much.
// This helps because teams improve (or regress) over time.
function recencyWeight(
  matchDateISO: string,
  recencyDecayDays: number,
  anchorTime: number,
  recencyDecayTarget: number
): number {
  const msPerDay = 86400000;
  const d = new Date(`${matchDateISO}T00:00:00Z`).getTime();
  if (Number.isNaN(d)) return 1.0;

  const daysAgo = Math.max(0, Math.floor((anchorTime - d) / msPerDay));
  return Math.pow(recencyDecayTarget, daysAgo / recencyDecayDays);
}

// ---------------------------------------------------------------------------
// Opponent confidence weighting
// ---------------------------------------------------------------------------
// Downweight matches against opponents that have little data (few matches played so far).
// This reduces "farming" wins vs teams that are still basically 1500 placeholders.
function opponentConfidenceWeight(oppMatchesBefore: number): number {
  // sqrt curve: 1 match -> ~0.316; 10 matches -> 1.0
  // then clamp to [0.35, 1.0] so we never go too tiny.
  const w = Math.sqrt(Math.max(1, oppMatchesBefore) / 10);
  return Math.min(1.0, Math.max(0.35, w));
}

// ---------------------------------------------------------------------------
// Uncertainty (conservative rating)
// ---------------------------------------------------------------------------
// Our simple uncertainty proxy depends only on matches played:
// - few matches -> high uncertainty
// - many matches -> lower uncertainty
function uncertaintyFromMatches(matchesPlayed: number): number {
  return Math.max(50, 350 / Math.sqrt(Math.max(1, matchesPlayed)));
}

// Simple clamp helper
function clamp(x: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, x));
}

// Median helper used for:
// - strength of schedule (median opponent rating)
// - pre-event field strength (median rating of known entrants)
function median(nums: number[]): number {
  if (!nums.length) return BASE;
  const a = [...nums].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function average(nums: number[]): number {
  if (!nums.length) return BASE;
  return nums.reduce((sum, n) => sum + n, 0) / nums.length;
}

// ---------------------------------------------------------------------------
// Percentile helper
// ---------------------------------------------------------------------------
// Used to compute a dynamic quality win threshold (top 25% of the current pool).
// Early season when everyone is near 1500, the threshold is low (e.g. 1510).
// Mid/late season as ratings spread out, the threshold rises naturally.
// p=75 means "75th percentile" = top 25%.
function percentile(nums: number[], p: number): number {
  if (!nums.length) return BASE;
  const a = [...nums].sort((x, y) => x - y);
  const idx = (p / 100) * (a.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return a[lo] + (a[hi] - a[lo]) * (idx - lo);
}

// ---------------------------------------------------------------------------
// Per-team stats tracked during Elo
// ---------------------------------------------------------------------------
type TeamStats = {
  name: string;
  matches: number;
  wins: number;
  losses: number;
  ties: number;

  // Explainability metrics:
  // WAE (wins above expectation) and opponent rating list for SoS.
  wae: number;
  oppCodes: string[];
  oppCodesWon: string[];
  oppRatingsAtMatch: number[];
  oppRatingsWonAtMatch: number[];
  oppRatingsLostToAtMatch: number[];

  qualityWins: number;
  badLossScore: number;
  weakScheduleScore: number;

  weightedMatches: number; // true evidence/confidence
  eventWeightSum: number;  // wBase only, for schedule-quality style logic
};

// ---------------------------------------------------------------------------
// Options / tuning knobs
// ---------------------------------------------------------------------------
// Everything is adjustable. Defaults are chosen to be sensible starting points.
export type EloOpts = {
  // Recency / conservative
  recencyDecayDays?: number;           // default 60
  recencyDecayTarget?: number;         // default 0.75 => after recencyDecayDays, weight is 75%
  conservativeMultiplier?: number;     // default 1.0 (affects conservative_rating)

  // Field strength weight (tournament difficulty inference)
  knownMinMatches?: number;            // default 6 (team is "known" after this many matches)
  minKnownFraction?: number;           // default 6 (need at least this many known teams in an event)

  // Repeat opponent cap
  repeatOpponentCapAfter?: number;     // default 3 (after 3rd meeting...)
  repeatOpponentMultiplier?: number;   // default 0.5 (...matches count half)

  // Scoring tweaks (ranking_score composition)
  qualityWinPercentile?: number;       // default 75 (top 25% of pool)
  scoreWaePerMatchWeight?: number;     // default 25
  scoreSosMedianWeight?: number;       // default 0.25
  scoreSosTop3Weight?: number;         // default 0.5 (rewards facing elite opponents)
  scoreSosBottomWeight?: number;       // default 0.35
  scoreSosLossWeight?: number;         // default 0.35
  scoreQualityWinWeight?: number;      // default 10
  scoreBadLossWeight?: number;         // default 22
  scoreWeakScheduleWeight?: number;    // default 18
  scoreLossPenaltyScale?: number;      // default 500
  scoreSchedQualityThreshold?: number; // default 0.7
  scoreSchedQualityWeight?: number;    // default 300
};

// ---------------------------------------------------------------------------
// Core Elo runner for a single age pool
// ---------------------------------------------------------------------------
// Inputs:
// - matches: deduped match outcomes for one age group
// - k: Elo K-factor
// - ctx: WeeklyContext providing event division info and entrants
// - opts: tuning knobs (recency, conservative multiplier, etc.)
//
// Outputs:
// - rating: map team -> raw Elo rating
// - stats: map team -> TeamStats (record + WAE/SoS/quality wins)
// - conservative: map team -> conservative rating
// - uncertainty: map team -> uncertainty value
function runEloPool(matches: DedupedMatch[], k: number, ctx?: WeeklyContext, opts?: EloOpts, resultsEventEntrants?: Map<string, Set<string>>) {
  // Defaults
  const recencyDecayDays = opts?.recencyDecayDays ?? 60;
  const recencyDecayTarget = opts?.recencyDecayTarget ?? 0.75;
  const conservativeMultiplier = opts?.conservativeMultiplier ?? 1.0;

  const knownMinMatches = opts?.knownMinMatches ?? 6;
  const minKnownFraction = opts?.minKnownFraction ?? .3;

  const repeatCapAfter = opts?.repeatOpponentCapAfter ?? 3;
  const repeatMultiplier = opts?.repeatOpponentMultiplier ?? 0.5;

  const qualityWinPercentile = opts?.qualityWinPercentile ?? 75;

  // State tracked during the Elo simulation
  const rating = new Map<string, number>();
  const stats = new Map<string, TeamStats>();

  // Unordered pair counter to cap repeated opponents (pod inflation)
  const pairCount = new Map<string, number>();

  // Initialize team rating + stats if missing
  const init = (code: string, name: string) => {
    if (!rating.has(code)) rating.set(code, BASE);
    if (!stats.has(code)) {
      stats.set(code, {
        name,
        matches: 0,
        wins: 0,
        losses: 0,
        ties: 0,
        wae: 0,
        oppCodes: [],
        oppCodesWon: [],
        oppRatingsAtMatch: [],
        oppRatingsWonAtMatch: [],
        oppRatingsLostToAtMatch: [],
        qualityWins: 0,
        badLossScore: 0,
        weakScheduleScore: 0,
        weightedMatches: 0,
        eventWeightSum: 0,
      });
    }
  };

  // Deterministic order so results are stable run-to-run.
  // (Important when debugging and when people compare exports week-to-week.)
  const ordered = [...matches].sort((a, b) => {
    if (a.match_date !== b.match_date) return a.match_date.localeCompare(b.match_date);
    return a.event.localeCompare(b.event);
  });

  // Cache tournament weights per eventKey (computed once "pre-event" when first encountered).
  // This ensures all matches in that event-weekend-age use the same weight computed BEFORE those
  // matches are applied.
  const cachedEventWeight = new Map<string, number>();

  // Compute inferred tournament weight using pre-event "known" entrants:
  // - "known" = teams that already played >= knownMinMatches prior matches
  // - fieldStrength = median of known entrants' current ratings
  // - eventWeight = clamp(1 + (fieldStrength - 1500)/800, 0.90, 1.15)
  function getEventWeightPreEvent(entrants: Set<string>): number {
    const knownRatings: number[] = [];
    const allEntrantCount = entrants.size;

    for (const team of entrants.values()) {
      const s = stats.get(team);
      const played = s?.matches ?? 0;
      if (played >= knownMinMatches) {
        knownRatings.push(rating.get(team) ?? BASE);
      }
    }

    // If very few known entrants relative to field size, the event is likely
    // developmental / early season. Downweight proportionally to how unknown the field is.
    const knownFraction = knownRatings.length / Math.max(1, allEntrantCount);
    if (knownRatings.length < minKnownFraction * allEntrantCount) {
      return clamp(0.85 + 0.15 * knownFraction, 0.85, 1.0);
    }

    const fieldStrength = median(knownRatings);
    return clamp(1.0 + (fieldStrength - BASE) / 800, 0.90, 1.15);
  }

  const anchorTime = Math.max(
    ...matches.map(m => new Date(`${m.match_date}T00:00:00Z`).getTime()).filter(Number.isFinite)
  );

  // Main loop: apply each match as an Elo update
  for (const m of ordered) {
    // Deduper already removed forfeits/unknowns from matches_for_elo,
    // but we keep guards for safety.
    if (m.result === "UNKNOWN" || m.is_forfeit) continue;

    // We treat winner_code/loser_code as the two participants.
    const aCode = m.winner_code.toUpperCase();
    const bCode = m.loser_code.toUpperCase();
    const aName = m.winner_name;
    const bName = m.loser_name;
    if (!aCode || !bCode) continue;

    init(aCode, aName);
    init(bCode, bName);

    // Current ratings before this match
    const ra = rating.get(aCode)!;
    const rb = rating.get(bCode)!;

    // Team stats records before this match
    const aS = stats.get(aCode)!;
    const bS = stats.get(bCode)!;

    // For opponent confidence weighting, we need "matches played BEFORE this match"
    const aMatchesBefore = aS.matches;
    const bMatchesBefore = bS.matches;

    // Expected win probability for team A
    const ea = expected(ra, rb);
    const eb = 1 - ea;

    // Actual match result values:
    // - WIN: winner gets 1, loser gets 0
    // - TIE: both get 0.5
    const sa = m.result === "WIN" ? 1 : 0.5;
    const sb = m.result === "WIN" ? 0 : 0.5;

    // Determine age bucket for event key joining (both teams are same age pool by caller)
    const ageBucket = ageBucketFromCode(aCode);

    // Extra match weights that apply to ALL matches:
    const wRecency = recencyWeight(
      m.match_date,
      recencyDecayDays,
      anchorTime,
      recencyDecayTarget
    );

    // ------------------------------------------------------------
    // Base event weight (division OR tournament)
    // ------------------------------------------------------------
    let wBase = 1.0;

    if (ctx) {
      const weekend = saturdayOfMatch(m.match_date);
      const eventAbbrev = ctx.eventNameToAbbrev.get(m.event);

      if (eventAbbrev) {
        const ageForWeekly = ageBucket === "10/11" ? "10" : ageBucket.padStart(2, "0");
        const eventKey = `${weekend}|${eventAbbrev}|${ageForWeekly}`;
        const hasDivisions = ctx.eventHasDivisions.has(eventKey);

        if (hasDivisions) {
          const wKey = `${aCode}|${weekend}|${eventAbbrev}|${ageForWeekly}`;
          const lKey = `${bCode}|${weekend}|${eventAbbrev}|${ageForWeekly}`;
          const wLetter = ctx.teamEntryDiv.get(wKey) ?? "";
          const lLetter = ctx.teamEntryDiv.get(lKey) ?? "";
          wBase = (getDivisionWeight(wLetter) + getDivisionWeight(lLetter)) / 2;
        } else {
          const entrants = ctx.eventEntrants.get(eventKey);
          if (entrants) {
            if (!cachedEventWeight.has(eventKey)) {
              cachedEventWeight.set(eventKey, getEventWeightPreEvent(entrants));
            }
            wBase = cachedEventWeight.get(eventKey)!;
          }
        }
      }
    }

    if (wBase === 1.0 && resultsEventEntrants) {
      const directKey = `${m.event}|${ageBucket}`;
      const directEntrants = resultsEventEntrants.get(directKey);
      if (directEntrants) {
        if (!cachedEventWeight.has(directKey)) {
          cachedEventWeight.set(directKey, getEventWeightPreEvent(directEntrants));
        }
        wBase = cachedEventWeight.get(directKey)!;
      }
    }

    // ------------------------------------------------------------
    // Repeat-opponent cap weight
    // ------------------------------------------------------------
    const pairKey = [aCode, bCode].sort().join("|");
    const prevCount = pairCount.get(pairKey) ?? 0;
    const wRepeat = prevCount >= repeatCapAfter ? repeatMultiplier : 1.0;

    // ------------------------------------------------------------
    // Asymmetric opponent confidence weighting
    // ------------------------------------------------------------
    // Each team's update is downweighted by how uncertain the OPPONENT's rating is,
    // not a blend of both. A win vs an unknown team moves you less; a loss to a
    // well-established team moves you more.
    const wOppForA = opponentConfidenceWeight(bMatchesBefore);
    const wOppForB = opponentConfidenceWeight(aMatchesBefore);

    const wShared = k * wBase * wRecency * wRepeat;
    const deltaA = wShared * wOppForA * (sa - ea);
    const deltaB = wShared * wOppForB * (sa - ea);

    rating.set(aCode, ra + deltaA);
    rating.set(bCode, rb - deltaB);

    // Update repeat-opponent counter AFTER match
    pairCount.set(pairKey, prevCount + 1);

    // ------------------------------------------------------------
    // Explainability metrics
    // ------------------------------------------------------------
    // Strength of schedule: store opponent rating at match time (pre-update)
    aS.oppCodes.push(bCode);
    bS.oppCodes.push(aCode);

    aS.oppRatingsAtMatch.push(rb);
    bS.oppRatingsAtMatch.push(ra);

    if (m.result === "WIN") {
      aS.oppCodesWon.push(bCode);
      aS.oppRatingsWonAtMatch.push(rb);
      bS.oppRatingsLostToAtMatch.push(ra);
    }

    // Only track for sos_top3 if you actually beat them
    if (m.result === "WIN") {
      aS.oppCodesWon.push(bCode);
    }

    // Wins above expectation: accumulate (actual - expected)
    // - Upsets contribute more
    // - Expected wins contribute small positive
    // - Bad losses contribute large negative
    const wNormalized = wBase * wRecency * wRepeat;

    aS.wae += wNormalized * (sa - ea);
    bS.wae += wNormalized * (sb - eb);

    // ------------------------------------------------------------
    // Update basic W/L/T stats AFTER match
    // ------------------------------------------------------------
    aS.matches += 1;
    bS.matches += 1;
    const effectiveWeightForA = wBase * wRecency * wRepeat * wOppForA;
    const effectiveWeightForB = wBase * wRecency * wRepeat * wOppForB;

    aS.eventWeightSum += wBase;
    bS.eventWeightSum += wBase;

    aS.weightedMatches += effectiveWeightForA;
    bS.weightedMatches += effectiveWeightForB;

    if (m.result === "WIN") {
      aS.wins += 1;
      bS.losses += 1;
    } else {
      aS.ties += 1;
      bS.ties += 1;
    }
  }

  // ----------------------------------------------------------
  // Post-loop: compute retrospective SoS using FINAL ratings
  // ----------------------------------------------------------
  // Now that all matches have been processed and ratings have settled,
  // look up each opponent's final rating. This correctly distinguishes
  // between opponents that finished strong vs those that stayed near 1500
  // because they only played developmental events all season.
  const sosAtMatch = new Map<string, { median: number; top3: number; bottom3: number; lossMedian: number }>();

  for (const [code, s] of stats.entries()) {
    const opp = s.oppRatingsAtMatch.length ? [...s.oppRatingsAtMatch] : [BASE];
    const sortedAsc = [...opp].sort((a, b) => a - b);
    const sortedDesc = [...opp].sort((a, b) => b - a);

    const sosMedianVal = median(opp);
    const sosTop3Val = average(sortedDesc.slice(0, 3));
    const sosBottom3Val = average(sortedAsc.slice(0, 3));
    const sosLossMedianVal = s.oppRatingsLostToAtMatch.length
      ? median(s.oppRatingsLostToAtMatch)
      : BASE;

    sosAtMatch.set(code, {
      median: sosMedianVal,
      top3: sosTop3Val,
      bottom3: sosBottom3Val,
      lossMedian: sosLossMedianVal,
    });

    // How soft was the weakest part of the schedule?
    s.weakScheduleScore = Math.max(0, (BASE - sosBottom3Val) / 10);

    // Penalize losses to weak teams, based on match-time opponent strength
    s.badLossScore = s.oppRatingsLostToAtMatch.reduce((sum, oppRating) => {
      if (oppRating >= BASE) return sum;
      return sum + Math.pow((BASE - oppRating) / 25, 1.35);
    }, 0);
  }

  const wonOppRatingsPool = Array.from(stats.values()).flatMap(s => s.oppRatingsWonAtMatch);
  const qualityThreshold = percentile(
    wonOppRatingsPool.length ? wonOppRatingsPool : [BASE],
    qualityWinPercentile
  );

  for (const s of stats.values()) {
    s.qualityWins = s.oppRatingsWonAtMatch.filter(r => r >= qualityThreshold).length;
  }

  // Build conservative ratings after processing all matches.
  // Conservative rating is used as a more cautious estimate when match counts are low.
  const conservative = new Map<string, number>();
  const uncertainty = new Map<string, number>();

  for (const [code, s] of stats.entries()) {
    const u = uncertaintyFromMatches(s.matches); // raw matches for display
    const uWeighted = uncertaintyFromMatches(s.weightedMatches); // weighted for conservative rating
    uncertainty.set(code, u);
    conservative.set(code, (rating.get(code) ?? BASE) - conservativeMultiplier * uWeighted);
  }

  return { rating, stats, conservative, uncertainty, sosAtMatch };
}

// ---------------------------------------------------------------------------
// Public entry: run Elo per age group and return combined rows
// ---------------------------------------------------------------------------
// - Splits matches into pools by age bucket (10/11 merged).
// - Runs Elo independently per pool.
// - Produces EloRow outputs and sorts them by ranking_score (and tie-breakers).
export function runEloByAge(
  matches: DedupedMatch[],
  k: number,
  ctx?: WeeklyContext,
  opts?: EloOpts
): EloRow[] {
  // Group matches by age bucket
  const pools = new Map<string, DedupedMatch[]>();

  for (const m of matches) {
    const aAge = ageBucketFromCode(m.winner_code);
    const bAge = ageBucketFromCode(m.loser_code);

    // Skip if we can't determine an age bucket
    if (aAge === "Unknown" || bAge === "Unknown") continue;

    // Only same-age matches are included (you explicitly wanted no play-up/down)
    if (aAge !== bAge) continue;

    if (!pools.has(aAge)) pools.set(aAge, []);
    pools.get(aAge)!.push(m);
  }

  const resultsEventEntrants = buildResultsEventContext(matches);

  const out: EloRow[] = [];

  // Ranking score weights — read from opts, fall back to original hardcoded defaults
  const waePerMatchWeight     = opts?.scoreWaePerMatchWeight     ?? 25;
  const sosMedianWeight       = opts?.scoreSosMedianWeight       ?? 0.25;
  const sosTop3Weight         = opts?.scoreSosTop3Weight         ?? 0.5;
  const sosBottomWeight       = opts?.scoreSosBottomWeight       ?? 0.35;
  const sosLossWeight         = opts?.scoreSosLossWeight         ?? 0.35;
  const qualityWinWeight      = opts?.scoreQualityWinWeight      ?? 10;
  const badLossWeight         = opts?.scoreBadLossWeight         ?? 22;
  const weakScheduleWeight    = opts?.scoreWeakScheduleWeight    ?? 18;
  const lossPenaltyScale      = opts?.scoreLossPenaltyScale      ?? 500;
  const schedQualityThreshold = opts?.scoreSchedQualityThreshold ?? 0.7;
  const schedQualityWeight    = opts?.scoreSchedQualityWeight    ?? 300;

  for (const [age, poolMatches] of pools.entries()) {
    const { rating, stats, conservative, uncertainty, sosAtMatch } =
      runEloPool(poolMatches, k, ctx, opts, resultsEventEntrants);

    const rows: Omit<EloRow, "rank">[] = [];

    for (const [code, s] of stats.entries()) {
      const r = rating.get(code) ?? BASE;
      const c = conservative.get(code) ?? r;
      const u = uncertainty.get(code) ?? 0;

      const sos = sosAtMatch.get(code) ?? {
        median: BASE,
        top3: BASE,
        bottom3: BASE,
        lossMedian: BASE,
      };
      const waePerMatch = s.matches ? s.wae / s.matches : 0;

      // ranking_score components:
      // - conservative_rating: base Elo signal
      // - WAE/match: over/underperformance vs expectation (tiebreaker nudge)
      // - SoS median: overall schedule difficulty using final opponent ratings
      // - SoS top3: quality of best opponents faced (rewards competitive exposure)
      // - quality wins: wins against top-25% opponents at match time
      const winRate = s.matches ? s.wins / s.matches : 0.5;
      const wmConfidence = Math.min(1, s.weightedMatches / 15);

      const winRatePenalty =
        winRate < 0.5
          ? (winRate - 0.5) * lossPenaltyScale * (0.5 + 0.5 * wmConfidence)
          : 0;

      const schedQuality = s.eventWeightSum / Math.max(1, s.matches);
      const schedQualityPenalty = Math.min(0, schedQuality - schedQualityThreshold) * schedQualityWeight;

      const rankingScore =
        c +
        waePerMatchWeight * waePerMatch +
        sosMedianWeight * (sos.median - BASE) +
        sosTop3Weight * (sos.top3 - BASE) +
        sosBottomWeight * (sos.bottom3 - BASE) +
        sosLossWeight * (sos.lossMedian - BASE) +
        qualityWinWeight * s.qualityWins +
        winRatePenalty +
        schedQualityPenalty -
        badLossWeight * s.badLossScore -
        weakScheduleWeight * s.weakScheduleScore;

      rows.push({
        age_group: age,
        team_code: code,
        team_name: s.name,

        rating: Math.round(r),
        conservative_rating: Math.round(c),
        uncertainty: Math.round(u),

        matches: s.matches,
        wins: s.wins,
        losses: s.losses,
        ties: s.ties,

        sos_median: Math.round(sos.median),
        sos_top3: Math.round(sos.top3),
        sos_bottom3: Math.round(sos.bottom3),
        sos_loss_median: Math.round(sos.lossMedian),
        wae: Math.round(s.wae * 100) / 100,
        wae_per_match: Math.round(waePerMatch * 1000) / 1000,
        quality_wins: s.qualityWins,
        bad_loss_score: Math.round(s.badLossScore * 100) / 100,
        weak_schedule_score: Math.round(s.weakScheduleScore * 100) / 100,

        ranking_score: Math.round(rankingScore),
        weighted_matches: Math.round(s.weightedMatches * 10) / 10
      });
    }

    // Sort within age bucket by ranking_score (then tie-breakers)
    rows.sort(
      (a, b) =>
        b.ranking_score - a.ranking_score ||
        b.conservative_rating - a.conservative_rating ||
        b.rating - a.rating ||
        b.matches - a.matches
    );

    // Assign rank and append to combined output
    rows.forEach((r, idx) => out.push({ rank: idx + 1, ...r }));
  }

  // Sort combined output by age group then rank
  const ageSortKey = (g: string) => (g === "10/11" ? 10.5 : Number(g));
  out.sort((a, b) => ageSortKey(a.age_group) - ageSortKey(b.age_group) || a.rank - b.rank);

  return out;
}

// Build event entrant context directly from Results matches (no Weekly CSV needed).
// Used to infer field strength for events that don't appear in Weekly Results,
// such as developmental tournaments.
// key: `${eventName}|${ageBucket}` -> Set of team codes
// ---------------------------------------------------------------------------
export function buildResultsEventContext(matches: DedupedMatch[]): Map<string, Set<string>> {
  const eventEntrants = new Map<string, Set<string>>();

  for (const m of matches) {
    const aAge = ageBucketFromCode(m.winner_code);
    const bAge = ageBucketFromCode(m.loser_code);

    for (const [code, age] of [
      [m.winner_code.toUpperCase(), aAge],
      [m.loser_code.toUpperCase(), bAge],
    ] as const) {
      if (age === "Unknown") continue;
      const key = `${m.event}|${age}`;
      if (!eventEntrants.has(key)) eventEntrants.set(key, new Set());
      eventEntrants.get(key)!.add(code);
    }
  }

  return eventEntrants;
}