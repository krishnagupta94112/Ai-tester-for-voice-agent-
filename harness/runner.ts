import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pruneOldCallAudio } from './audio';
import {
  ALL_CATEGORIES,
  DAILY_QUOTA_PAUSE_MS,
  DEAD_AIR_THRESHOLD_MS,
  HARNESS_MODELS,
  INTER_CALL_PAUSE_MS,
  MIN_PATIENT_TURN_GAP_MS,
  RATE_LIMIT_PAUSE_MS,
  resolveAllowedTarget,
  SMOKE_SCENARIO_IDS,
  TARGET_DISPLAY_LABELS,
} from './config';
import {
  cleanTrackedTestRecordsLocal,
  getAllTimeTotals,
  getRunById,
  getTrackedTestRecordCount,
  getTrackedTestRecords,
  insertRun,
  insertScenarioResult,
  listResultsByRun,
  loadPersistedRunnerState,
  recordTrackedTestAppointment,
  savePersistedRunnerState,
  updateRun,
} from './db';
import {
  createSkippedModelJudgeOutput,
  RateLimitQuotaError,
  runModelJudge,
  setModelCallListener,
} from './gemini';
import { makeReportDirName, REPORTS_ROOT, writeRunReportFiles } from './reporter';
import { runDeterministicRuleChecks } from './ruleJudge';
import { buildRoundScenarios } from './scenarios';
import { executeSipCall, type SipCallOutcome } from './sipClient';
import type {
  BugRecord,
  LiveCallState,
  ModelJudgeOutput,
  PersistedRunnerState,
  RunMode,
  RunnerStateSnapshot,
  RunnerStatus,
  RunSummary,
  ScenarioDefinition,
  ScenarioRunResult,
  SipCallTelemetry,
  SipIceMode,
  TargetKey,
  TestCategory,
} from './types';
import { executeVoiceCall, type VoiceCallOutcome } from './voiceClient';
import { runWhatsAppSubTest } from './whatsappSim';

export interface StartRunOptions {
  mode: RunMode;
  targetKey?: TargetKey;
  sipIceMode?: SipIceMode;
  categories?: TestCategory[];
  generatedPerRound?: number;
  scenarioIds?: number[];
}

export interface HarnessRunnerDeps {
  executeVoiceCallFn?: (
    scenario: ScenarioDefinition,
    targetKey: TargetKey,
    options?: { onLiveUpdate?: (live: LiveCallState) => void; abortSignal?: AbortSignal }
  ) => Promise<VoiceCallOutcome>;
  executeSipCallFn?: (
    scenario: ScenarioDefinition,
    options?: {
      iceMode?: SipIceMode;
      onLiveUpdate?: (live: LiveCallState) => void;
      abortSignal?: AbortSignal;
    }
  ) => Promise<SipCallOutcome>;
  runModelJudgeFn?: (
    scenario: ScenarioDefinition,
    transcript: ScenarioRunResult['transcript'],
    targetKey: TargetKey
  ) => Promise<ModelJudgeOutput>;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  interCallPauseMs?: number;
  minPatientTurnGapMs?: number;
  rateLimitPauseMs?: number;
  dailyQuotaPauseMs?: number;
  nowFn?: () => number;
  writeReportFilesFn?: (run: RunSummary, results: ScenarioRunResult[]) => string;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function shouldRunModelJudge(params: {
  ruleChecksPassed: boolean;
  midCallFlagsCount: number;
  agentTurnCount: number;
  hasErrorMessage: boolean;
  maxGapMs: number;
  stoppedByOwner: boolean;
}): { shouldRun: boolean; reason: string } {
  if (params.stoppedByOwner) {
    return { shouldRun: false, reason: 'stopped by owner' };
  }
  if (!params.ruleChecksPassed) {
    return { shouldRun: true, reason: 'rule check failed' };
  }
  if (params.midCallFlagsCount > 0) {
    return { shouldRun: true, reason: 'mid-call flag raised' };
  }
  if (params.agentTurnCount === 0) {
    return { shouldRun: true, reason: 'empty agent transcript' };
  }
  if (params.hasErrorMessage) {
    return { shouldRun: true, reason: 'call returned error message' };
  }
  if (params.maxGapMs > DEAD_AIR_THRESHOLD_MS) {
    return { shouldRun: true, reason: `max gap ${params.maxGapMs}ms exceeded ${DEAD_AIR_THRESHOLD_MS}ms` };
  }
  return { shouldRun: false, reason: 'model judge skipped (token saving)' };
}

export class HarnessRunner extends EventEmitter {
  private status: RunnerStatus = 'idle';
  private activeRun: RunSummary | null = null;
  private activeResults: ScenarioRunResult[] = [];
  private stopRequested = false;
  private isContinuousOn = false;
  private targetKey: TargetKey = 'voice';
  private sipIceMode: SipIceMode = 'ice';
  private categories: TestCategory[] = [...ALL_CATEGORIES];
  private generatedPerRound = 20;
  private roundNumber = 0;
  private nextScenarioIndex = 0;
  private currentScenarioCode: string | null = null;
  private currentScenarioTitle: string | null = null;
  private currentScenarioIndex = 0;
  private totalPlannedInRound = 0;
  private modelCallsCount = 0;
  private pauseReason: string | null = null;
  private resumeAt: string | null = null;
  private lastError: string | null = null;
  private liveCall: LiveCallState | null = null;
  private runningPromise: Promise<RunSummary | null> | null = null;
  private inFlight = false;
  private stopAbortController: AbortController | null = null;

