export type TestCategory = 'core-booking' | 'whatsapp' | 'calling' | 'both-location';
export type TargetKey = 'voice' | 'demo' | 'exotel' | 'sip';
export type BugSeverity = 'booking-wrong' | 'hallucination' | 'rule-break' | 'dead-air' | 'cosmetic';
export type RunMode = 'continuous' | 'one-round' | 'smoke' | 'scenarios' | 'category';
export type RunnerStatus = 'idle' | 'running' | 'stopping' | 'paused-quota' | 'stopped';

export interface TargetMeta {
  key: TargetKey;
  label: string;
  url: string;
  configured: boolean;
  isSimulationOnly: boolean;
  description: string;
}

export interface FreeTierNote {
  role: string;
  model: string;
  limit: string;
}

export interface AppMeta {
  targets: TargetMeta[];
  categories: TestCategory[];
  smokeScenarioIds: number[];
  demoHospital: {
    name: string;
    database: string;
    hours: string;
    emergencyNumber: string;
    doctors: Array<{ code: string; name: string; specialty: string; availableHours: string }>;
  };
  models: {
    patientLive: string;
    scriptGenerator: string;
    judge: string;
  };
  freeTierLimits: FreeTierNote[];
  geminiConfigured: boolean;
  roleKeys: RoleKeyStatus;
  liveSessionQuota: LiveSessionQuotaStatus;
  sipCallerConfigured?: boolean;
}

export interface DirectorPersonaFacts {
  name: string;
  age: number;
  phone: string;
  partialPhone?: string;
  problem: string;
  departmentOrDoctor: string;
  dateLabel: string;
  timeLabel: string;
  language: string;
  correctedName?: string;
  alternateDoctorRequest?: string;
  isThirdPartyFor?: string;
}

export interface DirectorScript {
  scriptId: string;
  source: 'fixed' | 'randomized';
  comboKey: string;
  personaFacts: DirectorPersonaFacts;
  beats: string[];
  hardRules: string[];
  systemInstruction: string;
  modelUsed?: string;
}

export interface PatientDeviation {
  field: string;
  directed: string;
  spoken: string;
  turn: number;
  summary: string;
}

export interface SpeechMisheardItem {
  field: string;
  intended: string;
  agentHeard: string;
  turn: number;
  summary: string;
}

export type RoleKeyState = 'set' | 'fallback' | 'not-set';

export interface RoleKeyStatus {
  speech: RoleKeyState;
  simulator: RoleKeyState;
  judge: RoleKeyState;
}

export interface RoleRequestCounters {
  scriptRequests: number;
  judgeRequests: number;
  liveSessions: number;
}

export interface LiveSessionQuotaStatus {
  dayUtc: string;
  sessionsUsedToday: number;
  dailyCap: number | null;
  remaining: number | null;
  capReached: boolean;
}

export interface LiveExtractedFields {
  name?: string;
  age?: string;
  phone?: string;
  doctor?: string;
  date?: string;
  time?: string;
}

export interface MidCallFlag {
  turn: number;
  code: string;
  severity: BugSeverity;
  message: string;
  quote: string;
}

export interface LiveCallState {
  scenarioCode: string;
  scenarioTitle: string;
  category: TestCategory;
  targetKey: TargetKey;
  targetLabel: string;
  targetUrl: string;
  startedAt: string;
  elapsedMs: number;
  transcript: Array<{
    turn: number;
    speaker: 'agent' | 'patient' | 'system';
    text: string;
    timestampMs: number;
    gapBeforeMs?: number;
    transcriptSource?: string;
  }>;
  extractedFields: LiveExtractedFields;
  midCallFlags: MidCallFlag[];
  directorScript?: DirectorScript;
  sipTelemetry?: SipCallTelemetry;
  phase: 'connecting' | 'in-call' | 'judging' | 'saving';
}

export interface ExotelEventShapeLog {
  direction: 'sent' | 'received';
  event: string;
  sampleJson: string;
}

export type SipIceMode = 'ice' | 'plain';

export interface SipCallTelemetry {
  iceMode: SipIceMode;
  callerUri: string;
  calleeUri: string;
  negotiatedCodec: 'PCMU' | 'PCMA' | 'unknown';
  localSipPort?: number | null;
  localRtpPort?: number | null;
  agentRtpPort: number | null;
  agentRtpPortInRange: boolean;
  packetsSent: number;
  packetsReceived: number;
  stayedUpUntilHangup: boolean;
  registeredOk: boolean;
  answerHadIceLite?: boolean;
  answerHadRtcpMux?: boolean;
  candidatesCount?: number;
}

