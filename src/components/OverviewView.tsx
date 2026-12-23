import React, { useState } from 'react';
import { Play, Square, Trash2, AlertTriangle, RotateCw, Zap } from 'lucide-react';
import { LiveCallPanel } from './LiveCallPanel';
import {
  CATEGORY_LABELS,
  formatDuration,
  type AppMeta,
  type RoleKeyState,
  type RunMode,
  type RunnerStateSnapshot,
  type RunSummary,
  type SipIceMode,
  type TargetKey,
  type TestCategory,
} from '../types';

function getRoleKeyBadge(val?: RoleKeyState): { label: RoleKeyState; className: string } {
  const resolved: RoleKeyState = val === 'set' || val === 'fallback' ? val : 'not-set';
  if (resolved === 'set') {
    return { label: 'set', className: 'font-medium text-emerald-700' };
  }
  if (resolved === 'fallback') {
    return { label: 'fallback', className: 'font-medium text-amber-800' };
  }
  return { label: 'not-set', className: 'font-medium text-red-700' };
}

interface OverviewViewProps {
  meta: AppMeta;
  state: RunnerStateSnapshot;
  runs: RunSummary[];
  selectedTarget: TargetKey;
  onSelectTarget: (target: TargetKey) => void;
  sipIceMode: SipIceMode;
  onChangeSipIceMode: (mode: SipIceMode) => void;
  selectedCategories: TestCategory[];
  onToggleCategory: (category: TestCategory) => void;
  generatedPerRound: number;
  onChangeGenerated: (value: number) => void;
  onStartRun: (mode: RunMode) => Promise<void>;
  onStopRun: () => Promise<void>;
  onCleanTestData: () => Promise<{ deletedCount: number; remoteCleanupStatus: string }>;
  onSelectRun: (runId: string) => void;
}