  private readonly executeVoiceCallFn: NonNullable<HarnessRunnerDeps['executeVoiceCallFn']>;
  private readonly executeSipCallFn: NonNullable<HarnessRunnerDeps['executeSipCallFn']>;
  private readonly runModelJudgeFn: NonNullable<HarnessRunnerDeps['runModelJudgeFn']>;
  private readonly sleepFn: NonNullable<HarnessRunnerDeps['sleepFn']>;
  private readonly interCallPauseMs: number;
  private readonly minPatientTurnGapMs: number;
  private readonly rateLimitPauseMs: number;
  private readonly dailyQuotaPauseMs: number;
  private readonly nowFn: () => number;
  private readonly writeReportFilesFn: NonNullable<HarnessRunnerDeps['writeReportFilesFn']>;

  constructor(deps: HarnessRunnerDeps = {}) {
    super();
    this.executeVoiceCallFn = deps.executeVoiceCallFn ?? executeVoiceCall;
    this.executeSipCallFn = deps.executeSipCallFn ?? executeSipCall;
    this.runModelJudgeFn = deps.runModelJudgeFn ?? runModelJudge;
    this.sleepFn = deps.sleepFn ?? abortableSleep;
    this.interCallPauseMs = deps.interCallPauseMs ?? INTER_CALL_PAUSE_MS;
    this.minPatientTurnGapMs = deps.minPatientTurnGapMs ?? MIN_PATIENT_TURN_GAP_MS;
    this.rateLimitPauseMs = deps.rateLimitPauseMs ?? RATE_LIMIT_PAUSE_MS;
    this.dailyQuotaPauseMs = deps.dailyQuotaPauseMs ?? DAILY_QUOTA_PAUSE_MS;
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.writeReportFilesFn = deps.writeReportFilesFn ?? writeRunReportFiles;
  }

  public getSnapshot(): RunnerStateSnapshot {
    const allTime = getAllTimeTotals();
    const startedMs = this.activeRun ? new Date(this.activeRun.startedAt).getTime() : 0;
    return {
      status: this.status,
      activeRunId: this.activeRun?.runId ?? null,
      activeMode: this.activeRun?.mode ?? null,
      targetKey: this.targetKey,
      sipIceMode: this.sipIceMode,
      categories: [...this.categories],
      generatedPerRound: this.generatedPerRound,
      roundNumber: this.roundNumber,
      currentScenarioCode: this.currentScenarioCode,
      currentScenarioTitle: this.currentScenarioTitle,
      currentScenarioIndex: this.currentScenarioIndex,
      totalPlannedInRound: this.totalPlannedInRound,
      runPassed: this.activeRun?.passed ?? 0,
      runFailed: this.activeRun?.failed ?? 0,
      runErrored: this.activeRun?.errored ?? 0,
      runStopped: this.activeRun?.stoppedCount ?? 0,
      modelCallsCount: this.modelCallsCount,
      interCallPauseMs: this.interCallPauseMs,
      minPatientTurnGapMs: this.minPatientTurnGapMs,
      isContinuousOn: this.isContinuousOn,
      allTimeTotal: allTime.total,
      allTimePassed: allTime.passed,
      allTimeFailed: allTime.failed,
      startedAt: this.activeRun?.startedAt ?? null,
      elapsedMs: this.activeRun ? Math.max(0, this.nowFn() - startedMs) : 0,
      pauseReason: this.pauseReason,
      resumeAt: this.resumeAt,
      trackedTestRecordCount: getTrackedTestRecordCount(),
      lastError: this.lastError,
      stopRequested: this.stopRequested,
      liveCall: this.liveCall,
    };
  }

  private persistState(): void {
    const persisted: PersistedRunnerState = {
      isOn: this.isContinuousOn,
      runId: this.activeRun?.runId ?? null,
      targetKey: this.targetKey,
      sipIceMode: this.sipIceMode,
      categories: [...this.categories],
      generatedPerRound: this.generatedPerRound,
      roundNumber: this.roundNumber,
      nextScenarioIndex: this.nextScenarioIndex,
      modelCallsCount: this.modelCallsCount,
      status: this.status,
      resumeAt: this.resumeAt,
      pauseReason: this.pauseReason,
      updatedAt: new Date(this.nowFn()).toISOString(),
    };
    savePersistedRunnerState(persisted);
  }

  private broadcastState(): void {
    this.emit('state', this.getSnapshot());
  }

  public hydrateFromPersistedState(): void {
    const saved = loadPersistedRunnerState();
    if (!saved) return;
    this.targetKey = saved.targetKey;
    this.sipIceMode = saved.sipIceMode;
    this.categories = saved.categories.length > 0 ? saved.categories : [...ALL_CATEGORIES];
    this.generatedPerRound = saved.generatedPerRound;
    this.roundNumber = saved.roundNumber;
    this.nextScenarioIndex = saved.nextScenarioIndex;
    this.modelCallsCount = saved.modelCallsCount;
    this.isContinuousOn = saved.isOn;
    this.pauseReason = saved.pauseReason;
    this.resumeAt = saved.resumeAt;
    this.status = saved.isOn ? saved.status : saved.status === 'idle' ? 'idle' : 'stopped';
  }

