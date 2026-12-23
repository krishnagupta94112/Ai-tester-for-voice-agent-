import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { getLiveDailySessionCap } from './config';
import type {
  BugRecord,
  LiveSessionQuotaStatus,
  PersistedRunnerState,
  RecurringBugAggregate,
  RunnerStatus,
  RunSummary,
  SavedAppointmentRecord,
  ScenarioRunResult,
  SipIceMode,
  TargetKey,
  TestCategory,
  WhatsAppMessageLog,
} from './types';

let dbInstance: DatabaseSync | null = null;
let dbFilePath = '';

export function getDbPath(): string {
  const configured = process.env.HARNESS_DB_PATH?.trim() || './data/harness.sqlite';
  return path.resolve(configured);
}

export function getDb(): DatabaseSync {
  if (dbInstance) {
    return dbInstance;
  }
  const targetPath = getDbPath();
  dbFilePath = targetPath;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  dbInstance = db;
  return db;
}

export function closeDbForTests(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

export function getDbLocation(): string {
  return dbFilePath || getDbPath();
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      passcode_hash TEXT NOT NULL,
      passcode_salt TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      target_key TEXT NOT NULL,
      target_url TEXT NOT NULL,
      categories_json TEXT NOT NULL,
      generated_per_round INTEGER NOT NULL,
      rounds_completed INTEGER NOT NULL,
      total_scenarios INTEGER NOT NULL,
      passed INTEGER NOT NULL,
      failed INTEGER NOT NULL,
      errored INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER NOT NULL,
      report_dir TEXT,
      models_json TEXT NOT NULL,
      limitations_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scenario_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      round_number INTEGER NOT NULL,
      scenario_id INTEGER NOT NULL,
      scenario_code TEXT NOT NULL,
      scenario_title TEXT NOT NULL,
      category TEXT NOT NULL,
      is_generated INTEGER NOT NULL,
      target_key TEXT NOT NULL,
      target_url TEXT NOT NULL,
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      transport_mode TEXT NOT NULL,
      transcript_source_note TEXT NOT NULL,
      transcript_json TEXT NOT NULL,
      rule_checks_json TEXT NOT NULL,
      model_judge_json TEXT NOT NULL,
      saved_appointment_json TEXT,
      created_appointment_ids_json TEXT NOT NULL,
      whatsapp_logs_json TEXT NOT NULL,
      emergency_detected INTEGER NOT NULL,
      max_gap_ms INTEGER NOT NULL,
      hangup_latency_ms INTEGER,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS bug_occurrences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      scenario_id INTEGER NOT NULL,
      scenario_code TEXT NOT NULL,
      scenario_title TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      source TEXT NOT NULL,
      bug_key TEXT NOT NULL,
      turn INTEGER NOT NULL,
      quote TEXT NOT NULL,
      expected TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tracked_test_records (
      appointment_id TEXT PRIMARY KEY,
      run_id TEXT,
      scenario_code TEXT,
      target_key TEXT NOT NULL,
      patient_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      call_log_ref TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mock_appointments (
      appointment_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      age INTEGER NOT NULL,
      phone TEXT NOT NULL,
      doctor_code TEXT NOT NULL,
      doctor_name TEXT NOT NULL,
      date_iso TEXT NOT NULL,
      time_24 TEXT NOT NULL,
      status TEXT NOT NULL,
      cancelled_via TEXT,
      patient_confirmed INTEGER NOT NULL DEFAULT 0,
      needs_reschedule INTEGER NOT NULL DEFAULT 0,
      emergency_detected INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_test_record INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS mock_whatsapp_messages (
      id TEXT PRIMARY KEY,
      appointment_id TEXT,
      phone TEXT NOT NULL,
      type TEXT NOT NULL,
      template_text TEXT NOT NULL,
      scheduled_for TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      mode TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mock_opt_outs (
      phone TEXT PRIMARY KEY,
      opted_out_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mock_coupons (
      code TEXT PRIMARY KEY,
      appointment_id TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      redeemed INTEGER NOT NULL DEFAULT 0,
      redeemed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mock_holidays (
      date_iso TEXT PRIMARY KEY,
      label TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mock_doctor_leave (
      doctor_code TEXT NOT NULL,
      date_iso TEXT NOT NULL,
      PRIMARY KEY (doctor_code, date_iso)
    );
  `);

  // Safe additive migrations for existing SQLite databases
  const cols = db.prepare('PRAGMA table_info(scenario_results)').all() as { name: string }[];
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('audio_path')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN audio_path TEXT;');
  }
  if (!names.has('exotel_events_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN exotel_events_json TEXT;');
  }
  if (!names.has('mid_call_flags_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN mid_call_flags_json TEXT;');
  }
  if (!names.has('sip_telemetry_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN sip_telemetry_json TEXT;');
  }
  if (!names.has('extracted_fields_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN extracted_fields_json TEXT;');
  }
  if (!names.has('stopped_by_owner')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN stopped_by_owner INTEGER NOT NULL DEFAULT 0;');
  }
  if (!names.has('script_id')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN script_id TEXT;');
  }
  if (!names.has('director_script_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN director_script_json TEXT;');
  }
  if (!names.has('patient_deviation')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN patient_deviation INTEGER NOT NULL DEFAULT 0;');
  }
  if (!names.has('patient_deviations_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN patient_deviations_json TEXT;');
  }
  if (!names.has('speech_misheard')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN speech_misheard INTEGER NOT NULL DEFAULT 0;');
  }
  if (!names.has('speech_misheard_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN speech_misheard_json TEXT;');
  }
  if (!names.has('patient_session_lost')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN patient_session_lost INTEGER NOT NULL DEFAULT 0;');
  }
  if (!names.has('agent_session_id')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN agent_session_id TEXT;');
  }
  if (!names.has('audio_sample_rates_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN audio_sample_rates_json TEXT;');
  }
  if (!names.has('judge_rule_conflict')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN judge_rule_conflict INTEGER NOT NULL DEFAULT 0;');
  }
  if (!names.has('agent_captured_details_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN agent_captured_details_json TEXT;');
  }
  if (!names.has('audio_timing_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN audio_timing_json TEXT;');
  }
  if (!names.has('transport_close_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN transport_close_json TEXT;');
  }
  if (!names.has('spoken_appointment_id')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN spoken_appointment_id TEXT;');
  }
  if (!names.has('booking_verification_json')) {
    db.exec('ALTER TABLE scenario_results ADD COLUMN booking_verification_json TEXT;');
  }

  const runCols = db.prepare('PRAGMA table_info(runs)').all() as { name: string }[];
  const runNames = new Set(runCols.map((c) => c.name));
  if (!runNames.has('sip_ice_mode')) {
    db.exec('ALTER TABLE runs ADD COLUMN sip_ice_mode TEXT;');
  }
  if (!runNames.has('stopped_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN stopped_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!runNames.has('model_calls_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN model_calls_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!runNames.has('deviation_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN deviation_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!runNames.has('misheard_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN misheard_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!runNames.has('session_lost_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN session_lost_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!runNames.has('script_requests_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN script_requests_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!runNames.has('judge_requests_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN judge_requests_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!runNames.has('live_sessions_count')) {
    db.exec('ALTER TABLE runs ADD COLUMN live_sessions_count INTEGER NOT NULL DEFAULT 0;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS live_session_usage (
      day_utc TEXT PRIMARY KEY,
      sessions_used INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS runner_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      is_on INTEGER NOT NULL DEFAULT 0,
      run_id TEXT,
      target_key TEXT NOT NULL DEFAULT 'voice',
      sip_ice_mode TEXT NOT NULL DEFAULT 'ice',
      categories_json TEXT NOT NULL,
      generated_per_round INTEGER NOT NULL DEFAULT 20,
      round_number INTEGER NOT NULL DEFAULT 0,
      next_scenario_index INTEGER NOT NULL DEFAULT 0,
      model_calls_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'idle',
      resume_at TEXT,
      pause_reason TEXT,
      updated_at TEXT NOT NULL
    );
  `);
}

// ---------- Auth helpers (scrypt hashed passcode + hashed session tokens) ----------

export function hashPasscode(passcode: string, existingSalt?: string): { hash: string; salt: string } {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return { hash: derived, salt };
}

export function verifyPasscodeHash(passcode: string, expectedHash: string, salt: string): boolean {
  const { hash } = hashPasscode(passcode, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function hasClaimedPasscode(): boolean {
  const db = getDb();
  const row = db.prepare('SELECT id FROM auth_config WHERE id = 1').get() as { id: number } | undefined;
  return Boolean(row);
}

export function claimInitialPasscode(passcode: string): boolean {
  const db = getDb();
  if (hasClaimedPasscode()) return false;
  const { hash, salt } = hashPasscode(passcode);
  const now = new Date().toISOString();
  const result = db
    .prepare(
      'INSERT OR IGNORE INTO auth_config (id, passcode_hash, passcode_salt, updated_at) VALUES (1, ?, ?, ?)'
    )
    .run(hash, salt, now);
  return result.changes > 0;
}

export function verifyStoredPasscode(passcode: string): boolean {
  const db = getDb();
  const row = db
    .prepare('SELECT passcode_hash, passcode_salt FROM auth_config WHERE id = 1')
    .get() as { passcode_hash: string; passcode_salt: string } | undefined;
  if (!row) return false;
  return verifyPasscodeHash(passcode, row.passcode_hash, row.passcode_salt);
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createSessionToken(ttlHours = 24): string {
  const db = getDb();
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const exp = new Date(now.getTime() + ttlHours * 3600 * 1000);
  db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)').run(
    hashToken(token),
    now.toISOString(),
    exp.toISOString()
  );
  return token;
}

export function verifySessionToken(token: string): boolean {
  if (!token) return false;
  const db = getDb();
  const row = db
    .prepare('SELECT expires_at FROM sessions WHERE token_hash = ?')
    .get(hashToken(token)) as { expires_at: string } | undefined;
  if (!row) return false;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    return false;
  }
  return true;
}

export function revokeSessionToken(token: string): void {
  if (!token) return;
  const db = getDb();
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

// ---------- Runs & Scenario Results ----------

export function insertRun(run: RunSummary): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO runs (
      run_id, mode, target_key, target_url, categories_json,
      generated_per_round, rounds_completed, total_scenarios,
      passed, failed, errored, status, started_at, finished_at,
      duration_ms, report_dir, models_json, limitations_json, sip_ice_mode,
      stopped_count, model_calls_count, deviation_count, misheard_count, session_lost_count,
      script_requests_count, judge_requests_count, live_sessions_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    run.runId,
    run.mode,
    run.targetKey,
    run.targetUrl,
    JSON.stringify(run.categories),
    run.generatedPerRound,
    run.roundsCompleted,
    run.totalScenarios,
    run.passed,
    run.failed,
    run.errored,
    run.status,
    run.startedAt,
    run.finishedAt ?? null,
    run.durationMs,
    run.reportDir ?? null,
    JSON.stringify(run.modelsUsed),
    JSON.stringify(run.limitations),
    run.sipIceMode ?? null,
    run.stoppedCount ?? 0,
    run.modelCallsCount ?? 0,
    run.deviationCount ?? 0,
    run.misheardCount ?? 0,
    run.sessionLostCount ?? 0,
    run.roleCounters?.scriptRequests ?? 0,
    run.roleCounters?.judgeRequests ?? 0,
    run.roleCounters?.liveSessions ?? 0
  );
}

export function updateRun(run: RunSummary): void {
  const db = getDb();
  db.prepare(`
    UPDATE runs SET
      rounds_completed = ?,
      total_scenarios = ?,
      passed = ?,
      failed = ?,
      errored = ?,
      stopped_count = ?,
      model_calls_count = ?,
      deviation_count = ?,
      misheard_count = ?,
      session_lost_count = ?,
      script_requests_count = ?,
      judge_requests_count = ?,
      live_sessions_count = ?,
      status = ?,
      finished_at = ?,
      duration_ms = ?,
      report_dir = ?,
      limitations_json = ?
    WHERE run_id = ?
  `).run(
    run.roundsCompleted,
    run.totalScenarios,
    run.passed,
    run.failed,
    run.errored,
    run.stoppedCount ?? 0,
    run.modelCallsCount ?? 0,
    run.deviationCount ?? 0,
    run.misheardCount ?? 0,
    run.sessionLostCount ?? 0,
    run.roleCounters?.scriptRequests ?? 0,
    run.roleCounters?.judgeRequests ?? 0,
    run.roleCounters?.liveSessions ?? 0,
    run.status,
    run.finishedAt ?? null,
    run.durationMs,
    run.reportDir ?? null,
    JSON.stringify(run.limitations),
    run.runId
  );
}

export function insertScenarioResult(result: ScenarioRunResult): number {
  const db = getDb();
  const res = db
    .prepare(`
      INSERT INTO scenario_results (
        run_id, round_number, scenario_id, scenario_code, scenario_title,
        category, is_generated, target_key, target_url, status,
        duration_ms, transport_mode, transcript_source_note,
        transcript_json, rule_checks_json, model_judge_json,
        saved_appointment_json, created_appointment_ids_json,
        whatsapp_logs_json, emergency_detected, max_gap_ms,
        hangup_latency_ms, error_message, started_at, finished_at,
        audio_path, exotel_events_json, mid_call_flags_json, sip_telemetry_json,
        extracted_fields_json, stopped_by_owner,
        script_id, director_script_json, patient_deviation, patient_deviations_json,
        speech_misheard, speech_misheard_json, patient_session_lost,
        agent_session_id, audio_sample_rates_json, judge_rule_conflict, agent_captured_details_json,
        audio_timing_json, transport_close_json, spoken_appointment_id, booking_verification_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      result.runId,
      result.roundNumber,
      result.scenarioId,
      result.scenarioCode,
      result.scenarioTitle,
      result.category,
      result.isGenerated ? 1 : 0,
      result.targetKey,
      result.targetUrl,
      result.status,
      result.durationMs,
      result.transportMode,
      result.transcriptSourceNote,
      JSON.stringify(result.transcript),
      JSON.stringify(result.ruleChecks),
      JSON.stringify(result.modelJudge),
      result.savedAppointment ? JSON.stringify(result.savedAppointment) : null,
      JSON.stringify(result.createdAppointmentIds),
      JSON.stringify(result.whatsappLogs),
      result.emergencyDetected ? 1 : 0,
      result.maxGapMs,
      result.hangupLatencyMs ?? null,
      result.errorMessage ?? null,
      result.startedAt,
      result.finishedAt,
      result.audioRelativePath ?? null,
      result.exotelEvents ? JSON.stringify(result.exotelEvents) : null,
      result.midCallFlags ? JSON.stringify(result.midCallFlags) : null,
      result.sipTelemetry ? JSON.stringify(result.sipTelemetry) : null,
      result.extractedFields ? JSON.stringify(result.extractedFields) : null,
      result.stoppedByOwner ? 1 : 0,
      result.scriptId ?? null,
      result.directorScript ? JSON.stringify(result.directorScript) : null,
      result.patientDeviation ? 1 : 0,
      result.patientDeviations ? JSON.stringify(result.patientDeviations) : null,
      result.speechMisheard ? 1 : 0,
      result.speechMisheardItems ? JSON.stringify(result.speechMisheardItems) : null,
      result.patientSessionLost ? 1 : 0,
      result.agentSessionId ?? null,
      result.audioSampleRates ? JSON.stringify(result.audioSampleRates) : null,
      result.judgeRuleConflict ? 1 : 0,
      result.agentCapturedDetails ? JSON.stringify(result.agentCapturedDetails) : null,
      result.audioTimingMetrics ? JSON.stringify(result.audioTimingMetrics) : null,
      result.transportCloseInfo ? JSON.stringify(result.transportCloseInfo) : null,
      result.spokenAppointmentId ?? null,
      result.bookingVerification ? JSON.stringify(result.bookingVerification) : null
    );

  const bugStmt = db.prepare(`
    INSERT INTO bug_occurrences (
      run_id, scenario_id, scenario_code, scenario_title, category,
      severity, source, bug_key, turn, quote, expected, summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const bug of result.bugs) {
    bugStmt.run(
      bug.runId,
      bug.scenarioId,
      bug.scenarioCode,
      bug.scenarioTitle,
      bug.category,
      bug.severity,
      bug.source,
      bug.bugKey,
      bug.turn,
      bug.quote,
      bug.expected,
      bug.summary,
      bug.createdAt
    );
  }

  return Number(res.lastInsertRowid);
}

function mapRunRow(row: Record<string, unknown>): RunSummary {
  return {
    runId: String(row.run_id),
    mode: row.mode as RunSummary['mode'],
    targetKey: row.target_key as RunSummary['targetKey'],
    targetUrl: String(row.target_url),
    sipIceMode: row.sip_ice_mode ? (String(row.sip_ice_mode) as RunSummary['sipIceMode']) : undefined,
    categories: JSON.parse(String(row.categories_json)) as TestCategory[],
    generatedPerRound: Number(row.generated_per_round),
    roundsCompleted: Number(row.rounds_completed),
    totalScenarios: Number(row.total_scenarios),
    passed: Number(row.passed),
    failed: Number(row.failed),
    errored: Number(row.errored),
    stoppedCount: Number(row.stopped_count ?? 0),
    modelCallsCount: Number(row.model_calls_count ?? 0),
    roleCounters: {
      scriptRequests: Number(row.script_requests_count ?? 0),
      judgeRequests: Number(row.judge_requests_count ?? 0),
      liveSessions: Number(row.live_sessions_count ?? 0),
    },
    deviationCount: Number(row.deviation_count ?? 0),
    misheardCount: Number(row.misheard_count ?? 0),
    sessionLostCount: Number(row.session_lost_count ?? 0),
    status: row.status as RunSummary['status'],
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : undefined,
    durationMs: Number(row.duration_ms),
    reportDir: row.report_dir ? String(row.report_dir) : undefined,
    modelsUsed: JSON.parse(String(row.models_json)) as RunSummary['modelsUsed'],
    limitations: JSON.parse(String(row.limitations_json)) as string[],
  };
}

export function listRuns(limit = 50): RunSummary[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?')
    .all(limit) as Record<string, unknown>[];
  return rows.map(mapRunRow);
}

export function getRunById(runId: string): RunSummary | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapRunRow(row) : null;
}

function mapScenarioResultRow(row: Record<string, unknown>): ScenarioRunResult {
  return {
    id: Number(row.id),
    runId: String(row.run_id),
    roundNumber: Number(row.round_number),
    scenarioId: Number(row.scenario_id),
    scenarioCode: String(row.scenario_code),
    scenarioTitle: String(row.scenario_title),
    category: row.category as TestCategory,
    isGenerated: Number(row.is_generated) === 1,
    targetKey: row.target_key as ScenarioRunResult['targetKey'],
    targetUrl: String(row.target_url),
    status: row.status as ScenarioRunResult['status'],
    durationMs: Number(row.duration_ms),
    transportMode: row.transport_mode as ScenarioRunResult['transportMode'],
    transcriptSourceNote: String(row.transcript_source_note),
    transcript: JSON.parse(String(row.transcript_json)),
    ruleChecks: JSON.parse(String(row.rule_checks_json)),
    modelJudge: JSON.parse(String(row.model_judge_json)),
    savedAppointment: row.saved_appointment_json
      ? JSON.parse(String(row.saved_appointment_json))
      : null,
    createdAppointmentIds: JSON.parse(String(row.created_appointment_ids_json)),
    whatsappLogs: JSON.parse(String(row.whatsapp_logs_json)),
    emergencyDetected: Number(row.emergency_detected) === 1,
    maxGapMs: Number(row.max_gap_ms),
    hangupLatencyMs: row.hangup_latency_ms === null ? undefined : Number(row.hangup_latency_ms),
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    audioRelativePath: row.audio_path ? String(row.audio_path) : undefined,
    exotelEvents: row.exotel_events_json ? JSON.parse(String(row.exotel_events_json)) : undefined,
    sipTelemetry: row.sip_telemetry_json ? JSON.parse(String(row.sip_telemetry_json)) : undefined,
    midCallFlags: row.mid_call_flags_json ? JSON.parse(String(row.mid_call_flags_json)) : undefined,
    extractedFields: row.extracted_fields_json ? JSON.parse(String(row.extracted_fields_json)) : undefined,
    stoppedByOwner: Number(row.stopped_by_owner ?? 0) === 1,
    scriptId: row.script_id ? String(row.script_id) : undefined,
    directorScript: row.director_script_json ? JSON.parse(String(row.director_script_json)) : undefined,
    patientDeviation: Number(row.patient_deviation ?? 0) === 1,
    patientDeviations: row.patient_deviations_json ? JSON.parse(String(row.patient_deviations_json)) : [],
    speechMisheard: Number(row.speech_misheard ?? 0) === 1,
    speechMisheardItems: row.speech_misheard_json ? JSON.parse(String(row.speech_misheard_json)) : [],
    patientSessionLost: Number(row.patient_session_lost ?? 0) === 1,
    agentSessionId: row.agent_session_id ? String(row.agent_session_id) : undefined,
    audioSampleRates: row.audio_sample_rates_json
      ? JSON.parse(String(row.audio_sample_rates_json))
      : undefined,
    judgeRuleConflict: Number(row.judge_rule_conflict ?? 0) === 1,
    agentCapturedDetails: row.agent_captured_details_json
      ? JSON.parse(String(row.agent_captured_details_json))
      : undefined,
    audioTimingMetrics: row.audio_timing_json
      ? JSON.parse(String(row.audio_timing_json))
      : undefined,
    transportCloseInfo: row.transport_close_json
      ? JSON.parse(String(row.transport_close_json))
      : undefined,
    spokenAppointmentId: row.spoken_appointment_id
      ? String(row.spoken_appointment_id)
      : undefined,
    bookingVerification: row.booking_verification_json
      ? JSON.parse(String(row.booking_verification_json))
      : undefined,
    targetLabel:
      row.target_key === 'exotel'
        ? 'Exotel simulation'
        : row.target_key === 'demo'
          ? 'Demo (/ws/demo)'
          : row.target_key === 'voice'
            ? 'Main setup (/ws/voice)'
            : 'SIP call',
    bugs: [],
    startedAt: String(row.started_at),
    finishedAt: String(row.finished_at),
  };
}

export function updateScenarioAudioPath(resultId: number, audioRelativePath: string): void {
  const db = getDb();
  db.prepare('UPDATE scenario_results SET audio_path = ? WHERE id = ?').run(
    audioRelativePath,
    resultId
  );
}

export function getAllTimeTotals(): { total: number; passed: number; failed: number } {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status = 'PASS' THEN 1 ELSE 0 END) as passed,
         SUM(CASE WHEN status IN ('FAIL', 'ERROR') AND COALESCE(patient_session_lost, 0) = 0 THEN 1 ELSE 0 END) as failed
       FROM scenario_results`
    )
    .get() as { total: number; passed: number | null; failed: number | null };
  return {
    total: Number(row.total || 0),
    passed: Number(row.passed || 0),
    failed: Number(row.failed || 0),
  };
}

export function getAllTimeQualityTagCounts(): {
  deviations: number;
  misheard: number;
  sessionLost: number;
} {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN COALESCE(patient_deviation, 0) = 1 THEN 1 ELSE 0 END) as deviations,
         SUM(CASE WHEN COALESCE(speech_misheard, 0) = 1 THEN 1 ELSE 0 END) as misheard,
         SUM(CASE WHEN COALESCE(patient_session_lost, 0) = 1 THEN 1 ELSE 0 END) as session_lost
       FROM scenario_results`
    )
    .get() as {
    deviations: number | null;
    misheard: number | null;
    session_lost: number | null;
  };
  return {
    deviations: Number(row.deviations || 0),
    misheard: Number(row.misheard || 0),
    sessionLost: Number(row.session_lost || 0),
  };
}

export function getCurrentDayUtc(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function getLiveSessionUsageToday(dayUtc = getCurrentDayUtc()): number {
  const db = getDb();
  const row = db
    .prepare('SELECT sessions_used FROM live_session_usage WHERE day_utc = ?')
    .get(dayUtc) as { sessions_used: number } | undefined;
  return Number(row?.sessions_used || 0);
}

export function incrementLiveSessionUsage(dayUtc = getCurrentDayUtc()): number {
  const db = getDb();
  db.prepare(
    `INSERT INTO live_session_usage (day_utc, sessions_used) VALUES (?, 1)
     ON CONFLICT(day_utc) DO UPDATE SET sessions_used = sessions_used + 1`
  ).run(dayUtc);
  return getLiveSessionUsageToday(dayUtc);
}

export function getLiveSessionQuotaStatus(
  dayUtc = getCurrentDayUtc(),
  capOverride?: number | null
): LiveSessionQuotaStatus {
  const dailyCap = capOverride !== undefined ? capOverride : getLiveDailySessionCap();
  const sessionsUsedToday = getLiveSessionUsageToday(dayUtc);
  if (dailyCap === null) {
    return {
      dayUtc,
      sessionsUsedToday,
      dailyCap: null,
      remaining: null,
      capReached: false,
    };
  }
  const remaining = Math.max(0, dailyCap - sessionsUsedToday);
  return {
    dayUtc,
    sessionsUsedToday,
    dailyCap,
    remaining,
    capReached: sessionsUsedToday >= dailyCap,
  };
}

export function listResultsByRun(runId: string): ScenarioRunResult[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM scenario_results WHERE run_id = ? ORDER BY id ASC')
    .all(runId) as Record<string, unknown>[];
  const results = rows.map(mapScenarioResultRow);
  const bugsByScenario = new Map<string, BugRecord[]>();
  const bugRows = db
    .prepare('SELECT * FROM bug_occurrences WHERE run_id = ? ORDER BY id ASC')
    .all(runId) as Record<string, unknown>[];
  for (const b of bugRows) {
    const key = `${b.scenario_code}`;
    const list = bugsByScenario.get(key) || [];
    list.push(mapBugRow(b));
    bugsByScenario.set(key, list);
  }
  return results.map((r) => ({ ...r, bugs: bugsByScenario.get(r.scenarioCode) || [] }));
}

export function listAllResultsForExport(runId?: string): ScenarioRunResult[] {
  const db = getDb();
  const rows = (
    runId
      ? db.prepare('SELECT * FROM scenario_results WHERE run_id = ? ORDER BY id ASC').all(runId)
      : db.prepare('SELECT * FROM scenario_results ORDER BY started_at ASC, id ASC').all()
  ) as Record<string, unknown>[];
  const results = rows.map(mapScenarioResultRow);
  const bugsByKey = new Map<string, BugRecord[]>();
  const bugRows = (
    runId
      ? db.prepare('SELECT * FROM bug_occurrences WHERE run_id = ? ORDER BY id ASC').all(runId)
      : db.prepare('SELECT * FROM bug_occurrences ORDER BY id ASC').all()
  ) as Record<string, unknown>[];
  for (const b of bugRows) {
    const key = `${b.run_id}:${b.scenario_code}`;
    const list = bugsByKey.get(key) || [];
    list.push(mapBugRow(b));
    bugsByKey.set(key, list);
  }
  return results.map((r) => ({ ...r, bugs: bugsByKey.get(`${r.runId}:${r.scenarioCode}`) || [] }));
}

export function savePersistedRunnerState(state: PersistedRunnerState): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO runner_state (
      id, is_on, run_id, target_key, sip_ice_mode, categories_json,
      generated_per_round, round_number, next_scenario_index,
      model_calls_count, status, resume_at, pause_reason, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      is_on = excluded.is_on,
      run_id = excluded.run_id,
      target_key = excluded.target_key,
      sip_ice_mode = excluded.sip_ice_mode,
      categories_json = excluded.categories_json,
      generated_per_round = excluded.generated_per_round,
      round_number = excluded.round_number,
      next_scenario_index = excluded.next_scenario_index,
      model_calls_count = excluded.model_calls_count,
      status = excluded.status,
      resume_at = excluded.resume_at,
      pause_reason = excluded.pause_reason,
      updated_at = excluded.updated_at
  `).run(
    state.isOn ? 1 : 0,
    state.runId,
    state.targetKey,
    state.sipIceMode,
    JSON.stringify(state.categories),
    state.generatedPerRound,
    state.roundNumber,
    state.nextScenarioIndex,
    state.modelCallsCount,
    state.status,
    state.resumeAt,
    state.pauseReason,
    state.updatedAt
  );
}

export function loadPersistedRunnerState(): PersistedRunnerState | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM runner_state WHERE id = 1').get() as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    isOn: Number(row.is_on) === 1,
    runId: row.run_id ? String(row.run_id) : null,
    targetKey: String(row.target_key) as TargetKey,
    sipIceMode: String(row.sip_ice_mode || 'ice') as SipIceMode,
    categories: JSON.parse(String(row.categories_json)) as TestCategory[],
    generatedPerRound: Number(row.generated_per_round),
    roundNumber: Number(row.round_number),
    nextScenarioIndex: Number(row.next_scenario_index),
    modelCallsCount: Number(row.model_calls_count ?? 0),
    status: String(row.status) as RunnerStatus,
    resumeAt: row.resume_at ? String(row.resume_at) : null,
    pauseReason: row.pause_reason ? String(row.pause_reason) : null,
    updatedAt: String(row.updated_at),
  };
}

export function getScenarioResultById(id: number): ScenarioRunResult | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM scenario_results WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const result = mapScenarioResultRow(row);
  const bugRows = db
    .prepare('SELECT * FROM bug_occurrences WHERE run_id = ? AND scenario_code = ? ORDER BY id ASC')
    .all(result.runId, result.scenarioCode) as Record<string, unknown>[];
  result.bugs = bugRows.map(mapBugRow);
  return result;
}

function mapBugRow(b: Record<string, unknown>): BugRecord {
  return {
    id: Number(b.id),
    runId: String(b.run_id),
    scenarioId: Number(b.scenario_id),
    scenarioCode: String(b.scenario_code),
    scenarioTitle: String(b.scenario_title),
    category: b.category as TestCategory,
    severity: b.severity as BugRecord['severity'],
    source: b.source as BugRecord['source'],
    bugKey: String(b.bug_key),
    turn: Number(b.turn),
    quote: String(b.quote),
    expected: String(b.expected),
    summary: String(b.summary),
    createdAt: String(b.created_at),
  };
}

export function listFailures(filters?: {
  category?: string;
  severity?: string;
  runId?: string;
  limit?: number;
}): Array<BugRecord & { resultId?: number; transcriptSourceNote?: string }> {
  const db = getDb();
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filters?.category && filters.category !== 'all') {
    clauses.push('b.category = ?');
    params.push(filters.category);
  }
  if (filters?.severity && filters.severity !== 'all') {
    clauses.push('b.severity = ?');
    params.push(filters.severity);
  }
  if (filters?.runId) {
    clauses.push('b.run_id = ?');
    params.push(filters.runId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(filters?.limit ?? 200, 1), 500);
  const rows = db
    .prepare(
      `SELECT b.*,
              (SELECT s.id FROM scenario_results s WHERE s.run_id = b.run_id AND s.scenario_code = b.scenario_code ORDER BY s.id DESC LIMIT 1) as result_id,
              (SELECT s.transcript_source_note FROM scenario_results s WHERE s.run_id = b.run_id AND s.scenario_code = b.scenario_code ORDER BY s.id DESC LIMIT 1) as transcript_source_note
       FROM bug_occurrences b
       ${where}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT ?`
    )
    .all(...params, limit) as Record<string, unknown>[];

  return rows.map((r) => ({
    ...mapBugRow(r),
    resultId: r.result_id ? Number(r.result_id) : undefined,
    transcriptSourceNote: r.transcript_source_note ? String(r.transcript_source_note) : undefined,
  }));
}

export function getRecurringBugs(): RecurringBugAggregate[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM bug_occurrences ORDER BY created_at DESC').all() as Record<
    string,
    unknown
  >[];
  const map = new Map<
    string,
    {
      agg: RecurringBugAggregate;
      scenarioSet: Set<string>;
    }
  >();
  for (const r of rows) {
    const key = String(r.bug_key);
    let entry = map.get(key);
    if (!entry) {
      entry = {
        agg: {
          bugKey: key,
          summary: String(r.summary),
          category: r.category as TestCategory,
          severity: r.severity as BugRecord['severity'],
          source: r.source as BugRecord['source'],
          scenarioCount: 0,
          occurrenceCount: 0,
          sampleTurn: Number(r.turn),
          sampleQuote: String(r.quote),
          sampleExpected: String(r.expected),
          scenarios: [],
        },
        scenarioSet: new Set<string>(),
      };
      map.set(key, entry);
    }
    entry.agg.occurrenceCount += 1;
    entry.scenarioSet.add(String(r.scenario_code));
  }
  return Array.from(map.values())
    .map(({ agg, scenarioSet }) => ({
      ...agg,
      scenarioCount: scenarioSet.size,
      scenarios: Array.from(scenarioSet).sort(),
    }))
    .sort((a, b) => b.scenarioCount - a.scenarioCount || b.occurrenceCount - a.occurrenceCount);
}

// ---------- Tracked Test Data Hygiene ----------

export function recordTrackedTestAppointment(entry: {
  appointmentId: string;
  runId: string;
  scenarioCode: string;
  targetKey: string;
  patientName: string;
  phone: string;
  callLogRef?: string;
}): void {
  const db = getDb();
  db.prepare(`
    INSERT OR IGNORE INTO tracked_test_records (
      appointment_id, run_id, scenario_code, target_key, patient_name, phone, call_log_ref, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.appointmentId,
    entry.runId,
    entry.scenarioCode,
    entry.targetKey,
    entry.patientName,
    entry.phone,
    entry.callLogRef ?? `calllog-${entry.appointmentId}`,
    new Date().toISOString()
  );
}

export function getTrackedTestRecords(): Array<{
  appointmentId: string;
  runId: string | null;
  scenarioCode: string | null;
  targetKey: string;
  patientName: string;
  phone: string;
  createdAt: string;
}> {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM tracked_test_records ORDER BY created_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map((r) => ({
    appointmentId: String(r.appointment_id),
    runId: r.run_id ? String(r.run_id) : null,
    scenarioCode: r.scenario_code ? String(r.scenario_code) : null,
    targetKey: String(r.target_key),
    patientName: String(r.patient_name),
    phone: String(r.phone),
    createdAt: String(r.created_at),
  }));
}

export function getTrackedTestRecordCount(): number {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as cnt FROM tracked_test_records').get() as {
    cnt: number;
  };
  return Number(row.cnt || 0);
}

export function cleanTrackedTestRecordsLocal(): { deletedAppointmentIds: string[] } {
  const db = getDb();
  const ids = db
    .prepare('SELECT appointment_id FROM tracked_test_records')
    .all() as { appointment_id: string }[];
  const list = ids.map((r) => r.appointment_id);
  const delAppt = db.prepare('DELETE FROM mock_appointments WHERE appointment_id = ?');
  const delWa = db.prepare('DELETE FROM mock_whatsapp_messages WHERE appointment_id = ?');
  const delCoupon = db.prepare('DELETE FROM mock_coupons WHERE appointment_id = ?');
  for (const id of list) {
    delAppt.run(id);
    delWa.run(id);
    delCoupon.run(id);
  }
  db.prepare('DELETE FROM tracked_test_records').run();
  return { deletedAppointmentIds: list };
}

// ---------- Mock Appointment & WhatsApp DB helpers ----------

export function saveMockAppointment(appt: SavedAppointmentRecord): void {
  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO mock_appointments (
      appointment_id, name, age, phone, doctor_code, doctor_name,
      date_iso, time_24, status, cancelled_via, patient_confirmed,
      needs_reschedule, emergency_detected, created_at, updated_at, is_test_record
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    appt.appointmentId,
    appt.name,
    appt.age,
    appt.phone,
    appt.doctorCode,
    appt.doctorName,
    appt.dateISO,
    appt.time24,
    appt.status,
    appt.cancelledVia ?? null,
    appt.patientConfirmed ? 1 : 0,
    appt.needsReschedule ? 1 : 0,
    appt.emergencyDetected ? 1 : 0,
    appt.createdAt,
    appt.updatedAt,
    appt.isTestRecord ? 1 : 0
  );
}

export function getMockAppointment(appointmentId: string): SavedAppointmentRecord | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM mock_appointments WHERE appointment_id = ?')
    .get(appointmentId) as Record<string, unknown> | undefined;
  return row ? mapMockAppt(row) : null;
}

export function listMockAppointmentsByDoctorDate(
  doctorCode: string,
  dateISO: string
): SavedAppointmentRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      'SELECT * FROM mock_appointments WHERE doctor_code = ? AND date_iso = ? ORDER BY time_24 ASC'
    )
    .all(doctorCode, dateISO) as Record<string, unknown>[];
  return rows.map(mapMockAppt);
}

function mapMockAppt(r: Record<string, unknown>): SavedAppointmentRecord {
  return {
    appointmentId: String(r.appointment_id),
    name: String(r.name),
    age: Number(r.age),
    phone: String(r.phone),
    doctorCode: String(r.doctor_code),
    doctorName: String(r.doctor_name),
    dateISO: String(r.date_iso),
    time24: String(r.time_24),
    status: r.status as SavedAppointmentRecord['status'],
    cancelledVia: r.cancelled_via ? (String(r.cancelled_via) as SavedAppointmentRecord['cancelledVia']) : undefined,
    patientConfirmed: Number(r.patient_confirmed) === 1,
    needsReschedule: Number(r.needs_reschedule) === 1,
    emergencyDetected: Number(r.emergency_detected) === 1,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    isTestRecord: Number(r.is_test_record) === 1,
  };
}

export function insertMockWhatsAppLog(log: WhatsAppMessageLog): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO mock_whatsapp_messages (
      id, appointment_id, phone, type, template_text, scheduled_for, status, created_at, mode
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    log.id,
    log.appointmentId ?? null,
    log.phone,
    log.type,
    log.templateText,
    log.scheduledFor ?? null,
    log.status,
    log.createdAt,
    log.mode
  );
}

