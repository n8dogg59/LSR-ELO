"use client";

import Papa from "papaparse";
import { useMemo, useState } from "react";
import { dedupeResults, RawResultRow } from "@/engine/dedupe";
import { runEloByAge, EloRow } from "@/engine/elo";
import type { WeeklyRow } from "@/engine/weekly";
import { parseWeeklyRows, buildWeeklyContext } from "@/engine/weekly";

function downloadCsv(filename: string, rows: any[]) {
  const csv = Papa.unparse(rows);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
      <div className="text-xs font-medium text-slate-600">{label}</div>
      <div className="mt-1 text-lg font-semibold text-slate-900">{value}</div>
    </div>
  );
}

type NumFieldProps = {
  label: string;
  hint: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
};

function NumField({ label, hint, value, onChange, min, max, step = 1 }: NumFieldProps) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs font-semibold text-slate-700">{label}</label>
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-slate-500 focus:outline-none"
      />
      <p className="text-xs text-slate-400">{hint}</p>
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="col-span-full mt-2 border-b border-slate-200 pb-1">
      <span className="text-xs font-bold uppercase tracking-widest text-slate-500">{children}</span>
    </div>
  );
}

const DEFAULTS = {
  k: 24,
  recencyDecayDays: 60,
  recencyDecayTarget: 0.75,
  conservativeMultiplier: 1.25,
  knownMinMatches: 6,
  minKnownFraction: .3,
  repeatOpponentCapAfter: 3,
  repeatOpponentMultiplier: 0.5,
  scoreWaePerMatchWeight: 20,
  scoreSosMedianWeight: 0.25,
  scoreSosTop3Weight: 0.5,
  scoreSosBottomWeight: 0.35,
  scoreSosLossWeight: 0.35,
  scoreQualityWinWeight: 2,
  scoreBadLossWeight: 22,
  scoreWeakScheduleWeight: 18,
  scoreLossPenaltyScale: 500,
  scoreSchedQualityThreshold: 0.7,
  scoreSchedQualityWeight: 300,
};

type Settings = typeof DEFAULTS;