  /**
   * Called on server startup: if continuous mode was left ON before a crash or restart,
   * automatically resume from the next unsaved scenario in the saved round.
   */
  public resumeIfWasOn(): { resumed: boolean; runId: string | null } {
    if (this.inFlight) {
      return { resumed: false, runId: this.activeRun?.runId ?? null };
    }
    const saved = loadPersistedRunnerState();
    if (!saved || !saved.isOn) {
      this.hydrateFromPersistedState();
      return { resumed: false, runId: null };
    }

    this.targetKey = saved.targetKey;
    this.sipIceMode = saved.sipIceMode;
    this.categories = saved.categories.length > 0 ? saved.categories : [...ALL_CATEGORIES];
    this.generatedPerRound = saved.generatedPerRound;
    this.roundNumber = Math.max(1, saved.roundNumber || 1);
    this.nextScenarioIndex = Math.max(0, saved.nextScenarioIndex || 0);
    this.modelCallsCount = saved.modelCallsCount || 0;
    this.isContinuousOn = true;
    this.stopRequested = false;
    this.pauseReason = saved.pauseReason;
    this.resumeAt = saved.resumeAt;

    let run = saved.runId ? getRunById(saved.runId) : null;
    if (run) {
      run.status = 'running';
      run.modelCallsCount = this.modelCallsCount;
      this.activeResults = listResultsByRun(run.runId);
      updateRun(run);
    } else {
      run = this.createRunRecord(
        'continuous',
        this.targetKey,
        this.sipIceMode,
        this.categories,
        this.generatedPerRound
      );
      run.modelCallsCount = this.modelCallsCount;
      insertRun(run);
      this.activeResults = [];
    }

    this.activeRun = run;
    this.status = 'running';
    this.stopAbortController = new AbortController();
    this.persistState();
    this.broadcastState();

    this.inFlight = true;
    const resumeOptions: StartRunOptions = {
      mode: 'continuous',
      targetKey: this.targetKey,
      sipIceMode: this.sipIceMode,
      categories: [...this.categories],
      generatedPerRound: this.generatedPerRound,
    };
    this.runningPromise = this.executeLoop(run, resumeOptions, {
      startRound: this.roundNumber,
      startIndex: this.nextScenarioIndex,
      waitBeforeResume: Boolean(saved.resumeAt && new Date(saved.resumeAt).getTime() > this.nowFn()),
    }).finally(() => {
      this.inFlight = false;
      this.runningPromise = null;
    });

    return { resumed: true, runId: run.runId };
  }

  public requestStop(): RunnerStateSnapshot {
    this.isContinuousOn = false;
    if (this.status === 'running' || this.status === 'paused-quota') {
      this.stopRequested = true;
      this.status = 'stopping';
      this.pauseReason = null;
      this.resumeAt = null;
      this.persistState();
      this.stopAbortController?.abort();
      this.broadcastState();
    } else {
      this.status = 'stopped';
      this.persistState();
      this.broadcastState();
    }
    return this.getSnapshot();
  }

  public async waitForIdle(): Promise<RunSummary | null> {
    if (this.runningPromise) {
      return this.runningPromise;
    }
    return this.activeRun;
  }

  private createRunRecord(
    mode: RunMode,
    targetKey: TargetKey,
    sipIceMode: SipIceMode,
    categories: TestCategory[],
    generatedPerRound: number
  ): RunSummary {
    const targetCfg = resolveAllowedTarget(targetKey, { exotelSimulationMode: true });
    const runId = `run-${new Date(this.nowFn()).toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
      .randomBytes(3)
      .toString('hex')}`;

    const limitations: string[] = [
      'WhatsApp checks (S15–S21) verify state and templates against the isolated mocked-whatsapp-db SQLite database; live Meta Cloud API sending is not executed.',
      'No production Exotel phone number is ever dialed; /ws/exotel runs strictly in Exotel Voicebot JSON protocol simulation mode (does not prove the real PSTN number → Exotel leg).',
      'No Dociscan/DentLine product code was modified or deployed.',
    ];
    if (targetKey === 'exotel') {
      limitations.push(
        'Selected target is Exotel simulation mode (/ws/exotel): real PSTN audio leg must be confirmed by a human phone call.'
      );
    }
    if (targetKey === 'sip') {
      limitations.push(
        `Selected target is SIP call (${sipIceMode === 'ice' ? 'ICE offer' : 'plain SDP'}) strictly to sip:krishnagupta94112@sip.linphone.org. Never dials any PSTN number.`
      );
    }

    return {
      runId,
      mode,
      targetKey,
      targetUrl: targetCfg.url,
      sipIceMode: targetKey === 'sip' ? sipIceMode : undefined,
      categories: [...categories],
      generatedPerRound,
      roundsCompleted: 0,
      totalScenarios: 0,
      passed: 0,
      failed: 0,
      errored: 0,
      stoppedCount: 0,
      modelCallsCount: 0,
      status: 'running',
      startedAt: new Date(this.nowFn()).toISOString(),
      durationMs: 0,
      modelsUsed: { ...HARNESS_MODELS },
      limitations,
    };
  }

