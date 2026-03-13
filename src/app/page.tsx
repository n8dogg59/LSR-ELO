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

export default function Home() {
  const [rawRows, setRawRows] = useState<RawResultRow[] | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [k, setK] = useState<number>(24);
  const [eloRows, setEloRows] = useState<EloRow[] | null>(null);
  const [selectedAge, setSelectedAge] = useState<string>("");
  const [weeklyRows, setWeeklyRows] = useState<WeeklyRow[] | null>(null);
  const [weeklyFileName, setWeeklyFileName] = useState<string>("");

  const result = useMemo(() => {
    if (!rawRows) return null;
    return dedupeResults(rawRows);
  }, [rawRows]);

  const ageGroups = useMemo(() => {
    if (!eloRows) return [];
    const set = new Set(eloRows.map((r) => r.age_group));
    const arr = Array.from(set);
    // Put 10/11 first, then numeric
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

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <h1 className="text-2xl font-semibold tracking-tight">LSR Results Tool</h1>

      <p className="mt-3 text-sm text-slate-600">
        Upload the <span className="font-medium text-slate-900">Results</span>{" "}
        CSV export. This generates deduped matches + a diagnostics report, and can
        run Elo rankings by age group (10/11 combined).
      </p>

      <div className="mt-6">
        <label className="inline-flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm hover:bg-slate-50">
          <span className="font-medium text-slate-900">Choose CSV</span>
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
      </div>

      <div className="mt-3">
        <label className="inline-flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm hover:bg-slate-50">
          <span className="font-medium text-slate-900">Choose Weekly Results CSV</span>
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
                  // Elo depends on this; clear old results
                  setEloRows(null);
                  setSelectedAge("");
                },
              });
            }}
          />
          <span className="text-slate-500">{weeklyFileName || "No file selected"}</span>
        </label>

        <p className="mt-2 text-xs text-slate-500">
          Weekly Results is used to detect divisions (O/C/etc). If divisions exist for an event-weekend-age, we apply ONLY division weight.
          Otherwise we apply ONLY tournament weight.
        </p>
      </div>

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
                <p className="mt-1 text-sm text-slate-600">
                  Trust-builder metrics for coverage and dedupe quality.
                </p>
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
              <Stat label="Match rows in upload (Outcome rows)" value={result.summary.total_match_rows_in_upload} />
              <Stat label="Unique deduped matches" value={result.summary.unique_deduped_matches} />
              <Stat
                label="Single-reported matches"
                value={`${result.summary.single_reported_matches} (${result.summary.single_reported_percent}%)`}
              />
              <Stat label="Ties" value={result.summary.ties} />
              <Stat label="Forfeits excluded" value={result.summary.forfeits_excluded} />
              <Stat label="Anomaly groups" value={result.summary.anomaly_groups} />
            </div>
          </section>

          {/* Elo */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">Elo (V1)</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Runs Elo by age bucket (10/11 combined). Only same-age matches are included.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <span className="text-slate-600">K</span>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={k}
                    onChange={(e) => setK(Number(e.target.value))}
                    className="w-20 rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900"
                  />
                </label>

                <button
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
                  onClick={() => {
                    if (!weeklyRows) {
                      alert("Please upload the Weekly Results CSV first.");
                      return;
                    }

                    const weeklyEntries = parseWeeklyRows(weeklyRows);
                    const ctx = buildWeeklyContext(result.matches, weeklyEntries);

                    setSelectedAge("");
                    setEloRows(runEloByAge(result.matches, k, ctx, {
                      halfLifeDays: 60,
                      conservativeMultiplier: 2.0,
                      knownMinMatches: 6,
                      minKnownEntrants: 6,
                      repeatOpponentCapAfter: 3,
                      repeatOpponentMultiplier: 0.5,
                      scoreWaePerMatchWeight: 25,
                      scoreQualityWinWeight: 3,
                    }));
                  }}
                >
                  Run Elo
                </button>

                <button
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 disabled:opacity-50"
                  disabled={!eloRows?.length}
                  onClick={() => downloadCsv("elo_rankings.csv", eloRows)}
                >
                  Download elo_rankings.csv
                </button>
              </div>
            </div>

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
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200">
                  <table className="min-w-full divide-y divide-slate-200 text-sm">
                    <thead className="bg-slate-50">
                      <tr>
                        {["Rank", "Team", "Cons", "Raw", "Unc", "SoS", "SoS3", "WAE", "QW", "W-L-T", "Matches", "Score", "WM", "Code"].map((h) => (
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

                          {/* Main displayed rating */}
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.conservative_rating}</td>

                          {/* Transparency */}
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.rating}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.uncertainty}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.sos_median}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.sos_top3}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.wae}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-900">{r.quality_wins}</td>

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

          {/* Preview */}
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