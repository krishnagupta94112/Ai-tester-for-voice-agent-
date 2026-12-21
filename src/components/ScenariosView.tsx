import React, { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { CATEGORY_LABELS, type ScenarioCard, type TestCategory } from '../types';

interface ScenariosViewProps {
  fixed: ScenarioCard[];
  generated: ScenarioCard[];
  onRefreshGenerated: () => Promise<void>;
}

export function ScenariosView({ fixed, generated, onRefreshGenerated }: ScenariosViewProps) {
  const [tab, setTab] = useState<'fixed' | 'generated'>('fixed');
  const [catFilter, setCatFilter] = useState<'all' | TestCategory>('all');
  const [refreshing, setRefreshing] = useState(false);

  const visibleFixed =
    catFilter === 'all' ? fixed : fixed.filter((s) => s.category === catFilter);

  async function handleRegenerate() {
    setRefreshing(true);
    try {
      await onRefreshGenerated();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Test Suite ({fixed.length} fixed + unlimited generated)
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Fixed regression scenarios run every round alongside freshly randomized Indian patient
            personas and behaviour twists.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => setTab('fixed')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                tab === 'fixed' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Fixed 28
            </button>
            <button
              type="button"
              onClick={() => setTab('generated')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                tab === 'generated' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Generated preview ({generated.length})
            </button>
          </div>

          {tab === 'fixed' ? (
            <select
              aria-label="Filter scenarios by category"
              value={catFilter}
              onChange={(e) => setCatFilter(e.target.value as 'all' | TestCategory)}
              className="px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg text-slate-800"
            >
              <option value="all">All categories</option>
              {(Object.keys(CATEGORY_LABELS) as TestCategory[]).map((cat) => (
                <option key={cat} value={cat}>
                  {CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
          ) : (
            <button
              type="button"
              disabled={refreshing}
              onClick={handleRegenerate}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Sample fresh personas
            </button>
          )}
        </div>
      </div>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                <th className="px-5 py-3">Code</th>
                <th className="px-4 py-3">Scenario</th>
                <th className="px-4 py-3">Category</th>
                <th className="px-4 py-3">Persona</th>
                <th className="px-5 py-3">Expected Outcome</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(tab === 'fixed' ? visibleFixed : generated).map((s) => (
                <tr key={s.code} className="hover:bg-slate-50 align-top">
                  <td className="px-5 py-3.5 font-mono text-xs font-semibold text-slate-900 whitespace-nowrap">
                    {s.code}
                  </td>
                  <td className="px-4 py-3.5 text-xs max-w-xs">
                    <div className="font-medium text-slate-900">{s.title}</div>
                    {s.twists.length > 0 && (
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        Twists: {s.twists.join(', ')}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3.5 text-xs text-slate-600 whitespace-nowrap">
                    {CATEGORY_LABELS[s.category]}
                  </td>
                  <td className="px-4 py-3.5 text-xs text-slate-600 whitespace-nowrap font-mono">
                    <div>{s.persona.name}</div>
                    <div className="text-[11px] text-slate-400">
                      {s.persona.phone} · {s.persona.age}y · {s.persona.time24}
                    </div>
                  </td>
                  <td className="px-5 py-3.5 text-xs text-slate-600 max-w-md leading-relaxed">
                    {s.expectedOutcome}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