  public start(options: StartRunOptions): { runId: string; snapshot: RunnerStateSnapshot } {
    if (this.inFlight || this.status === 'running' || this.status === 'stopping' || this.status === 'paused-quota') {
      throw new Error('A test run is already active. Wait for it to finish or click Stop.');
    }

    const targetKey = options.targetKey ?? this.targetKey;
    const sipIceMode: SipIceMode = options.sipIceMode === 'plain' ? 'plain' : 'ice';
    resolveAllowedTarget(targetKey, { exotelSimulationMode: true });
    const categories =
      options.categories && options.categories.length > 0 ? options.categories : [...ALL_CATEGORIES];
    const generatedPerRound =
      options.mode === 'smoke' || options.mode === 'scenarios'
        ? 0
        : Math.max(0, Math.min(options.generatedPerRound ?? this.generatedPerRound, 100));

    this.targetKey = targetKey;
    this.sipIceMode = sipIceMode;
    this.categories = categories;
    this.generatedPerRound = generatedPerRound;
    this.stopRequested = false;
    this.isContinuousOn = options.mode === 'continuous';
    this.pauseReason = null;
    this.resumeAt = null;
    this.lastError = null;
    this.roundNumber = 0;
    this.nextScenarioIndex = 0;
    this.modelCallsCount = 0;
    this.activeResults = [];
    this.stopAbortController = new AbortController();

    const run = this.createRunRecord(
      options.mode,
      targetKey,
      sipIceMode,
      categories,
      generatedPerRound
    );

    this.activeRun = run;
    this.status = 'running';
    pruneOldCallAudio(REPORTS_ROOT);
    insertRun(run);
    this.persistState();
    this.broadcastState();

    this.inFlight = true;
    this.runningPromise = this.executeLoop(run, options, {
      startRound: 1,
      startIndex: 0,
      waitBeforeResume: false,
    }).finally(() => {
      this.inFlight = false;
      this.runningPromise = null;
    });

    return { runId: run.runId, snapshot: this.getSnapshot() };
  }

  private async executeLoop(
    run: RunSummary,
    options: StartRunOptions,
    resume: { startRound: number; startIndex: number; waitBeforeResume: boolean }
  ): Promise<RunSummary> {
    const startMs = this.nowFn();
    const abortSignal = this.stopAbortController?.signal;
    const retriedQuotaKeys = new Set<string>();

    const onModelCall = () => {
      this.modelCallsCount += 1;
      run.modelCallsCount = this.modelCallsCount;
    };
    setModelCallListener(onModelCall);

    try {
      if (resume.waitBeforeResume && this.resumeAt) {
        const remainingMs = new Date(this.resumeAt).getTime() - this.nowFn();
        if (remainingMs > 0) {
          this.status = 'paused-quota';
          this.persistState();
          this.broadcastState();
          await this.sleepFn(remainingMs, abortSignal);
        }
        this.pauseReason = null;
        this.resumeAt = null;
        if (!this.stopRequested) {
          this.status = 'running';
          run.status = 'running';
          updateRun(run);
          this.persistState();
          this.broadcastState();
        }
      }

      let currentRound = Math.max(1, resume.startRound);
      let firstRound = true;

      while (!this.stopRequested) {
        this.roundNumber = currentRound;
        const scenarioIds =
          options.mode === 'smoke'
            ? SMOKE_SCENARIO_IDS
            : options.mode === 'scenarios'
              ? options.scenarioIds
              : undefined;

        const roundScenarios = buildRoundScenarios({
          categories: run.categories,
          generatedCount: run.generatedPerRound,
          roundNumber: this.roundNumber,
          scenarioIds,
        });

        this.totalPlannedInRound = roundScenarios.length;
        const startIdx = firstRound ? Math.min(Math.max(0, resume.startIndex), roundScenarios.length) : 0;
        firstRound = false;
        this.currentScenarioIndex = startIdx;
        this.nextScenarioIndex = startIdx;
        this.persistState();
        this.broadcastState();

        if (roundScenarios.length === 0) {
          this.lastError = 'No scenarios matched the selected categories or IDs.';
          break;
        }

        for (let idx = startIdx; idx < roundScenarios.length; idx += 1) {
          if (this.stopRequested) break;
          const scenario = roundScenarios[idx];
          this.currentScenarioIndex = idx + 1;
          this.nextScenarioIndex = idx;
          this.currentScenarioCode = scenario.code;
          this.currentScenarioTitle = scenario.title;
          this.persistState();
          this.broadcastState();

          const retryKey = `${this.roundNumber}:${scenario.code}`;
          let advanceIndex = true;

          try {
            const result = await this.executeSingleScenario(
              run,
              scenario,
              this.roundNumber,
              abortSignal
            );
            this.recordResult(run, result, idx + 1);
            retriedQuotaKeys.delete(retryKey);
          } catch (err) {
            if (err instanceof RateLimitQuotaError) {
              if (options.mode === 'continuous') {
                const alreadyRetried = retriedQuotaKeys.has(retryKey);
                const waitMs =
                  err.isDailyQuota
                    ? this.dailyQuotaPauseMs
                    : this.rateLimitPauseMs;
                await this.pauseForQuota(run, err.message, waitMs, abortSignal);
                if (!this.stopRequested && !alreadyRetried) {
                  // Retry the interrupted scenario once before moving on or pausing again
                  retriedQuotaKeys.add(retryKey);
                  idx -= 1;
                  advanceIndex = false;
                } else if (!this.stopRequested) {
                  // Second consecutive 429 on this scenario: save honest error and keep runner healthy
                  const errResult = this.buildErrorResult(run, scenario, this.roundNumber, err);
                  this.recordResult(run, errResult, idx + 1);
                }
                continue;
              } else {
                const waitMs = err.isDailyQuota ? this.dailyQuotaPauseMs : this.rateLimitPauseMs;
                this.pauseReason = err.message;
                this.resumeAt = new Date(this.nowFn() + waitMs).toISOString();
                run.status = 'paused-quota';
                run.limitations.push(`Stopped early due to rate limit: ${err.message}`);
                this.stopRequested = true;
                this.isContinuousOn = false;
                this.persistState();
                break;
              }
            }
            // Isolate crashed scenario and continue to next
            const errResult = this.buildErrorResult(run, scenario, this.roundNumber, err);
            this.recordResult(run, errResult, idx + 1);
          }

          if (this.stopRequested) {
            break;
          }

          const hasMoreInRound = idx < roundScenarios.length - 1;
          const willLoopNextRound = options.mode === 'continuous';
          if (advanceIndex && (hasMoreInRound || willLoopNextRound) && this.interCallPauseMs > 0) {
            await this.sleepFn(this.interCallPauseMs, abortSignal);
          }
        }

        if (!this.stopRequested) {
          run.roundsCompleted = this.roundNumber;
          this.nextScenarioIndex = 0;
          currentRound += 1;
        }
        run.durationMs = Math.max(0, this.nowFn() - startMs);
        run.modelCallsCount = this.modelCallsCount;
        run.reportDir = this.writeReportFilesFn(run, this.activeResults);
        updateRun(run);
        this.persistState();

        if (options.mode !== 'continuous' || this.stopRequested) {
          break;
        }
      }

      if (run.status === 'running') {
        run.status = this.stopRequested ? 'stopped' : 'completed';
      }
    } catch (fatal) {
      this.lastError = fatal instanceof Error ? fatal.message : String(fatal);
      run.status = 'failed';
    } finally {
      setModelCallListener(null);
      run.finishedAt = new Date(this.nowFn()).toISOString();
      run.durationMs = Math.max(0, this.nowFn() - startMs);
      run.modelCallsCount = this.modelCallsCount;
      run.reportDir = this.writeReportFilesFn(run, this.activeResults);
      updateRun(run);

      const wasPausedQuota = run.status === 'paused-quota';
      this.isContinuousOn = false;
      this.status = this.stopRequested
        ? 'stopped'
        : wasPausedQuota
          ? 'paused-quota'
          : 'idle';
      this.currentScenarioCode = null;
      this.currentScenarioTitle = null;
      this.liveCall = null;
      this.stopRequested = false;
      this.stopAbortController = null;
      this.persistState();
      this.broadcastState();
      this.emit('run-finished', run);
    }

    return run;
  }

