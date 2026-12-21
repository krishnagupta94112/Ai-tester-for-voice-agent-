import React from 'react';
import { FileText } from 'lucide-react';
import { CATEGORY_LABELS, type BugSeverity, type FailureItem, type TestCategory } from '../types';

interface FailuresViewProps {
  failures: FailureItem[];
  categoryFilter: string;
  severityFilter: string;
  onCategoryChange: (value: string) => void;
  onSeverityChange: (value: string) => void;
  onOpenTranscript: (resultId: number) => void;
}

const SEVERITY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'all', label: 'All bug types' },
  { value: 'booking-wrong', label: 'booking-wrong' },
  { value: 'hallucination', label: 'hallucination' },
  { value: 'rule-break', label: 'rule-break' },
  { value: 'dead-air', label: 'dead-air' },
  { value: 'cosmetic', label: 'cosmetic' },
];

const SEVERITY_TEXT_COLOR: Record<BugSeverity, string> = {
  'booking-wrong': 'text-red-700 font-medium',
  hallucination: 'text-red-700 font-medium',
  'rule-break': 'text-amber-800 font-medium',
  'dead-air': 'text-amber-800 font-medium',
  cosmetic: 'text-slate-600 font-medium',
};

export function FailuresView({
  failures,
  categoryFilter,
  severityFilter,
  onCategoryChange,
  onSeverityChange,
  onOpenTranscript,
}: FailuresViewProps) {
  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Failure Log</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Every rule violation, model judge flag, and unreachable transport event with exact turn
            quotes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="sr-only" htmlFor="filter-category">
            Filter by category
          </label>
          <select
            id="filter-category"
            value={categoryFilter}
            onChange={(e) => onCategoryChange(e.target.value)}
            className="px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg text-slate-800"
          >
            <option value="all">All categories</option>
            {(Object.keys(CATEGORY_LABELS) as TestCategory[]).map((cat) => (
              <option key={cat} value={cat}>
                {CATEGORY_LABELS[cat]}
              </option>
            ))}
          </select>

          <label className="sr-only" htmlFor="filter-severity">
            Filter by bug type
          </label>
          <select
            id="filter-severity"
            value={severityFilter}
            onChange={(e) => onSeverityChange(e.target.value)}
            className="px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg text-slate-800"
          >
            {SEVERITY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {failures.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-slate-500">
            No failures match the active filters.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                  <th className="px-5 py-3">Scenario</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Turn & Quote</th>
                  <th className="px-4 py-3">Expected</th>
                  <th className="px-5 py-3 text-right">Transcript</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {failures.map((f) => (
                  <tr key={f.id} className="hover:bg-slate-50 align-top">
                    <td className="px-5 py-3.5 whitespace-nowrap">
                      <div className="font-mono text-xs font-semibold text-slate-900">
                        {f.scenarioCode}
                      </div>
                      <div className="text-xs text-slate-500 max-w-[200px] truncate">
                        {f.scenarioTitle}
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-xs text-slate-600 whitespace-nowrap">
                      {CATEGORY_LABELS[f.category]}
                    </td>
                    <td className="px-4 py-3.5 text-xs whitespace-nowrap">
                      <span className={SEVERITY_TEXT_COLOR[f.severity]}>{f.severity}</span>
                      <div className="text-[11px] text-slate-400">{f.source}</div>
                    </td>
                    <td className="px-4 py-3.5 text-xs max-w-sm">
                      <div className="font-medium text-slate-900">
                        Turn {f.turn} · {f.summary}
                      </div>
                      {f.quote && (
                        <div className="font-mono text-[11px] text-slate-600 mt-1 break-words">
                          “{f.quote}”
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs">{f.expected}</td>
                    <td className="px-5 py-3.5 text-right whitespace-nowrap">
                      {f.resultId ? (
                        <button
                          type="button"
                          onClick={() => onOpenTranscript(f.resultId!)}
                          aria-label={`View transcript for ${f.scenarioCode} turn ${f.turn}`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 rounded-lg hover:bg-blue-100 whitespace-nowrap"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          Transcript
                        </button>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      )}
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