export interface RunnerStateSnapshot {
  status: RunnerStatus;
  activeRunId: string | null;
  activeMode: RunMode | null;
  targetKey: TargetKey;
  sipIceMode: SipIceMode;
  categories: TestCategory[];
  generatedPerRound: number;
  roundNumber: number;
  currentScenarioCode: string | null;
  currentScenarioTitle: string | null;
  currentScenarioIndex: number;
  totalPlannedInRound: number;
  runPassed: number;
  runFailed: number;
  runErrored: number;
  runStopped: number;
  modelCallsCount: number;
  interCallPauseMs: number;
  minPatientTurnGapMs: number;
  isContinuousOn: boolean;
  allTimeTotal: number;
  allTimePassed: number;
  allTimeFailed: number;
  startedAt: string | null;
  elapsedMs: number;
  pauseReason: string | null;
  resumeAt: string | null;
  trackedTestRecordCount: number;
  lastError: string | null;
  stopRequested: boolean;
  patientModel: string;
  roleKeys: RoleKeyStatus;
  roleCounters: RoleRequestCounters;
  liveSessionQuota: LiveSessionQuotaStatus;
  runDeviations: number;
  runMisheard: number;
  runSessionLost: number;
  allTimeDeviations: number;
  allTimeMisheard: number;
  allTimeSessionLost: number;
  liveCall: LiveCallState | null;
}

export interface FailureItem {
  id: number;
  runId: string;
  scenarioId: number;
  scenarioCode: string;
  scenarioTitle: string;
  category: TestCategory;
  severity: BugSeverity;
  source: 'rule-check' | 'model-judge' | 'transport';
  bugKey: string;
  turn: number;
  quote: string;
  expected: string;
  summary: string;
  createdAt: string;
  resultId?: number;
  transcriptSourceNote?: string;
}

export interface RecurringBug {
  bugKey: string;
  summary: string;
  category: TestCategory;
  severity: BugSeverity;
  source: 'rule-check' | 'model-judge' | 'transport';
  scenarioCount: number;
  occurrenceCount: number;
  sampleTurn: number;
  sampleQuote: string;
  sampleExpected: string;
  scenarios: string[];
}

export interface RunSummary {
  runId: string;
  mode: RunMode;
  targetKey: TargetKey;
  targetUrl: string;
  sipIceMode?: SipIceMode;
  categories: TestCategory[];
  generatedPerRound: number;
  roundsCompleted: number;
  totalScenarios: number;
  passed: number;
  failed: number;
  errored: number;
  stoppedCount?: number;
  modelCallsCount?: number;
  roleCounters?: RoleRequestCounters;
  deviationCount?: number;
  misheardCount?: number;
  sessionLostCount?: number;
  status: 'running' | 'completed' | 'stopped' | 'paused-quota' | 'failed';
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  reportDir?: string;
  modelsUsed: AppMeta['models'];
  limitations: string[];
}

