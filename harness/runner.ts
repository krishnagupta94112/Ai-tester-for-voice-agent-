import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pruneOldCallAudio } from './audio';
import {
  ALL_CATEGORIES,
  HARNESS_MODELS,
  INTER_CALL_PAUSE_MS,
  RATE_LIMIT_PAUSE_MS,
  resolveAllowedTarget,
  SMOKE_SCENARIO_IDS,
  TARGET_DISPLAY_LABELS,
} from './config';
import {
  cleanTrackedTestRecordsLocal,
  getAllTimeTotals,
  getTrackedTestRecordCount,
  getTrackedTestRecords,
  insertRun,
  insertScenarioResult,
  recordTrackedTestAppointment,
  updateRun,
} from './db';
import { RateLimitQuotaError, runModelJudge } from './gemini';
import { makeReportDirName, REPORTS_ROOT, writeRunReportFiles } from './reporter';
import { runDeterministicRuleChecks } from './ruleJudge';
import { buildRoundScenarios } from './scenarios';
import type {
  BugRecord,
  LiveCallState,
  RunMode,
  RunnerStateSnapshot,
  RunSummary,
  ScenarioDefinition,
  ScenarioRunResult,
  SipCallTelemetry,
  SipIceMode,
  TargetKey,
  TestCategory,
} from './types';
import { executeSipCall } from './sipClient';
import { executeVoiceCall } from './voiceClient';
import { runWhatsAppSubTest } from './whatsappSim';

export interface StartRunOptions {
  mode: RunMode;
  targetKey?: TargetKey;
  sipIceMode?: SipIceMode;
  categories?: TestCategory[];
  generatedPerRound?: number;
  scenarioIds?: number[];
}