  private async pauseForQuota(
    run: RunSummary,
    message: string,
    waitMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    this.status = 'paused-quota';
    this.pauseReason = message;
    const resumeTime = this.nowFn() + waitMs;
    this.resumeAt = new Date(resumeTime).toISOString();
    run.status = 'paused-quota';
    run.modelCallsCount = this.modelCallsCount;
    updateRun(run);
    this.persistState();
    this.broadcastState();

    await this.sleepFn(waitMs, signal);

    this.pauseReason = null;
    this.resumeAt = null;
    if (!this.stopRequested) {
      this.status = 'running';
      run.status = 'running';
      updateRun(run);
      this.persistState();
      this.broadcastState();
    }
  }

  private recordResult(run: RunSummary, result: ScenarioRunResult, nextIdx: number): void {
    result.id = insertScenarioResult(result);
    this.activeResults.push(result);
    run.totalScenarios += 1;
    if (result.status === 'PASS') run.passed += 1;
    else if (result.status === 'FAIL') run.failed += 1;
    else if (result.status === 'STOPPED') run.stoppedCount = (run.stoppedCount ?? 0) + 1;
    else run.errored += 1;
    run.modelCallsCount = this.modelCallsCount;
    run.durationMs = Math.max(0, this.nowFn() - new Date(run.startedAt).getTime());
    updateRun(run);
    this.nextScenarioIndex = nextIdx;
    this.persistState();
    this.emit('result', result);
    this.broadcastState();
  }

