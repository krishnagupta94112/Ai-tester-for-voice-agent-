import React from 'react';
import { Download } from 'lucide-react';
import { downloadAuthenticatedFile } from '../api';
import { formatDuration, type RunSummary, type ScenarioRunResult } from '../types';

interface HistoryViewProps {
  runs: RunSummary[];
  selectedRunId: string | null;
  selectedRunResults: ScenarioRunResult[];
  loadingDetails: boolean;
  onSelectRun: (runId: string) => void;
  onOpenTranscript: (resultId: number) => void;
}

export function HistoryView({
  runs,
  selectedRunId,
  selectedRunResults,
  loadingDetails,
  onSelectRun,
  onOpenTranscript,
}: HistoryViewProps) {
  const selectedRun = runs.find((r) => r.runId === selectedRunId) || null;

  return (
    <div className="space-y-6">
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Run History</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              All runs persist in SQLite on the test server and survive restarts.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() =>
                downloadAuthenticatedFile('/api/export/transcripts', 'dociscan-all-transcripts.md')
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Download Transcripts (All runs)
            </button>
            <button
              type="button"
              onClick={() =>
                downloadAuthenticatedFile('/api/export/findings', 'dociscan-all-findings.md')
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Download Findings (All runs)
            </button>
          </div>
        </div>

        {runs.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500">
            No completed runs recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                  <th className="px-6 py-3">Run ID</th>
                  <th className="px-4 py-3">Started</th>
                  <th className="px-4 py-3">Target</th>
                  <th className="px-4 py-3">Mode</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Pass / Fail / Err / Stop</th>
                  <th className="px-4 py-3 text-right">Model Calls</th>
                  <th className="px-4 py-3 text-right">Duration</th>
                  <th className="px-6 py-3 text-right">Reports</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {runs.map((r) => (
                  <tr
                    key={r.runId}
                    onClick={() => onSelectRun(r.runId)}
                    className={`cursor-pointer transition-colors ${
                      selectedRunId === r.runId ? 'bg-blue-50/50' : 'hover:bg-slate-50'
                    }`}
                  >
                    <td className="px-6 py-3 font-mono text-xs font-medium text-slate-900 whitespace-nowrap">
                      {r.runId}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap font-mono tabular-nums">
                      {new Date(r.startedAt).toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap">
                      {r.targetKey === 'exotel'
                        ? 'Exotel simulation'
                        : r.targetKey === 'sip'
                          ? `SIP call (${r.sipIceMode ?? 'ice'})`
                          : `/ws/${r.targetKey}`}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap">{r.mode}</td>
                    <td className="px-4 py-3 text-xs whitespace-nowrap">{r.status}</td>
                    <td className="px-4 py-3 text-xs font-mono tabular-nums text-right whitespace-nowrap">
                      <span className="text-emerald-700">{r.passed}</span>
                      <span className="text-slate-300 mx-1">/</span>
                      <span className="text-red-700">{r.failed}</span>
                      <span className="text-slate-300 mx-1">/</span>
                      <span className="text-amber-700">{r.errored}</span>
                      <span className="text-slate-300 mx-1">/</span>
                      <span className="text-slate-600">{r.stoppedCount ?? 0}</span>
                    </td>
                    <td className="px-4 py-3 text-xs font-mono tabular-nums text-right text-slate-700 whitespace-nowrap">
                      {r.modelCallsCount ?? 0}
                    </td>
                    <td className="px-4 py-3 text-xs font-mono tabular-nums text-right text-slate-600 whitespace-nowrap">
                      {formatDuration(r.durationMs)}
                    </td>
                    <td
                      className="px-6 py-3 text-right whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {r.reportDir ? (
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              downloadAuthenticatedFile(
                                `/api/runs/${encodeURIComponent(r.runId)}/report?format=md`,
                                `${r.runId}-report.md`
                              )
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50"
                          >
                            <Download className="w-3 h-3" />
                            MD
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              downloadAuthenticatedFile(
                                `/api/runs/${encodeURIComponent(r.runId)}/report?format=json`,
                                `${r.runId}-report.json`
                              )
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50"
                          >
                            <Download className="w-3 h-3" />
                            JSON
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">pending</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedRun && (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Scenarios in <span className="font-mono">{selectedRun.runId}</span>
              </h3>
              {selectedRun.limitations.length > 0 && (
                <p className="text-xs text-slate-500 mt-1">{selectedRun.limitations[0]}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  downloadAuthenticatedFile(
                    `/api/export/transcripts?runId=${encodeURIComponent(selectedRun.runId)}`,
                    `${selectedRun.runId}-transcripts.md`
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Download Transcripts
              </button>
              <button
                type="button"
                onClick={() =>
                  downloadAuthenticatedFile(
                    `/api/export/findings?runId=${encodeURIComponent(selectedRun.runId)}`,
                    `${selectedRun.runId}-findings.md`
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Download Findings
              </button>
            </div>
          </div>

          {loadingDetails ? (
            <div className="px-6 py-8 text-xs text-slate-500">Loading scenario results…</div>
          ) : selectedRunResults.length === 0 ? (
            <div className="px-6 py-8 text-xs text-slate-500">No scenario results recorded yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                    <th className="px-6 py-3">Code</th>
                    <th className="px-4 py-3">Title</th>
                    <th className="px-4 py-3">Target</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Bugs</th>
                    <th className="px-4 py-3 text-center">Audio</th>
                    <th className="px-6 py-3 text-right">Transcript</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {selectedRunResults.map((res) => (
                    <tr key={res.id} className="hover:bg-slate-50">
                      <td className="px-6 py-3 font-mono text-xs font-medium text-slate-900 whitespace-nowrap">
                        {res.scenarioCode}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-800">
                        <div>{res.scenarioTitle}</div>
                        {res.scriptId && (
                          <div className="font-mono text-[11px] text-slate-400 mt-0.5">
                            {res.scriptId}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs font-mono text-slate-500 whitespace-nowrap">
                        {res.targetKey === 'exotel'
                          ? 'Exotel simulation'
                          : res.targetKey === 'sip'
                            ? `SIP call (${res.sipTelemetry?.iceMode ?? 'ice'})`
                            : res.transportMode}
                      </td>
                      <td className="px-4 py-3 text-xs font-medium whitespace-nowrap">
                        <div
                          className={
                            res.status === 'PASS'
                              ? 'text-emerald-700'
                              : res.status === 'FAIL'
                                ? 'text-red-700'
                                : res.status === 'STOPPED' || res.patientSessionLost
                                  ? 'text-amber-800'
                                  : 'text-amber-700'
                          }
                        >
                          {res.stoppedByOwner
                            ? 'STOPPED (owner)'
                            : res.patientSessionLost
                              ? 'session-lost'
                              : res.status}
                        </div>
                        {(res.patientDeviation || res.speechMisheard) && (
                          <div className="text-[10px] font-normal text-slate-500 mt-0.5">
                            {[
                              res.patientDeviation ? 'patient-deviation' : '',
                              res.speechMisheard ? 'speech-misheard' : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs font-mono tabular-nums text-right text-slate-700">
                        {res.bugs.length}
                      </td>
                      <td className="px-4 py-3 text-xs text-center whitespace-nowrap">
                        {res.audioRelativePath ? (
                          <button
                            type="button"
                            onClick={() => onOpenTranscript(res.id)}
                            className="text-xs font-medium text-slate-700 hover:underline"
                          >
                            Play
                          </button>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>
                      <td className="px-6 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onOpenTranscript(res.id)}
                          className="text-xs font-medium text-blue-700 hover:underline"
                        >
                          Open transcript
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