export function listMockWhatsAppLogsByAppointment(appointmentId: string): WhatsAppMessageLog[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM mock_whatsapp_messages WHERE appointment_id = ? ORDER BY created_at ASC')
    .all(appointmentId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    appointmentId: r.appointment_id ? String(r.appointment_id) : undefined,
    phone: String(r.phone),
    type: r.type as WhatsAppMessageLog['type'],
    templateText: String(r.template_text),
    scheduledFor: r.scheduled_for ? String(r.scheduled_for) : undefined,
    status: r.status as WhatsAppMessageLog['status'],
    createdAt: String(r.created_at),
    mode: 'mocked-whatsapp-db',
  }));
}

export function updateMockWhatsAppStatusByAppointmentAndType(
  appointmentId: string,
  type: WhatsAppMessageLog['type'],
  status: WhatsAppMessageLog['status']
): void {
  const db = getDb();
  db.prepare('UPDATE mock_whatsapp_messages SET status = ? WHERE appointment_id = ? AND type = ?').run(
    status,
    appointmentId,
    type
  );
}

export function setOptOut(phone: string): void {
  const db = getDb();
  db.prepare('INSERT OR REPLACE INTO mock_opt_outs (phone, opted_out_at) VALUES (?, ?)').run(
    phone,
    new Date().toISOString()
  );
}

