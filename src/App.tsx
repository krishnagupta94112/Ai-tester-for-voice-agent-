import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  Bug,
  History,
  ListChecks,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import {
  cleanTestData,
  fetchAuthStatus,
  fetchFailures,
  fetchMeta,
  fetchRecurringBugs,
  fetchRunDetails,
  fetchRuns,
  fetchScenarioResult,
  fetchScenarios,
  fetchState,
  getAuthToken,
  logout,
  startRun,
  stopRun,
} from './api';
import { AuthScreen } from './components/AuthScreen';
import { BugsView } from './components/BugsView';
import { FailuresView } from './components/FailuresView';
import { HistoryView } from './components/HistoryView';
import { OverviewView } from './components/OverviewView';
import { ScenariosView } from './components/ScenariosView';
import { TranscriptModal } from './components/TranscriptModal';
import type {
  AppMeta,
  FailureItem,
  RecurringBug,
  RunMode,
  RunnerStateSnapshot,
  RunSummary,
  ScenarioCard,
  ScenarioRunResult,
  SipIceMode,
  TargetKey,
  TestCategory,
} from './types';

type ActiveTab = 'overview' | 'failures' | 'bugs' | 'scenarios' | 'history';

const NAV_ITEMS: Array<{ key: ActiveTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { key: 'overview', label: 'Overview', icon: Activity },
  { key: 'failures', label: 'Failures', icon: AlertOctagon },
  { key: 'bugs', label: 'Bug summary', icon: Bug },
  { key: 'scenarios', label: 'Scenarios', icon: ListChecks },
  { key: 'history', label: 'Run history', icon: History },
];

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [passcodeSource, setPasscodeSource] = useState<'env' | 'claimed' | 'none'>('none');

  const [tab, setTab] = useState<ActiveTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [meta, setMeta] = useState<AppMeta | null>(null);
  const [state, setState] = useState<RunnerStateSnapshot | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [failures, setFailures] = useState<FailureItem[]>([]);
  const [recurringBugs, setRecurringBugs] = useState<RecurringBug[]>([]);
  const [fixedScenarios, setFixedScenarios] = useState<ScenarioCard[]>([]);
  const [generatedScenarios, setGeneratedScenarios] = useState<ScenarioCard[]>([]);

  const [selectedTarget, setSelectedTarget] = useState<TargetKey>('voice');
  const [sipIceMode, setSipIceMode] = useState<SipIceMode>('ice');
  const [selectedCategories, setSelectedCategories] = useState<TestCategory[]>([
    'core-booking',
    'whatsapp',
    'calling',
    'both-location',
  ]);
  const [generatedPerRound, setGeneratedPerRound] = useState(20);

  const [failureCatFilter, setFailureCatFilter] = useState('all');
  const [failureSevFilter, setFailureSevFilter] = useState('all');

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedRunResults, setSelectedRunResults] = useState<ScenarioRunResult[]>([]);
  const [loadingRunDetails, setLoadingRunDetails] = useState(false);

  const [activeTranscript, setActiveTranscript] = useState<ScenarioRunResult | null>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [loadError, setLoadError] = useState('');

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Initial auth check
  useEffect(() => {
    fetchAuthStatus()
      .then((res) => {
        setNeedsSetup(res.needsSetup);
        setPasscodeSource(res.passcodeSource);
        setAuthChecked(true);
      })
      .catch(() => {
        setAuthChecked(true);
      });
  }, []);

  const refreshAllData = useCallback(async () => {
    const [m, st, r, f, b] = await Promise.all([
      fetchMeta(),
      fetchState(),
      fetchRuns(),
      fetchFailures({ category: failureCatFilter, severity: failureSevFilter }),
      fetchRecurringBugs(),
    ]);
    setMeta(m);
    setState(st);
    setRuns(r.runs);
    setFailures(f.failures);
    setRecurringBugs(b.bugs);
  }, [failureCatFilter, failureSevFilter]);

  const loadScenarios = useCallback(async (seed?: number) => {
    const data = await fetchScenarios(6, seed);
    setFixedScenarios(data.fixed);
    setGeneratedScenarios(data.generated);
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    setLoadError('');
    Promise.all([refreshAllData(), loadScenarios()]).catch((err) => {
      setLoadError(err instanceof Error ? err.message : 'Failed to load dashboard data.');
    });
  }, [authenticated, refreshAllData, loadScenarios]);

  // Refetch failures when filters change
  useEffect(() => {
    if (!authenticated) return;
    fetchFailures({ category: failureCatFilter, severity: failureSevFilter })
      .then((res) => setFailures(res.failures))
      .catch(() => {});
  }, [authenticated, failureCatFilter, failureSevFilter]);

  // Subscribe to live runner state via authenticated fetch SSE stream (+ lightweight poll fallback)
  useEffect(() => {
    if (!authenticated) return;
    const controller = new AbortController();

    async function connectSse() {
      try {
        const token = getAuthToken();
        const resp = await fetch('/api/events', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body) return;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const chunks = buffer.split('\n\n');
          buffer = chunks.pop() || '';
          for (const chunk of chunks) {
            const eventMatch = chunk.match(/^event:\s*(.+)$/m);
            const dataMatch = chunk.match(/^data:\s*(.+)$/m);
            if (!eventMatch || !dataMatch) continue;
            const evt = eventMatch[1].trim();
            try {
              const parsed = JSON.parse(dataMatch[1]);
              if (evt === 'state') {
                setState(parsed as RunnerStateSnapshot);
              } else if (evt === 'live-call') {
                setState((prev) => (prev ? { ...prev, liveCall: parsed } : prev));
              } else if (evt === 'result' || evt === 'run-finished') {
                refreshAllData().catch(() => {});
              }
            } catch {
              // skip malformed event frame
            }
          }
        }
      } catch {
        // aborted on logout/unmount
      }
    }

    connectSse();
    pollTimerRef.current = setInterval(() => {
      fetchState().then(setState).catch(() => {});
    }, 5000);

    return () => {
      controller.abort();
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, [authenticated, refreshAllData]);

  async function handleOpenRun(runId: string) {
    setSelectedRunId(runId);
    setTab('history');
    setLoadingRunDetails(true);
    try {
      const details = await fetchRunDetails(runId);
      setSelectedRunResults(details.results);
    } finally {
      setLoadingRunDetails(false);
    }
  }

  async function handleOpenTranscript(resultId: number) {
    setLoadingTranscript(true);
    setActiveTranscript(null);
    setLoadError('');
    try {
      const data = await fetchScenarioResult(resultId);
      setActiveTranscript(data.result);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load transcript.');
    } finally {
      setLoadingTranscript(false);
    }
  }

  async function handleStartRun(mode: RunMode) {
    const res = await startRun({
      mode,
      targetKey: selectedTarget,
      sipIceMode,
      categories: selectedCategories,
      generatedPerRound,
    });
    setState(res.state);
    await refreshAllData();
  }

  async function handleStopRun() {
    const res = await stopRun();
    setState(res.state);
  }

  async function handleCleanTestData() {
    const res = await cleanTestData();
    await refreshAllData();
    return res;
  }

  function handleToggleCategory(cat: TestCategory) {
    setSelectedCategories((prev) => {
      if (prev.includes(cat)) {
        if (prev.length === 1) return prev; // keep at least one selected
        return prev.filter((c) => c !== cat);
      }
      return [...prev, cat];
    });
  }

  async function handleLogout() {
    try {
      await logout();
    } catch {
      // ignore
    }
    setAuthenticated(false);
    setMeta(null);
    setState(null);
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Checking harness status…
      </div>
    );
  }

  if (!authenticated) {
    return (
      <AuthScreen
        needsSetup={needsSetup}
        passcodeSource={passcodeSource}
        onAuthenticated={() => setAuthenticated(true)}
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden md:flex md:flex-col w-60 shrink-0 bg-white border-r border-slate-200">
        <div className="px-5 py-5 border-b border-slate-100">
          <div className="text-base font-semibold tracking-tight text-slate-900 whitespace-nowrap">
            Dociscan QA Harness
          </div>
          <div className="text-xs text-slate-500 mt-0.5">Standalone Voice Agent Tests</div>
        </div>

        <nav className="flex-1 p-3 space-y-1" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                className={`w-full flex items-center justify-between px-3 py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" />
                  {item.label}
                </span>
                {item.key === 'failures' && failures.length > 0 && (
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      active ? 'text-slate-200' : 'text-red-700'
                    }`}
                  >
                    {failures.length}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-100">
          <button
            type="button"
            onClick={handleLogout}
            className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg whitespace-nowrap"
          >
            <LogOut className="w-4 h-4 shrink-0" />
            Lock panel
          </button>
        </div>
      </aside>

      {/* Mobile drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 md:hidden flex">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative w-64 bg-white h-full border-r border-slate-200 flex flex-col">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-900">Dociscan QA Harness</span>
              <button
                type="button"
                aria-label="Close navigation menu"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = tab === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      setTab(item.key);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg ${
                      active ? 'bg-slate-900 text-white' : 'text-slate-700'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
            <div className="p-3 border-t border-slate-100">
              <button
                type="button"
                onClick={handleLogout}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium text-slate-600 rounded-lg"
              >
                <LogOut className="w-4 h-4 shrink-0" />
                Lock panel
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Open navigation menu"
              onClick={() => setMobileMenuOpen(true)}
              className="md:hidden p-1.5 text-slate-600 hover:bg-slate-100 rounded-lg"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-base font-semibold text-slate-900 whitespace-nowrap truncate">
              {NAV_ITEMS.find((n) => n.key === tab)?.label}
            </h1>
          </div>

          <div className="flex items-center gap-4 text-xs text-slate-500 shrink-0">
            <span className="hidden sm:inline whitespace-nowrap">
              Target:{' '}
              <span className="font-mono text-slate-800">
                {selectedTarget === 'exotel'
                  ? 'Exotel simulation'
                  : selectedTarget === 'sip'
                    ? `SIP call (${sipIceMode === 'ice' ? 'ICE' : 'plain'})`
                    : `/ws/${selectedTarget}`}
              </span>
            </span>
            {state && (
              <span className="whitespace-nowrap font-mono tabular-nums text-slate-700">
                {state.allTimePassed}P · {state.allTimeFailed}F
              </span>
            )}
          </div>
        </header>

        <main className="flex-1 p-6 max-w-[1320px] w-full mx-auto">
          {loadError && (
            <div className="mb-4 px-4 py-3 text-sm text-red-800 bg-red-50 border border-red-200 rounded-lg">
              {loadError}
            </div>
          )}

          {!meta || !state ? (
            <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-500">
              Loading harness configuration…
            </div>
          ) : tab === 'overview' ? (
            <OverviewView
              meta={meta}
              state={state}
              runs={runs}
              selectedTarget={selectedTarget}
              onSelectTarget={setSelectedTarget}
              sipIceMode={sipIceMode}
              onChangeSipIceMode={setSipIceMode}
              selectedCategories={selectedCategories}
              onToggleCategory={handleToggleCategory}
              generatedPerRound={generatedPerRound}
              onChangeGenerated={setGeneratedPerRound}
              onStartRun={handleStartRun}
              onStopRun={handleStopRun}
              onCleanTestData={handleCleanTestData}
              onSelectRun={handleOpenRun}
            />
          ) : tab === 'failures' ? (
            <FailuresView
              failures={failures}
              categoryFilter={failureCatFilter}
              severityFilter={failureSevFilter}
              onCategoryChange={setFailureCatFilter}
              onSeverityChange={setFailureSevFilter}
              onOpenTranscript={handleOpenTranscript}
            />
          ) : tab === 'bugs' ? (
            <BugsView bugs={recurringBugs} />
          ) : tab === 'scenarios' ? (
            <ScenariosView
              fixed={fixedScenarios}
              generated={generatedScenarios}
              onRefreshGenerated={() => loadScenarios(Date.now())}
            />
          ) : (
            <HistoryView
              runs={runs}
              selectedRunId={selectedRunId}
              selectedRunResults={selectedRunResults}
              loadingDetails={loadingRunDetails}
              onSelectRun={handleOpenRun}
              onOpenTranscript={handleOpenTranscript}
            />
          )}
        </main>
      </div>

      <TranscriptModal
        result={activeTranscript}
        loading={loadingTranscript}
        onClose={() => {
          setActiveTranscript(null);
          setLoadingTranscript(false);
        }}
      />
    </div>
  );
}