  private buildErrorResult(
    run: RunSummary,
    scenario: ScenarioDefinition,
    roundNumber: number,
    err: unknown
  ): ScenarioRunResult {
    const now = new Date(this.nowFn()).toISOString();
    const message = err instanceof Error ? err.message : String(err);
    const bug: BugRecord = {
      runId: run.runId,
      scenarioId: scenario.id,
      scenarioCode: scenario.code,
      scenarioTitle: scenario.title,
      category: scenario.category,
      severity: 'dead-air',
      source: 'transport',
      bugKey: `transport:crash:${scenario.code}`,
      turn: 0,
      quote: message,
      expected: 'Scenario completes without exception',
      summary: `Scenario crashed: ${message}`,
      createdAt: now,
    };
    return {
      runId: run.runId,
      roundNumber,
      scenarioId: scenario.id,
      scenarioCode: scenario.code,
      scenarioTitle: scenario.title,
      category: scenario.category,
      isGenerated: scenario.isGenerated,
      targetKey: run.targetKey,
      targetUrl: run.targetUrl,
      status: 'ERROR',
      durationMs: 0,
      transportMode: 'unreachable',
      transcriptSourceNote: `Scenario threw an exception: ${message}`,
      transcript: [
        {
          turn: 1,
          speaker: 'system',
          text: `Unhandled error: ${message}`,
          timestampMs: 0,
          transcriptSource: 'system-event',
        },
      ],
      ruleChecks: [],
      modelJudge: {
        verdict: 'FAIL',
        feelsLikeRealReceptionist: false,
        notes: 'Model judge skipped due to scenario crash.',
        flags: [],
        modelUsed: HARNESS_MODELS.judge,
        skippedReason: message,
      },
      savedAppointment: null,
      createdAppointmentIds: [],
      whatsappLogs: [],
      emergencyDetected: false,
      maxGapMs: 0,
      errorMessage: message,
      bugs: [bug],
      startedAt: now,
      finishedAt: now,
    };
  }