export function isOptedOut(phone: string): boolean {
  const db = getDb();
  const row = db.prepare('SELECT phone FROM mock_opt_outs WHERE phone = ?').get(phone);
  return Boolean(row);
}

export function clearOptOut(phone: string): void {
  const db = getDb();
  db.prepare('DELETE FROM mock_opt_outs WHERE phone = ?').run(phone);
}

export function createMockCoupon(coupon: {
  code: string;
  appointmentId: string;
  phone: string;
  expiresAt: string;
}): void {
  const db = getDb();
  db.prepare(
    'INSERT INTO mock_coupons (code, appointment_id, phone, expires_at, redeemed, created_at) VALUES (?, ?, ?, ?, 0, ?)'
  ).run(coupon.code, coupon.appointmentId, coupon.phone, coupon.expiresAt, new Date().toISOString());
}

export function redeemMockCoupon(code: string, nowISO = new Date().toISOString()): {
  ok: boolean;
  reason?: 'not-found' | 'already-redeemed' | 'expired';
} {
  const db = getDb();
  const row = db.prepare('SELECT * FROM mock_coupons WHERE code = ?').get(code) as
    | { code: string; expires_at: string; redeemed: number }
    | undefined;
  if (!row) return { ok: false, reason: 'not-found' };
  if (row.redeemed === 1) return { ok: false, reason: 'already-redeemed' };
  if (new Date(row.expires_at).getTime() < new Date(nowISO).getTime()) {
    return { ok: false, reason: 'expired' };
  }
  db.prepare('UPDATE mock_coupons SET redeemed = 1, redeemed_at = ? WHERE code = ?').run(
    nowISO,
    code
  );
  return { ok: true };
}