export function OverviewView({
  meta,
  state,
  runs,
  selectedTarget,
  onSelectTarget,
  sipIceMode,
  onChangeSipIceMode,
  selectedCategories,
  onToggleCategory,
  generatedPerRound,
  onChangeGenerated,
  onStartRun,
  onStopRun,
  onCleanTestData,
  onSelectRun,
}: OverviewViewProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [cleanNotice, setCleanNotice] = useState<string>('');
  const [errorNotice, setErrorNotice] = useState<string>('');
  const [confirmingClean, setConfirmingClean] = useState(false);

  const isActive =
    state.status === 'running' || state.status === 'stopping' || state.status === 'paused-quota';

  async function triggerStart(mode: RunMode) {
    setErrorNotice('');
    setBusyAction(mode);
    try {
      await onStartRun(mode);
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : 'Unable to start test run.');
    } finally {
      setBusyAction(null);
    }
  }

  async function triggerStop() {
    setErrorNotice('');
    setBusyAction('stop');
    try {
      await onStopRun();
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : 'Unable to stop test run.');
    } finally {
      setBusyAction(null);
    }
  }

  async function triggerClean() {
    setErrorNotice('');
    setCleanNotice('');
    setBusyAction('clean');
    try {
      const res = await onCleanTestData();
      setCleanNotice(
        `Deleted ${res.deletedCount} tracked test record${res.deletedCount === 1 ? '' : 's'}. ${res.remoteCleanupStatus}`
      );
      setConfirmingClean(false);
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : 'Cleanup failed.');
    } finally {
      setBusyAction(null);
    }
  }

  const activeTarget = meta.targets.find((t) => t.key === selectedTarget);
  const resumeLabel = state.resumeAt
    ? new Date(state.resumeAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : null;

  return (
    <div className="space-y-6">
      {/* Rate-limit pause banner */}
      {state.status === 'paused-quota' && (
        <div
          role="status"
          className="bg-amber-50 border border-amber-200 rounded-xl px-5 py-4 flex items-start gap-3"
        >
          <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div className="text-sm text-amber-900">
            <p className="font-semibold">
              Paused — quota{resumeLabel ? `, resuming at ${resumeLabel}` : ''}
            </p>
            <p className="text-xs text-amber-800 mt-1">
              {state.pauseReason || 'Free-tier Gemini rate limit hit; runner will auto-resume.'}
            </p>
          </div>
        </div>
      )}

      {errorNotice && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 rounded-xl px-5 py-3 text-sm text-red-800"
        >
          {errorNotice}
        </div>
      )}

      {cleanNotice && (
        <div
          role="status"
          className="bg-emerald-50 border border-emerald-200 rounded-xl px-5 py-3 text-sm text-emerald-900"
        >
          {cleanNotice}
        </div>
      )}

      {/* Primary Control Surface */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-6">
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Runner Controls</h2>
            <p className="text-xs text-slate-500 mt-1">
              Strictly one live call at a time · saves after every call ·{' '}
              <span className="font-mono tabular-nums">
                {Math.round((state.interCallPauseMs ?? 45000) / 1000)}s
              </span>{' '}
              between calls ·{' '}
              <span className="font-mono tabular-nums">
                {Math.round((state.minPatientTurnGapMs ?? 4000) / 1000)}s
              </span>{' '}
              min patient-turn gap.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isActive ? (
              <>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => triggerStart('continuous')}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <Play className="w-3.5 h-3.5" />
                  Start continuous testing
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => triggerStart('one-round')}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  Run one round only
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => triggerStart('smoke')}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <Zap className="w-3.5 h-3.5" />
                  Run smoke test
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={state.status === 'stopping' || busyAction === 'stop'}
                onClick={triggerStop}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
              >
                <Square className="w-3.5 h-3.5" />
                {state.status === 'stopping' ? 'Stopping…' : 'Stop'}
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-5 border-t border-slate-100">
          {/* Target Selector */}
          <div className="lg:col-span-5 space-y-2">
            <label htmlFor="target-selector" className="block text-xs font-medium text-slate-700">
              Target endpoint
            </label>
            <select
              id="target-selector"
              value={selectedTarget}
              disabled={isActive}
              onChange={(e) => onSelectTarget(e.target.value as TargetKey)}
              className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:bg-slate-50"
            >
              {meta.targets.map((t) => (
                <option key={t.key} value={t.key} disabled={t.key !== 'sip' && !t.configured}>
                  {t.label}
                  {!t.configured ? ' (credentials unset)' : ''}
                </option>
              ))}
            </select>
            {activeTarget && (
              <p className="text-xs text-slate-500">
                <span className="font-mono">{activeTarget.url}</span>
                {activeTarget.isSimulationOnly
                  ? ' · Voicebot JSON simulation only (zero credits, no phone call).'
                  : ` · ${activeTarget.description}`}
              </p>
            )}
            {selectedTarget === 'sip' && (
              <div className="pt-2 space-y-1.5">
                <span className="block text-xs font-medium text-slate-700">SIP SDP flavour</span>
                <div className="flex flex-wrap gap-2" role="group" aria-label="SIP SDP ICE mode">
                  <button
                    type="button"
                    disabled={isActive}
                    aria-pressed={sipIceMode === 'ice'}
                    onClick={() => onChangeSipIceMode('ice')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap disabled:opacity-60 ${
                      sipIceMode === 'ice'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    ICE offer (Linphone default)
                  </button>
                  <button
                    type="button"
                    disabled={isActive}
                    aria-pressed={sipIceMode === 'plain'}
                    onClick={() => onChangeSipIceMode('plain')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap disabled:opacity-60 ${
                      sipIceMode === 'plain'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    Plain SDP (Zoiper / BSNL)
                  </button>
                </div>
                {!meta.sipCallerConfigured && (
                  <p className="text-xs text-amber-800">
                    SIP_CALLER_PASSWORD is not set in .env yet (caller:{' '}
                    <span className="font-mono">krishnagupta941127@sip.linphone.org</span>).
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Category Toggles */}
          <div className="lg:col-span-5 space-y-2">
            <span className="block text-xs font-medium text-slate-700">Included categories</span>
            <div className="flex flex-wrap gap-2">
              {meta.categories.map((cat) => {
                const active = selectedCategories.includes(cat);
                return (
                  <button
                    key={cat}
                    type="button"
                    disabled={isActive}
                    aria-pressed={active}
                    onClick={() => onToggleCategory(cat)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                      active
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    {CATEGORY_LABELS[cat]}
                  </button>
                );
              })}
            </div>
            <p className="text-xs text-slate-500">
              Smoke test always executes S01, S22, and S26.
            </p>
          </div>

          {/* Generated per round */}
          <div className="lg:col-span-2 space-y-2">
            <label htmlFor="generated-count" className="block text-xs font-medium text-slate-700">
              Generated / round
            </label>
            <input
              id="generated-count"
              type="number"
              min={0}
              max={100}
              disabled={isActive}
              value={generatedPerRound}
              onChange={(e) => {
                const n = Number(e.target.value);
                onChangeGenerated(Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 20);
              }}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:bg-slate-50"
            />
            <p className="text-xs text-slate-500">Default 20 (+ 28 fixed).</p>
          </div>
        </div>

        {/* Clean Test Data bar */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-5 border-t border-slate-100">
          <div className="text-xs text-slate-600">
            Tracked test records created by this harness:{' '}
            <span className="font-mono font-semibold text-slate-900 tabular-nums">
              {state.trackedTestRecordCount}
            </span>{' '}
            <span className="text-slate-400">·</span> Deletes only recorded Appointment IDs and
            their call logs.
          </div>

          {!confirmingClean ? (
            <button
              type="button"
              disabled={state.trackedTestRecordCount === 0 || busyAction === 'clean' || isActive}
              onClick={() => setConfirmingClean(true)}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clean test data ({state.trackedTestRecordCount})
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-xs text-red-700 font-medium">
                Delete {state.trackedTestRecordCount} records?
              </span>
              <button
                type="button"
                disabled={busyAction === 'clean'}
                onClick={triggerClean}
                className="px-3 py-1.5 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 whitespace-nowrap"
              >
                Confirm delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmingClean(false)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Live Counters Strip (flat 4-column hairline grid) */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Status</div>
          <div className="mt-2 flex items-center gap-2 text-lg font-semibold text-slate-900">
            {isActive && (
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  state.status === 'paused-quota' ? 'bg-amber-600' : 'bg-blue-600 animate-pulse'
                }`}
                aria-hidden="true"
              />
            )}
            <span>
              {state.status === 'running'
                ? 'Running'
                : state.status === 'stopping'
                  ? 'Stopping'
                  : state.status === 'paused-quota'
                    ? 'Paused — quota'
                    : state.status === 'stopped'
                      ? 'Stopped'
                      : 'Stopped'}
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
            {state.status === 'paused-quota' && resumeLabel
              ? `Retry at ${resumeLabel}`
              : `Round ${state.roundNumber} · ${formatDuration(state.elapsedMs)}`}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Tests Completed</div>
          <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
            {state.runPassed + state.runFailed + state.runErrored + (state.runStopped ?? 0)}
          </div>
          <div className="mt-1 text-xs font-mono tabular-nums">
            <span className="text-emerald-700">{state.runPassed} passed</span>
            <span className="text-slate-300 mx-1.5">·</span>
            <span className="text-red-700">{state.runFailed + state.runErrored} failed</span>
            {(state.runStopped ?? 0) > 0 && (
              <>
                <span className="text-slate-300 mx-1.5">·</span>
                <span className="text-amber-800">{state.runStopped} stopped</span>
              </>
            )}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Model Calls (This Run)</div>
          <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
            {state.modelCallsCount ?? 0}
          </div>
          <div className="mt-1 text-xs font-mono tabular-nums text-slate-500">
            All-time: {state.allTimeTotal} ({state.allTimePassed}P / {state.allTimeFailed}F)
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Active Scenario</div>
          <div className="mt-2 text-sm font-semibold text-slate-900 truncate">
            {state.currentScenarioCode
              ? `${state.currentScenarioCode} (${state.currentScenarioIndex}/${state.totalPlannedInRound})`
              : state.status === 'paused-quota'
                ? 'Waiting for quota reset'
                : 'None'}
          </div>
          <div className="mt-1 text-xs text-slate-500 truncate">
            {state.currentScenarioTitle ||
              (state.isContinuousOn ? 'Continuous mode armed' : 'Waiting for next command')}
          </div>
        </div>
      </section>

      {/* Live Call View + Agent State Strip */}
      <LiveCallPanel liveCall={state.liveCall} />

      {/* Recent Runs & Models Used side-by-side */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-8 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">Recent Runs</h3>
            <span className="text-xs text-slate-500 font-mono tabular-nums">
              {runs.length} recorded
            </span>
          </div>

          {runs.length === 0 ? (
            <div className="px-6 py-10 text-center text-sm text-slate-500">
              No test runs yet. Click <span className="font-medium text-slate-800">Run smoke test</span>{' '}
              above to execute scenarios 1, 22, and 26.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                    <th className="px-6 py-3">Run ID</th>
                    <th className="px-4 py-3">Target</th>
                    <th className="px-4 py-3">Mode</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Pass / Fail</th>
                    <th className="px-6 py-3 text-right">Duration</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {runs.slice(0, 6).map((r) => (
                    <tr
                      key={r.runId}
                      onClick={() => onSelectRun(r.runId)}
                      className="hover:bg-slate-50 cursor-pointer transition-colors"
                    >
                      <td className="px-6 py-3 font-mono text-xs text-slate-900 whitespace-nowrap">
                        {r.runId}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap">
                        {r.targetKey === 'exotel'
                          ? 'Exotel simulation'
                          : r.targetKey === 'sip'
                            ? `SIP call (${r.sipIceMode ?? 'ice'})`
                            : `/ws/${r.targetKey}`}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap">
                        {r.mode}
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <span
                          className={
                            r.status === 'completed'
                              ? 'text-emerald-700 font-medium'
                              : r.status === 'paused-quota'
                                ? 'text-amber-700 font-medium'
                                : r.status === 'failed'
                                  ? 'text-red-700 font-medium'
                                  : 'text-slate-700 font-medium'
                          }
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs font-mono tabular-nums text-right whitespace-nowrap">
                        <span className="text-emerald-700">{r.passed}</span>
                        <span className="text-slate-300 mx-1">/</span>
                        <span className="text-red-700">{r.failed + r.errored}</span>
                      </td>
                      <td className="px-6 py-3 text-xs font-mono tabular-nums text-right text-slate-600 whitespace-nowrap">
                        {formatDuration(r.durationMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Live Patient, Role Keys & Free-Tier Limits */}
        <section className="lg:col-span-4 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-slate-900">Live Patient &amp; Role Keys</h3>
            <div className="text-xs text-slate-600">
              Patient model:{' '}
              <span className="font-mono font-medium text-slate-900">
                {state.patientModel || 'gemini-3.8-live'}
              </span>
            </div>
            <div className="text-xs text-slate-600 font-mono tabular-nums">
              Sessions today: {state.liveSessionQuota?.sessionsUsedToday ?? 0}
              {' · '}Remaining:{' '}
              {state.liveSessionQuota?.dailyCap === null || state.liveSessionQuota?.dailyCap === undefined
                ? 'Unlimited'
                : `${state.liveSessionQuota.remaining ?? 0} / ${state.liveSessionQuota.dailyCap}`}
            </div>
            <div className="text-xs text-slate-600 font-mono tabular-nums">
              Dev {state.runDeviations ?? 0} · Misheard {state.runMisheard ?? 0} · Lost{' '}
              {state.runSessionLost ?? 0}
            </div>
            <div className="text-xs text-slate-600 font-mono tabular-nums">
              Scripts: {state.roleCounters?.scriptRequests ?? 0}
              {' · '}Judge: {state.roleCounters?.judgeRequests ?? 0}
              {' · '}Live: {state.roleCounters?.liveSessions ?? 0}
            </div>
          </div>

          <dl className="space-y-1.5 border-t border-slate-100 pt-3 text-xs">
            {(
              [
                ['GEMINI_API_KEY_SPEECH', state.roleKeys?.speech ?? meta.roleKeys?.speech],
                ['GEMINI_API_KEY_SIMULATOR', state.roleKeys?.simulator ?? meta.roleKeys?.simulator],
                ['GEMINI_API_KEY_JUDGE', state.roleKeys?.judge ?? meta.roleKeys?.judge],
              ] as Array<[string, RoleKeyState | undefined]>
            ).map(([envName, roleState]) => {
              const badge = getRoleKeyBadge(roleState);
              return (
                <div key={envName} className="flex items-center justify-between gap-2">
                  <dt className="font-mono text-[11px] text-slate-600">{envName}</dt>
                  <dd className={badge.className}>{badge.label}</dd>
                </div>
              );
            })}
          </dl>

          <dl className="space-y-2 border-t border-slate-100 pt-3 text-xs">
            {meta.freeTierLimits.map((item) => (
              <div key={item.role} className="space-y-0.5">
                <dt className="font-medium text-slate-800">
                  {item.role}{' '}
                  <span className="font-mono font-normal text-slate-500">{item.model}</span>
                </dt>
                <dd className="text-slate-500 leading-snug">{item.limit}</dd>
              </div>
            ))}
          </dl>
          <div className="border-t border-slate-100 pt-3 text-xs text-slate-500 space-y-0.5">
            <div className="font-medium text-slate-700">Demo Hospital Seed</div>
            <div>
              {meta.demoHospital.name} · {meta.demoHospital.hours}
            </div>
            <div className="font-mono text-[11px] text-slate-500">
              {meta.demoHospital.doctors.map((d) => `${d.code} ${d.name}`).join(' · ')}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