export interface ScenarioRunResult {
  id: number;
  runId: string;
  roundNumber: number;
  scenarioId: number;
  scenarioCode: string;
  scenarioTitle: string;
  category: TestCategory;
  isGenerated: boolean;
  targetKey: TargetKey;
  targetLabel?: string;
  targetUrl: string;
  status: 'PASS' | 'FAIL' | 'ERROR' | 'STOPPED';
  durationMs: number;
  transportMode: 'live-ws' | 'exotel-sim-ws' | 'sip-rtp' | 'mocked-whatsapp-db' | 'unreachable';
  transcriptSourceNote: string;
  transcript: Array<{
    turn: number;
    speaker: 'agent' | 'patient' | 'system';
    text: string;
    timestampMs: number;
    gapBeforeMs?: number;
    transcriptSource?: string;
  }>;
  ruleChecks: Array<{
    ruleId: string;
    label: string;
    passed: boolean;
    status?: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
    severity: BugSeverity;
    turn?: number;
    quote?: string;
    expected: string;
    actual: string;
  }>;
  modelJudge: {
    verdict: 'PASS' | 'FAIL';
    feelsLikeRealReceptionist: boolean;
    notes: string;
    flags: Array<{
      category: string;
      severity: BugSeverity;
      turn: number;
      quote: string;
      expected: string;
      summary: string;
    }>;
    modelUsed: string;
    skippedReason?: string;
    patientDeviations?: PatientDeviation[];
    speechMisheard?: SpeechMisheardItem[];
  };
  savedAppointment?: {
    appointmentId: string;
    name: string;
    age: number;
    phone: string;
    doctorCode: string;
    doctorName: string;
    dateISO: string;
    time24: string;
    status: string;
    cancelledVia?: string;
    patientConfirmed?: boolean;
    needsReschedule?: boolean;
  } | null;
  bookingVerification?: BookingVerificationResult;
  whatsappLogs: Array<{
    id: string;
    type: string;
    phone: string;
    templateText: string;
    status: string;
    scheduledFor?: string;
    mode: string;
  }>;
  emergencyDetected: boolean;
  maxGapMs: number;
  hangupLatencyMs?: number;
  errorMessage?: string;
  audioRelativePath?: string;
  exotelEvents?: ExotelEventShapeLog[];
  sipTelemetry?: SipCallTelemetry;
  midCallFlags?: MidCallFlag[];
  extractedFields?: LiveExtractedFields;
  stoppedByOwner?: boolean;
  scriptId?: string;
  directorScript?: DirectorScript;
  patientDeviation?: boolean;
  patientDeviations?: PatientDeviation[];
  speechMisheard?: boolean;
  speechMisheardItems?: SpeechMisheardItem[];
  patientSessionLost?: boolean;
  judgeRuleConflict?: boolean;
  agentSessionId?: string;
  audioSampleRates?: {
    transport: 'live-ws' | 'exotel-sim-ws' | 'sip-rtp';
    patientLiveOutHz: number;
    patientSentToAgentHz: number;
    agentOutHz: number;
    agentFedToLiveHz: number;
    chunkMs: number;
    chunkBytesOutbound: number;
  };
  audioTimingMetrics?: {
    framesSent: number;
    meanInterFrameGapMs: number;
    maxInterFrameGapMs: number;
    gapsOver250MsCount: number;
    bufferUnderruns: number;
    midUtteranceSilenceFrames: number;
    patientAudioMsDropped: number;
    patientStallsOver1sCount: number;
    turnStartToFirstAudioMs: number[];
    intraUtteranceGapsOver1s: number[];
  };
  transportCloseInfo?: {
    initiatedBy: 'harness' | 'agent' | 'network' | 'owner';
    code: number | null;
    reason: string;
  };
  spokenAppointmentId?: string;
  agentCapturedDetails?: Record<string, unknown>;
  bugs: FailureItem[];
  startedAt: string;
  finishedAt: string;
}

export interface ScenarioCard {
  id: number;
  code: string;
  title: string;
  category: TestCategory;
  goal: string;
  isGenerated: boolean;
  description: string;
  twists: string[];
  expectedOutcome: string;
  persona: {
    name: string;
    age: number;
    phone: string;
    problem: string;
    preferredDoctorName: string;
    dateISO: string;
    dateLabel: string;
    time24: string;
    timeLabel: string;
    languageStyle: string;
  };
}

export type BookingVerificationStatus = 'found' | 'not-found' | 'inconclusive' | 'skipped';

export interface BookingFieldComparison {
  field: 'Patient name' | 'Age' | 'Phone' | 'Doctor' | 'Date' | 'Time' | 'Appointment ID';
  directed: string;
  captured: string;
  inDatabase: string;
  match: 'yes' | 'no' | 'inconclusive';
  mismatchNote?: string;
}

export interface BookingVerificationResult {
  status: BookingVerificationStatus;
  source: string;
  matchedBy: 'appointment-id' | 'phone-date-window' | 'none';
  queryUsed: {
    appointmentId?: string;
    phone?: string;
    dateISO?: string;
    windowStart: string;
    windowEnd: string;
    summary: string;
  };
  attempts: number;
  elapsedMs: number;
  reason?: string;
  dbRecord?: ScenarioRunResult['savedAppointment'];
  fieldComparisons: BookingFieldComparison[];
  verifiedAt: string;
}

export const CATEGORY_LABELS: Record<TestCategory, string> = {
  'core-booking': 'Core booking',
  whatsapp: 'WhatsApp',
  calling: 'Calling',
  'both-location': 'Both-location',
};

export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}