  private async executeSingleScenario(
    run: RunSummary,
    scenario: ScenarioDefinition,
    roundNumber: number,
    abortSignal?: AbortSignal
  ): Promise<ScenarioRunResult> {
    const startedAt = new Date(this.nowFn()).toISOString();
    const startMs = this.nowFn();
    const bugs: BugRecord[] = [];

    // WhatsApp lifecycle suite (S15–S21) runs against isolated mocked-whatsapp-db
    if (scenario.category === 'whatsapp' && scenario.whatsappSubTest) {
      const waOutcome = runWhatsAppSubTest(run.runId, run.targetKey, scenario);
      const ruleChecks = runDeterministicRuleChecks({
        scenario,
        transcript: waOutcome.transcript,
        savedAppointment: waOutcome.savedAppointment,
        whatsappLogs: waOutcome.whatsappLogs,
        emergencyDetected: false,
        maxGapMs: 0,
        extraState: waOutcome.extraState,
      });

      const now = new Date(this.nowFn()).toISOString();
      for (const rc of ruleChecks) {
        if (!rc.passed) {
          bugs.push({
            runId: run.runId,
            scenarioId: scenario.id,
            scenarioCode: scenario.code,
            scenarioTitle: scenario.title,
            category: scenario.category,
            severity: rc.severity,
            source: 'rule-check',
            bugKey: `rule:${rc.ruleId}`,
            turn: rc.turn ?? 0,
            quote: rc.quote ?? rc.actual,
            expected: rc.expected,
            summary: rc.label,
            createdAt: now,
          });
        }
      }

      const stoppedByOwner = Boolean(abortSignal?.aborted);
      const passed = ruleChecks.every((r) => r.passed);
      return {
        runId: run.runId,
        roundNumber,
        scenarioId: scenario.id,
        scenarioCode: scenario.code,
        scenarioTitle: scenario.title,
        category: scenario.category,
        isGenerated: scenario.isGenerated,
        targetKey: run.targetKey,
        targetUrl: run.targetUrl,
        status: stoppedByOwner ? 'STOPPED' : passed ? 'PASS' : 'FAIL',
        stoppedByOwner,
        durationMs: Math.max(0, this.nowFn() - startMs),
        transportMode: 'mocked-whatsapp-db',
        transcriptSourceNote: stoppedByOwner
          ? 'stopped by owner — partial result saved.'
          : 'Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).',
        transcript: waOutcome.transcript,
        ruleChecks,
        modelJudge: {
          verdict: passed ? 'PASS' : 'FAIL',
          feelsLikeRealReceptionist: true,
          notes: 'Deterministic WhatsApp webhook & template rule verification completed.',
          flags: [],
          modelUsed: 'deterministic-rule-judge',
          skippedReason: 'WhatsApp webhook checks are deterministic DB assertions.',
        },
        savedAppointment: waOutcome.savedAppointment,
        createdAppointmentIds: waOutcome.createdAppointmentIds,
        whatsappLogs: waOutcome.whatsappLogs,
        emergencyDetected: false,
        maxGapMs: 0,
        bugs,
        startedAt,
        finishedAt: now,
      };
    }

    // Live WebSocket voice scenario, Exotel simulation mode, or SIP/RTP Linphone call
    const onLiveUpdate = (live: LiveCallState) => {
      this.liveCall = live;
      this.emit('live-call', live);
    };
    const callOutcome =
      run.targetKey === 'sip'
        ? await this.executeSipCallFn(scenario, {
            iceMode: run.sipIceMode ?? 'ice',
            onLiveUpdate,
            abortSignal,
          })
        : await this.executeVoiceCallFn(scenario, run.targetKey, {
            onLiveUpdate,
            abortSignal,
          });
    const sipTelemetry: SipCallTelemetry | undefined =
      'sipTelemetry' in callOutcome ? callOutcome.sipTelemetry : undefined;
    const exotelEvents = 'exotelEvents' in callOutcome ? callOutcome.exotelEvents : undefined;
    const stoppedByOwner = Boolean(callOutcome.stoppedByOwner || abortSignal?.aborted);

    const createdIds: string[] = [];
    if (callOutcome.savedAppointment?.appointmentId) {
      createdIds.push(callOutcome.savedAppointment.appointmentId);
      recordTrackedTestAppointment({
        appointmentId: callOutcome.savedAppointment.appointmentId,
        runId: run.runId,
        scenarioCode: scenario.code,
        targetKey: run.targetKey,
        patientName: callOutcome.savedAppointment.name,
        phone: callOutcome.savedAppointment.phone,
      });
    }

    // Persist mixed call audio WAV inside the run's report folder (7-day retention)
    let audioRelativePath: string | undefined;
    if (callOutcome.mixedWavBuffer && callOutcome.mixedWavBuffer.length > 44) {
      const folderName = `${makeReportDirName(run.startedAt)}_${run.runId.slice(0, 6)}`;
      const audioDir = path.join(REPORTS_ROOT, folderName, 'audio');
      fs.mkdirSync(audioDir, { recursive: true });
      const safeName = scenario.code.toLowerCase().replace(/[^a-z0-9-_]/g, '');
      const fileName = `scenario-${safeName}.wav`;
      fs.writeFileSync(path.join(audioDir, fileName), callOutcome.mixedWavBuffer);
      audioRelativePath = path.join(folderName, 'audio', fileName);
    }

    const now = new Date(this.nowFn()).toISOString();

    if (stoppedByOwner) {
      return {
        runId: run.runId,
        roundNumber,
        scenarioId: scenario.id,
        scenarioCode: scenario.code,
        scenarioTitle: scenario.title,
        category: scenario.category,
        isGenerated: scenario.isGenerated,
        targetKey: run.targetKey,
        targetLabel:
          run.targetKey === 'sip'
            ? `${TARGET_DISPLAY_LABELS.sip} (${(run.sipIceMode ?? 'ice') === 'ice' ? 'ICE' : 'plain'})`
            : TARGET_DISPLAY_LABELS[run.targetKey],
        targetUrl: run.targetUrl,
        status: 'STOPPED',
        stoppedByOwner: true,
        durationMs: Math.max(0, this.nowFn() - startMs),
        transportMode: callOutcome.transportMode,
        transcriptSourceNote: `stopped by owner — ${callOutcome.transcriptSourceNote}`,
        transcript: callOutcome.transcript,
        ruleChecks: [],
        modelJudge: {
          verdict: 'PASS',
          feelsLikeRealReceptionist: true,
          notes: 'stopped by owner — model judge skipped',
          flags: [],
          modelUsed: 'skipped (stopped by owner)',
          skippedReason: 'stopped by owner',
        },
        savedAppointment: callOutcome.savedAppointment,
        createdAppointmentIds: createdIds,
        whatsappLogs: callOutcome.whatsappLogs,
        emergencyDetected: callOutcome.emergencyDetected,
        maxGapMs: callOutcome.maxGapMs,
        hangupLatencyMs: callOutcome.hangupLatencyMs,
        errorMessage: callOutcome.errorMessage,
        audioRelativePath,
        exotelEvents,
        sipTelemetry,
        midCallFlags: callOutcome.midCallFlags,
        extractedFields: callOutcome.extractedFields,
        bugs: [],
        startedAt,
        finishedAt: now,
      };
    }

    if (callOutcome.transportMode === 'unreachable') {
      bugs.push({
        runId: run.runId,
        scenarioId: scenario.id,
        scenarioCode: scenario.code,
        scenarioTitle: scenario.title,
        category: scenario.category,
        severity: 'dead-air',
        source: 'transport',
        bugKey: `transport:unreachable:${run.targetKey}`,
        turn: 0,
        quote: callOutcome.errorMessage || `Could not connect to ${run.targetUrl}`,
        expected: `Reachable WebSocket endpoint at ${run.targetUrl}`,
        summary: `Endpoint unreachable: ${run.targetKey} (${run.targetUrl})`,
        createdAt: now,
      });

      return {
        runId: run.runId,
        roundNumber,
        scenarioId: scenario.id,
        scenarioCode: scenario.code,
        scenarioTitle: scenario.title,
        category: scenario.category,
        isGenerated: scenario.isGenerated,
        targetKey: run.targetKey,
        targetUrl: run.targetUrl,
        status: 'ERROR',
        durationMs: Math.max(0, this.nowFn() - startMs),
        transportMode: 'unreachable',
        transcriptSourceNote: callOutcome.transcriptSourceNote,
        transcript: callOutcome.transcript,
        ruleChecks: [],
        modelJudge: {
          verdict: 'FAIL',
          feelsLikeRealReceptionist: false,
          notes: 'Model judge skipped because the target WebSocket was unreachable.',
          flags: [],
          modelUsed: HARNESS_MODELS.judge,
          skippedReason: callOutcome.errorMessage,
        },
        savedAppointment: null,
        createdAppointmentIds: [],
        whatsappLogs: [],
        emergencyDetected: false,
        maxGapMs: 0,
        errorMessage: callOutcome.errorMessage,
        sipTelemetry,
        extractedFields: callOutcome.extractedFields,
        bugs,
        startedAt,
        finishedAt: now,
      };
    }

    const ruleChecks = runDeterministicRuleChecks({
      scenario,
      transcript: callOutcome.transcript,
      savedAppointment: callOutcome.savedAppointment,
      whatsappLogs: callOutcome.whatsappLogs,
      emergencyDetected: callOutcome.emergencyDetected,
      maxGapMs: callOutcome.maxGapMs,
      hangupLatencyMs: callOutcome.hangupLatencyMs,
      sipTelemetry,
    });

    for (const rc of ruleChecks) {
      if (!rc.passed) {
        bugs.push({
          runId: run.runId,
          scenarioId: scenario.id,
          scenarioCode: scenario.code,
          scenarioTitle: scenario.title,
          category: scenario.category,
          severity: rc.severity,
          source: 'rule-check',
          bugKey: `rule:${rc.ruleId}`,
          turn: rc.turn ?? 0,
          quote: rc.quote ?? rc.actual,
          expected: rc.expected,
          summary: rc.label,
          createdAt: now,
        });
      }
    }

    // Token-saving gate: run model judge ONLY when rule checks fail or call looks suspicious
    const judgeDecision = shouldRunModelJudge({
      ruleChecksPassed: ruleChecks.every((r) => r.passed),
      midCallFlagsCount: callOutcome.midCallFlags?.length ?? 0,
      agentTurnCount: callOutcome.transcript.filter((t) => t.speaker === 'agent').length,
      hasErrorMessage: Boolean(callOutcome.errorMessage),
      maxGapMs: callOutcome.maxGapMs,
      stoppedByOwner: false,
    });

    const modelJudge = judgeDecision.shouldRun
      ? await this.runModelJudgeFn(scenario, callOutcome.transcript, run.targetKey)
      : createSkippedModelJudgeOutput();

    for (const f of modelJudge.flags) {
      bugs.push({
        runId: run.runId,
        scenarioId: scenario.id,
        scenarioCode: scenario.code,
        scenarioTitle: scenario.title,
        category: scenario.category,
        severity: f.severity,
        source: 'model-judge',
        bugKey: `judge:${f.category}:${f.severity}`,
        turn: f.turn,
        quote: f.quote,
        expected: f.expected,
        summary: f.summary,
        createdAt: now,
      });
    }

    const allPassed = ruleChecks.every((r) => r.passed) && modelJudge.verdict === 'PASS' && bugs.length === 0;

    return {
      runId: run.runId,
      roundNumber,
      scenarioId: scenario.id,
      scenarioCode: scenario.code,
      scenarioTitle: scenario.title,
      category: scenario.category,
      isGenerated: scenario.isGenerated,
      targetKey: run.targetKey,
      targetLabel:
        run.targetKey === 'sip'
          ? `${TARGET_DISPLAY_LABELS.sip} (${(run.sipIceMode ?? 'ice') === 'ice' ? 'ICE' : 'plain'})`
          : TARGET_DISPLAY_LABELS[run.targetKey],
      targetUrl: run.targetUrl,
      status: allPassed ? 'PASS' : 'FAIL',
      durationMs: Math.max(0, this.nowFn() - startMs),
      transportMode: callOutcome.transportMode,
      transcriptSourceNote: callOutcome.transcriptSourceNote,
      transcript: callOutcome.transcript,
      ruleChecks,
      modelJudge,
      savedAppointment: callOutcome.savedAppointment,
      createdAppointmentIds: createdIds,
      whatsappLogs: callOutcome.whatsappLogs,
      emergencyDetected: callOutcome.emergencyDetected,
      maxGapMs: callOutcome.maxGapMs,
      hangupLatencyMs: callOutcome.hangupLatencyMs,
      errorMessage: callOutcome.errorMessage,
      audioRelativePath,
      exotelEvents,
      sipTelemetry,
      midCallFlags: callOutcome.midCallFlags,
      extractedFields: callOutcome.extractedFields,
      stoppedByOwner: false,
      bugs,
      startedAt,
      finishedAt: now,
    };
  }

