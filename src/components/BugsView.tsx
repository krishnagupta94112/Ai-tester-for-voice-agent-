import React from 'react';
import { Download } from 'lucide-react';
import { downloadAuthenticatedFile } from '../api';
import { CATEGORY_LABELS, type RecurringBug } from '../types';

interface BugsViewProps {
  bugs: RecurringBug[];
}

export function BugsView({ bugs }: BugsViewProps) {
  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Top Recurring Bugs</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Bugs aggregated across all saved runs and sorted by distinct scenarios impacted so you
            fix the highest-impact issues first.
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
            Download Transcripts
          </button>
          <button
            type="button"
            onClick={() =>
              downloadAuthenticatedFile('/api/export/findings', 'dociscan-all-findings.md')
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Download Findings
          </button>
        </div>
      </div>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {bugs.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500">
            No recurring bugs recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                  <th className="px-6 py-3">Bug Summary</th>
                  <th className="px-4 py-3">Severity</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3 text-right">Scenarios Hit</th>
                  <th className="px-4 py-3 text-right">Occurrences</th>
                  <th className="px-6 py-3">Sample Quote</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {bugs.map((b) => (
                  <tr key={b.bugKey} className="hover:bg-slate-50 align-top">
                    <td className="px-6 py-3.5 text-xs">
                      <div className="font-medium text-slate-900">{b.summary}</div>
                      <div className="font-mono text-[11px] text-slate-400 mt-0.5">{b.bugKey}</div>
                    </td>
                    <td className="px-4 py-3.5 text-xs whitespace-nowrap">
                      <span
                        className={
                          b.severity === 'booking-wrong' || b.severity === 'hallucination'
                            ? 'text-red-700 font-medium'
                            : 'text-amber-800 font-medium'
                        }
                      >
                        {b.severity}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-xs text-slate-600 whitespace-nowrap">
                      {CATEGORY_LABELS[b.category]}
                    </td>
                    <td className="px-4 py-3.5 text-xs font-mono tabular-nums text-right text-slate-900 whitespace-nowrap">
                      {b.scenarioCount}{' '}
                      <span className="text-slate-400">({b.scenarios.slice(0, 4).join(', ')})</span>
                    </td>
                    <td className="px-4 py-3.5 text-xs font-mono tabular-nums text-right text-slate-900 whitespace-nowrap">
                      {b.occurrenceCount}
                    </td>
                    <td className="px-6 py-3.5 text-xs text-slate-600 max-w-sm">
                      <div className="font-mono text-[11px] break-words">
                        T{b.sampleTurn}: “{b.sampleQuote || '(none)'}”
                      </div>
                      <div className="text-slate-500 mt-0.5">Expected: {b.sampleExpected}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