export default function Home() {
  const [rawRows, setRawRows] = useState<RawResultRow[] | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [eloRows, setEloRows] = useState<EloRow[] | null>(null);
  const [selectedAge, setSelectedAge] = useState<string>("");
  const [weeklyRows, setWeeklyRows] = useState<WeeklyRow[] | null>(null);
  const [weeklyFileName, setWeeklyFileName] = useState<string>("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<Settings>(DEFAULTS);

  function set<K extends keyof Settings>(key: K, val: Settings[K]) {
    setSettings((s) => ({ ...s, [key]: val }));
  }

  function resetDefaults() {
    setSettings(DEFAULTS);
  }

  const result = useMemo(() => {
    if (!rawRows) return null;
    return dedupeResults(rawRows);
  }, [rawRows]);

  const ageGroups = useMemo(() => {
    if (!eloRows) return [];
    const s = new Set(eloRows.map((r) => r.age_group));
    const arr = Array.from(s);
    const key = (g: string) => (g === "10/11" ? 10.5 : Number(g));
    arr.sort((a, b) => key(a) - key(b));
    return arr;
  }, [eloRows]);

  const previewRows = useMemo(() => {
    if (!eloRows) return [];
    const group = selectedAge || ageGroups[0];
    if (!group) return [];
    return eloRows.filter((r) => r.age_group === group).slice(0, 25);
  }, [eloRows, selectedAge, ageGroups]);

  function runElo() {
    if (!weeklyRows) {
      alert("Please upload the Weekly Results CSV first.");
      return;
    }
    if (!result) return;

    const weeklyEntries = parseWeeklyRows(weeklyRows);
    const ctx = buildWeeklyContext(result.matches, weeklyEntries);

    setSelectedAge("");
    setEloRows(
      runEloByAge(result.matches, settings.k, ctx, {
        recencyDecayDays: settings.recencyDecayDays,
        recencyDecayTarget: settings.recencyDecayTarget,
        conservativeMultiplier: settings.conservativeMultiplier,
        knownMinMatches: settings.knownMinMatches,
        minKnownFraction: settings.minKnownFraction,
        repeatOpponentCapAfter: settings.repeatOpponentCapAfter,
        repeatOpponentMultiplier: settings.repeatOpponentMultiplier,
        scoreWaePerMatchWeight: settings.scoreWaePerMatchWeight,
        scoreSosMedianWeight: settings.scoreSosMedianWeight,
        scoreSosTop3Weight: settings.scoreSosTop3Weight,
        scoreQualityWinWeight: settings.scoreQualityWinWeight,
        scoreSosBottomWeight: settings.scoreSosBottomWeight,
        scoreSosLossWeight: settings.scoreSosLossWeight,
        scoreBadLossWeight: settings.scoreBadLossWeight,
        scoreWeakScheduleWeight: settings.scoreWeakScheduleWeight,
        scoreLossPenaltyScale: settings.scoreLossPenaltyScale,
        scoreSchedQualityThreshold: settings.scoreSchedQualityThreshold,
        scoreSchedQualityWeight: settings.scoreSchedQualityWeight,
      })
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <h1 className="text-2xl font-semibold tracking-tight">LSR Results Tool</h1>
      <p className="mt-3 text-sm text-slate-600">
        Upload the <span className="font-medium text-slate-900">Results</span> CSV export. Generates
        deduped matches + diagnostics, and runs Elo rankings by age group (10/11 combined).
      </p>

      {/* File uploads */}
      <div className="mt-6 flex flex-wrap gap-3">
        <label className="inline-flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm hover:bg-slate-50">
          <span className="font-medium text-slate-900">Results CSV</span>
          <input
            type="file"
            accept=".csv"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              setFileName(file.name);
              Papa.parse(file, {
                header: true,
                skipEmptyLines: true,
                complete: (res) => {
                  setEloRows(null);
                  setSelectedAge("");
                  setRawRows(res.data as RawResultRow[]);
                },
              });
            }}
          />
          <span className="text-slate-500">{fileName || "No file selected"}</span>
        </label>

        <label className="inline-flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm hover:bg-slate-50">
          <span className="font-medium text-slate-900">Weekly Results CSV</span>
          <input
            type="file"
            accept=".csv"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              setWeeklyFileName(file.name);
              Papa.parse(file, {
                header: true,
                skipEmptyLines: true,
                complete: (res) => {
                  setWeeklyRows(res.data as WeeklyRow[]);
                  setEloRows(null);
                  setSelectedAge("");
                },
              });
            }}
          />
          <span className="text-slate-500">{weeklyFileName || "No file selected"}</span>
        </label>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Weekly Results detects divisions (O/C/etc). Division weight is used when found; otherwise
        tournament field strength is inferred.
      </p>

      {!result ? (
        <div className="mt-6 rounded-lg border border-dashed border-slate-200 bg-slate-50 p-6 text-sm text-slate-600">
          No file loaded yet.
        </div>
      ) : (
        <div className="mt-8 space-y-8">
          {/* Summary */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">Summary</h2>
                <p className="mt-1 text-sm text-slate-600">Trust-builder metrics for coverage and dedupe quality.</p>
              </div>
              <div className="flex flex-wrap gap-3">
                <button
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
                  onClick={() => downloadCsv("deduped_matches.csv", result.matches)}
                >
                  Download deduped_matches.csv
                </button>
                <button
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50"
                  onClick={() => downloadCsv("dedupe_report.csv", result.report)}
                >
                  Download dedupe_report.csv
                </button>
              </div>
            </div>
            <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Stat label="Match rows in upload" value={result.summary.total_match_rows_in_upload} />
              <Stat label="Unique deduped matches" value={result.summary.unique_deduped_matches} />
              <Stat label="Single-reported matches" value={`${result.summary.single_reported_matches} (${result.summary.single_reported_percent}%)`} />
              <Stat label="Ties" value={result.summary.ties} />
              <Stat label="Forfeits excluded" value={result.summary.forfeits_excluded} />
              <Stat label="Anomaly groups" value={result.summary.anomaly_groups} />
            </div>
          </section>

          {/* Elo */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">Elo Rankings</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Runs Elo by age bucket (10/11 combined). Only same-age matches included.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  onClick={() => setSettingsOpen((o) => !o)}
                >
                  {settingsOpen ? "▲ Hide Settings" : "▼ Settings"}
                </button>
                <button
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
                  onClick={runElo}
                >
                  Run Elo
                </button>
                <button
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-50"
                  disabled={!eloRows?.length}
                  onClick={() => downloadCsv("elo_rankings.csv", eloRows)}
                >
                  Download CSV
                </button>
              </div>
            </div>

            {/* Settings Panel */}
            {settingsOpen && (
              <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-5">
                <div className="mb-4 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-800">Tuning Parameters</h3>
                  <button
                    onClick={resetDefaults}
                    className="rounded-md border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
                  >
                    Reset to Defaults
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">

                  <SectionLabel>Core Elo</SectionLabel>

                  <NumField
                    label="K-Factor"
                    hint="How much each match moves ratings"
                    value={settings.k}
                    onChange={(v) => set("k", v)}
                    min={1} max={100}
                  />
                  <NumField
                    label="Conservative Multiplier"
                    hint="Rating − mult × uncertainty. Higher = more cautious"
                    value={settings.conservativeMultiplier}
                    onChange={(v) => set("conservativeMultiplier", v)}
                    min={0} max={5} step={0.05}
                  />

                  <SectionLabel>Recency</SectionLabel>

                  <NumField
                    label="Decay Days"
                    hint="After this many days, match counts as decayTarget weight"
                    value={settings.recencyDecayDays}
                    onChange={(v) => set("recencyDecayDays", v)}
                    min={1} max={365}
                  />
                  <NumField
                    label="Decay Target"
                    hint="Weight at the decay horizon (0.5 = half-life, 0.75 = quarter-life)"
                    value={settings.recencyDecayTarget}
                    onChange={(v) => set("recencyDecayTarget", v)}
                    min={0.01} max={0.99} step={0.05}
                  />

                  <SectionLabel>Event / Field Strength</SectionLabel>

                  <NumField
                    label="Known Min Matches"
                    hint="Matches needed before a team counts as 'known' for field strength"
                    value={settings.knownMinMatches}
                    onChange={(v) => set("knownMinMatches", v)}
                    min={1} max={20}
                  />
                  <NumField
                    label="Min Known Fraction"
                    hint="Fraction of entrants that must be 'known' before inferring field strength (e.g. 0.3 = 30%)"
                    value={settings.minKnownFraction}
                    onChange={(v) => set("minKnownFraction", v)}
                    min={0} max={1} step={0.05}
                  />

                  <SectionLabel>Repeat Opponent Cap</SectionLabel>

                  <NumField
                    label="Cap After (matches)"
                    hint="After N meetings, apply the repeat multiplier"
                    value={settings.repeatOpponentCapAfter}
                    onChange={(v) => set("repeatOpponentCapAfter", v)}
                    min={1} max={20}
                  />
                  <NumField
                    label="Repeat Multiplier"
                    hint="Weight of matches beyond the cap (0.5 = half credit)"
                    value={settings.repeatOpponentMultiplier}
                    onChange={(v) => set("repeatOpponentMultiplier", v)}
                    min={0} max={1} step={0.05}
                  />

                  <SectionLabel>Ranking Score — SoS Weights</SectionLabel>

                  <NumField
                    label="SoS Median Weight"
                    hint="Multiplier on (median opp rating − 1500)"
                    value={settings.scoreSosMedianWeight}
                    onChange={(v) => set("scoreSosMedianWeight", v)}
                    min={0} max={5} step={0.05}
                  />
                  <NumField
                    label="SoS Top3 Weight"
                    hint="Multiplier on avg of 3 strongest opponents"
                    value={settings.scoreSosTop3Weight}
                    onChange={(v) => set("scoreSosTop3Weight", v)}
                    min={0} max={5} step={0.05}
                  />
                  <NumField
                    label="SoS Bottom3 Weight"
                    hint="Multiplier on avg of 3 weakest opponents (penalizes soft scheduling)"
                    value={settings.scoreSosBottomWeight}
                    onChange={(v) => set("scoreSosBottomWeight", v)}
                    min={0} max={5} step={0.05}
                  />
                  <NumField
                    label="SoS Loss Weight"
                    hint="Multiplier on median rating of teams you lost to"
                    value={settings.scoreSosLossWeight}
                    onChange={(v) => set("scoreSosLossWeight", v)}
                    min={0} max={5} step={0.05}
                  />

                  <SectionLabel>Ranking Score — Win/Loss Penalties</SectionLabel>

                  <NumField
                    label="Loss Penalty Scale"
                    hint="Scaling factor for losing record penalty"
                    value={settings.scoreLossPenaltyScale}
                    onChange={(v) => set("scoreLossPenaltyScale", v)}
                    min={0} max={2000} step={25}
                  />
                  <NumField
                    label="Bad Loss Weight"
                    hint="Multiplier on badLossScore (losses to weak teams)"
                    value={settings.scoreBadLossWeight}
                    onChange={(v) => set("scoreBadLossWeight", v)}
                    min={0} max={100} step={1}
                  />
                  <NumField
                    label="Weak Schedule Weight"
                    hint="Multiplier on weakScheduleScore (soft bottom of schedule)"
                    value={settings.scoreWeakScheduleWeight}
                    onChange={(v) => set("scoreWeakScheduleWeight", v)}
                    min={0} max={100} step={1}
                  />

                  <SectionLabel>Ranking Score — Schedule Quality</SectionLabel>

                  <NumField
                    label="SchedQ Threshold"
                    hint="eventWeightSum/matches below this triggers penalty"
                    value={settings.scoreSchedQualityThreshold}
                    onChange={(v) => set("scoreSchedQualityThreshold", v)}
                    min={0} max={1} step={0.05}
                  />
                  <NumField
                    label="SchedQ Penalty Weight"
                    hint="Multiplier on (schedQ − threshold) when below threshold"
                    value={settings.scoreSchedQualityWeight}
                    onChange={(v) => set("scoreSchedQualityWeight", v)}
                    min={0} max={1000} step={25}
                  />

                  <SectionLabel>Ranking Score — Quality Wins / WAE</SectionLabel>

                  <NumField
                    label="WAE/Match Weight"
                    hint="Multiplier on wins-above-expectation per match"
                    value={settings.scoreWaePerMatchWeight}
                    onChange={(v) => set("scoreWaePerMatchWeight", v)}
                    min={0} max={200} step={5}
                  />
                  <NumField
                    label="Quality Win Weight"
                    hint="Points per win vs top-25% opponent"
                    value={settings.scoreQualityWinWeight}
                    onChange={(v) => set("scoreQualityWinWeight", v)}
                    min={0} max={50} step={1}
                  />

                </div>

                {/* Current values summary */}
                <div className="mt-5 rounded-lg border border-slate-200 bg-white p-3">
                  <p className="mb-1 text-xs font-bold uppercase tracking-wide text-slate-500">Current Values (copy-paste ready)</p>
                  <pre className="overflow-x-auto text-xs text-slate-600 whitespace-pre-wrap">{JSON.stringify(settings, null, 2)}</pre>
                </div>
              </div>
            )}

            {!eloRows ? (
              <div className="mt-4 rounded-lg border border-dashed border-slate-200 bg-slate-50 p-4 text-sm text-slate-600">
                Click <span className="font-medium text-slate-900">Run Elo</span> to generate rankings.
              </div>
            ) : (
              <div className="mt-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Top 25 preview{" "}
                    {((selectedAge || ageGroups[0]) && `(${selectedAge || ageGroups[0]})`) || ""}
                  </h3>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-slate-600">Age group</span>
                    <select
                      className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                      value={selectedAge || ageGroups[0] || ""}
                      onChange={(e) => setSelectedAge(e.target.value)}
                    >
                      {ageGroups.map((g) => (
                        <option key={g} value={g}>{g}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200">
                  <table className="min-w-full divide-y divide-slate-200 text-sm">
                    <thead className="bg-slate-50">
                      <tr>
                        {[
                          "Rank", "Team", "Cons", "Raw", "Unc",
                          "SoS", "SoS3", "SoS Bot3", "SoS Loss",
                          "WAE", "QW", "BadLoss", "WeakSched",
                          "W-L-T", "Matches", "Score", "WM", "Code",
                        ].map((h) => (
                          <th
                            key={h}
                            className="whitespace-nowrap px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-600"
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {previewRows.map((r) => (
                        <tr key={r.team_code} className="hover:bg-slate-50">
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.rank}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.team_name}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.conservative_rating}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.rating}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.uncertainty}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.sos_median}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.sos_top3}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.sos_bottom3}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.sos_loss_median}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.wae}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.quality_wins}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.bad_loss_score}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.weak_schedule_score}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">
                            {r.wins}-{r.losses}-{r.ties}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.matches}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.ranking_score}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.weighted_matches}</td>
                          <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-slate-600">
                            {r.team_code}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {/* Match preview */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
            <h2 className="text-lg font-semibold text-slate-900">
              Preview (first 20 deduped matches)
            </h2>
            <div className="mt-4 overflow-x-auto rounded-lg border border-slate-200">
              <table className="min-w-full divide-y divide-slate-200 text-sm">
                <thead className="bg-slate-50">
                  <tr>
                    {["match_date", "event", "winner_name", "loser_name", "result", "source_rows", "notes"].map((h) => (
                      <th
                        key={h}
                        className="whitespace-nowrap px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-600"
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {result.matches.slice(0, 20).map((m) => (
                    <tr key={m.match_id} className="hover:bg-slate-50">
                      <td className="whitespace-nowrap px-4 py-3 text-slate-900">{m.match_date}</td>
                      <td className="min-w-[22rem] px-4 py-3 text-slate-900">{m.event}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-900">{m.winner_name}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-900">{m.loser_name}</td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <span className="rounded-full bg-slate-100 px-2 py-1 text-xs font-medium text-slate-800">
                          {m.result}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-900">{m.source_rows}</td>
                      <td className="min-w-[16rem] px-4 py-3 text-slate-600">{m.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}