  public async cleanTestData(): Promise<{
    deletedCount: number;
    deletedIds: string[];
    remoteCleanupStatus: string;
  }> {
    const tracked = getTrackedTestRecords();
    const ids = tracked.map((t) => t.appointmentId);
    let remoteCleanupStatus = 'No DEMO_API_BASE_URL configured; cleaned local tracked harness DB records only.';

    const remoteBase = process.env.DEMO_API_BASE_URL?.trim();
    if (remoteBase && ids.length > 0) {
      try {
        const parsed = new URL(remoteBase);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new Error('Invalid DEMO_API_BASE_URL protocol.');
        }
        const endpoint = new URL('/api/qa/clean-test-records', parsed).toString();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        const token = process.env.DEMO_API_TOKEN?.trim();
        if (token) headers.Authorization = `Bearer ${token}`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ appointmentIds: ids }),
        });
        remoteCleanupStatus = resp.ok
          ? `Remote cleanup API succeeded (${resp.status}) for ${ids.length} IDs.`
          : `Remote cleanup API returned HTTP ${resp.status}.`;
      } catch (err) {
        remoteCleanupStatus = `Remote cleanup skipped/failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }

    const { deletedAppointmentIds } = cleanTrackedTestRecordsLocal();
    this.broadcastState();
    return {
      deletedCount: deletedAppointmentIds.length,
      deletedIds: deletedAppointmentIds,
      remoteCleanupStatus,
    };
  }
}

export const harnessRunner = new HarnessRunner();