export class HarnessRunner extends EventEmitter {
  private status: RunnerStateSnapshot['status'] = 'idle';
  private activeRun: RunSummary | null = null;
  private activeResults: ScenarioRunResult[] = [];
  private stopRequested = false;
  private targetKey: TargetKey = 'voice';
  private sipIceMode: SipIceMode = 'ice';
  private categories: TestCategory[] = [...ALL_CATEGORIES];
  private generatedPerRound = 20;
  private roundNumber = 0;
  private currentScenarioCode: string | null = null;
  private currentScenarioTitle: string | null = null;
  private currentScenarioIndex = 0;
  private totalPlannedInRound = 0;
  private pauseReason: string | null = null;
  private resumeAt: string | null = null;
  private lastError: string | null = null;
  private liveCall: LiveCallState | null = null;
  private runningPromise: Promise<RunSummary | null> | null = null;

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
      allTimeTotal: allTime.total,
      allTimePassed: allTime.passed,
      allTimeFailed: allTime.failed,
      startedAt: this.activeRun?.startedAt ?? null,
      elapsedMs: this.activeRun ? Date.now() - startedMs : 0,
      pauseReason: this.pauseReason,
      resumeAt: this.resumeAt,
      trackedTestRecordCount: getTrackedTestRecordCount(),
      lastError: this.lastError,
      stopRequested: this.stopRequested,
      liveCall: this.liveCall,
    };
  }

  private broadcastState(): void {
    this.emit('state', this.getSnapshot());
  }

  public requestStop(): RunnerStateSnapshot {
    if (this.status === 'running' || this.status === 'paused-quota') {
      this.stopRequested = true;
      this.status = 'stopping';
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

  public start(options: StartRunOptions): { runId: string; snapshot: RunnerStateSnapshot } {
    if (this.status === 'running' || this.status === 'stopping' || this.status === 'paused-quota') {
      throw new Error('A test run is already active. Wait for it to finish or click Stop now.');
    }

    const targetKey = options.targetKey ?? this.targetKey;
    const sipIceMode: SipIceMode = options.sipIceMode === 'plain' ? 'plain' : 'ice';
    const targetCfg = resolveAllowedTarget(targetKey, { exotelSimulationMode: true });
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
    this.pauseReason = null;
    this.resumeAt = null;
    this.lastError = null;
    this.roundNumber = 0;
    this.activeResults = [];

    const runId = `run-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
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

    const run: RunSummary = {
      runId,
      mode: options.mode,
      targetKey,
      targetUrl: targetCfg.url,
      sipIceMode: targetKey === 'sip' ? sipIceMode : undefined,
      categories,
      generatedPerRound,
      roundsCompleted: 0,
      totalScenarios: 0,
      passed: 0,
      failed: 0,
      errored: 0,
      status: 'running',
      startedAt: new Date().toISOString(),
      durationMs: 0,
      modelsUsed: { ...HARNESS_MODELS },
      limitations,
    };

    this.activeRun = run;
    this.status = 'running';
    pruneOldCallAudio(REPORTS_ROOT);
    insertRun(run);
    this.broadcastState();

    this.runningPromise = this.executeLoop(run, options).finally(() => {
      this.runningPromise = null;
    });

    return { runId, snapshot: this.getSnapshot() };
  }

  private async executeLoop(run: RunSummary, options: StartRunOptions): Promise<RunSummary> {
    const startMs = Date.now();
    try {
      while (!this.stopRequested) {
        this.roundNumber += 1;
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
        this.currentScenarioIndex = 0;
        this.broadcastState();

        if (roundScenarios.length === 0) {
          this.lastError = 'No scenarios matched the selected categories or IDs.';
          break;
        }

        for (let idx = 0; idx < roundScenarios.length; idx += 1) {
          if (this.stopRequested) break;
          const scenario = roundScenarios[idx];
          this.currentScenarioIndex = idx + 1;
          this.currentScenarioCode = scenario.code;
          this.currentScenarioTitle = scenario.title;
          this.broadcastState();

          try {
            const result = await this.executeSingleScenario(run, scenario, this.roundNumber);
            this.recordResult(run, result);
          } catch (err) {
            if (err instanceof RateLimitQuotaError) {
              if (options.mode === 'continuous') {
                await this.pauseForQuota(run, err.message);
                if (!this.stopRequested) {
                  // Retry once after cooldown
                  idx -= 1;
                }
                continue;
              } else {
                // Non-continuous: stop batch cleanly and produce partial report
                this.pauseReason = err.message;
                this.resumeAt = new Date(Date.now() + RATE_LIMIT_PAUSE_MS).toISOString();
                run.status = 'paused-quota';
                run.limitations.push(`Stopped early due to rate limit: ${err.message}`);
                this.stopRequested = true;
                break;
              }
            }
            // Isolate crashed scenario and continue to next
            const errResult = this.buildErrorResult(run, scenario, this.roundNumber, err);
            this.recordResult(run, errResult);
          }

          if (!this.stopRequested && idx < roundScenarios.length - 1) {
            await new Promise((r) => setTimeout(r, INTER_CALL_PAUSE_MS));
          }
        }

        run.roundsCompleted = this.roundNumber;
        run.durationMs = Date.now() - startMs;
        run.reportDir = writeRunReportFiles(run, this.activeResults);
        updateRun(run);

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
      run.finishedAt = new Date().toISOString();
      run.durationMs = Date.now() - startMs;
      run.reportDir = writeRunReportFiles(run, this.activeResults);
      updateRun(run);

      this.status = 'idle';
      this.currentScenarioCode = null;
      this.currentScenarioTitle = null;
      this.liveCall = null;
      this.stopRequested = false;
      this.broadcastState();
      this.emit('run-finished', run);
    }

    return run;
  }

  private async pauseForQuota(run: RunSummary, message: string): Promise<void> {
    this.status = 'paused-quota';
    this.pauseReason = message;
    const resumeTime = Date.now() + RATE_LIMIT_PAUSE_MS;
    this.resumeAt = new Date(resumeTime).toISOString();
    run.status = 'paused-quota';
    updateRun(run);
    this.broadcastState();

    while (!this.stopRequested && Date.now() < resumeTime) {
      await new Promise((r) => setTimeout(r, 1000));
    }

    this.pauseReason = null;
    this.resumeAt = null;
    if (!this.stopRequested) {
      this.status = 'running';
      run.status = 'running';
      updateRun(run);
      this.broadcastState();
    }
  }

  private recordResult(run: RunSummary, result: ScenarioRunResult): void {
    result.id = insertScenarioResult(result);
    this.activeResults.push(result);
    run.totalScenarios += 1;
    if (result.status === 'PASS') run.passed += 1;
    else if (result.status === 'FAIL') run.failed += 1;
    else run.errored += 1;
    run.durationMs = Date.now() - new Date(run.startedAt).getTime();
    updateRun(run);
    this.emit('result', result);
    this.broadcastState();
  }

  private buildErrorResult(
    run: RunSummary,
    scenario: ScenarioDefinition,
    roundNumber: number,
    err: unknown
  ): ScenarioRunResult {
    const now = new Date().toISOString();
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
    roundNumber: number
  ): Promise<ScenarioRunResult> {
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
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

      const now = new Date().toISOString();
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
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - startMs,
        transportMode: 'mocked-whatsapp-db',
        transcriptSourceNote:
          'Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).',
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
        ? await executeSipCall(scenario, {
            iceMode: run.sipIceMode ?? 'ice',
            onLiveUpdate,
          })
        : await executeVoiceCall(scenario, run.targetKey, {
            onLiveUpdate,
          });
    const sipTelemetry: SipCallTelemetry | undefined =
      'sipTelemetry' in callOutcome ? callOutcome.sipTelemetry : undefined;
    const exotelEvents = 'exotelEvents' in callOutcome ? callOutcome.exotelEvents : undefined;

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

    const now = new Date().toISOString();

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
        durationMs: Date.now() - startMs,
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

    const modelJudge = await runModelJudge(scenario, callOutcome.transcript, run.targetKey);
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
      durationMs: Date.now() - startMs,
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
