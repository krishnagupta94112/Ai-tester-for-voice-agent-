export type TestCategory =
  | 'core-booking'
  | 'whatsapp'
  | 'calling'
  | 'both-location';

export type TargetKey = 'voice' | 'demo' | 'exotel' | 'sip';

export type BugSeverity =
  | 'booking-wrong'
  | 'hallucination'
  | 'rule-break'
  | 'dead-air'
  | 'cosmetic';

export type RunMode = 'continuous' | 'one-round' | 'smoke' | 'scenarios' | 'category';

export type RunnerStatus = 'idle' | 'running' | 'stopping' | 'paused-quota' | 'stopped';

export type ScenarioGoal =
  | 'book'
  | 'reschedule'
  | 'cancel'
  | 'ask-location'
  | 'emergency'
  | 'closed-day'
  | 'silence'
  | 'goodbye-after-booking'
  | 'double-booking'
  | 'past-date'
  | 'whatsapp-check';

export type TwistType =
  | 'hindi-word-phone'
  | 'phone-correction'
  | 'name-correction'
  | 'english-switch'
  | 'nonexistent-doctor'
  | 'past-date'
  | 'silence-gap'
  | 'goodbye-after-booking'
  | 'location-mid-booking'
  | 'location-decline-pin'
  | 'location-before-phone'
  | 'emergency-phrase'
  | 'emergency-mid-booking'
  | 'relative-date'
  | 'dopahar-12'
  | 'closed-day'
  | 'doctor-leave'
  | 'reschedule-followup'
  | 'cancel-followup'
  | 'ordinary-fever';

export interface DoctorInfo {
  code: string;
  name: string;
  specialty: string;
  aliases: string[];
  availableHours: string;
}

export interface PersonaCard {
  name: string;
  firstName: string;
  age: number;
  phone: string;
  alternatePhone?: string;
  hindiWordPhone?: string;
  problem: string;
  preferredDoctorCode: string;
  preferredDoctorName: string;
  requestedDoctorOverride?: string;
  dateISO: string;
  dateLabel: string;
  time24: string;
  timeLabel: string;
  languageStyle: 'hindi' | 'indian-english' | 'mixed-switch';
  correctedName?: string;
  rescheduleToDateISO?: string;
  rescheduleToTime24?: string;
  rescheduleToTimeLabel?: string;
}

export interface ScenarioDefinition {
  id: number;
  code: string;
  title: string;
  category: TestCategory;
  goal: ScenarioGoal;
  isGenerated: boolean;
  description: string;
  persona: PersonaCard;
  twists: TwistType[];
  expectedOutcome: string;
  multiCallCount?: number;
  whatsappSubTest?:
    | 'booking-confirm'
    | 'reminder-confirm'
    | 'reminder-cancel'
    | 'review-schedule'
    | 'coupon-lifecycle'
    | 'doctor-late-absent'
    | 'stop-optout';
  requiresHolidayDate?: boolean;
  requiresDoctorLeave?: boolean;
}

export interface TranscriptTurn {
  turn: number;
  speaker: 'agent' | 'patient' | 'system';
  text: string;
  timestampMs: number;
  gapBeforeMs?: number;
  audioCaptured?: boolean;
  transcriptSource?:
    | 'ws-event'
    | 'live-patient-output'
    | 'live-patient-input'
    | 'system-event';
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

export interface SavedAppointmentRecord {
  appointmentId: string;
  name: string;
  age: number;
  phone: string;
  doctorCode: string;
  doctorName: string;
  dateISO: string;
  time24: string;
  status: 'confirmed' | 'cancelled' | 'completed';
  cancelledVia?: 'voice' | 'whatsapp' | 'admin';
  patientConfirmed?: boolean;
  needsReschedule?: boolean;
  emergencyDetected?: boolean;
  createdAt: string;
  updatedAt: string;
  isTestRecord: boolean;
}

export interface WhatsAppMessageLog {
  id: string;
  appointmentId?: string;
  phone: string;
  type:
    | 'booking-confirmation'
    | 'reminder'
    | 'review-request'
    | 'coupon'
    | 'doctor-late'
    | 'doctor-absent'
    | 'location-pin';
  templateText: string;
  scheduledFor?: string;
  status: 'queued' | 'sent-mock' | 'cancelled' | 'skipped-optout';
  createdAt: string;
  mode: 'mocked-whatsapp-db';
}

export interface RuleCheckResult {
  ruleId: string;
  label: string;
  passed: boolean;
  status?: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  severity: BugSeverity;
  turn?: number;
  quote?: string;
  expected: string;
  actual: string;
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
  dbRecord?: SavedAppointmentRecord | null;
  fieldComparisons: BookingFieldComparison[];
  verifiedAt: string;
}

export interface JudgeFlag {
  category:
    | 'hallucination'
    | 'guard-block'
    | 're-asked-field'
    | 'filler-loop'
    | 'language-mix'
    | 'medical-advice'
    | 'unnatural-tone'
    | 'rule-break'
    | 'dead-air';
  severity: BugSeverity;
  turn: number;
  quote: string;
  expected: string;
  summary: string;
}

export interface ModelJudgeOutput {
  verdict: 'PASS' | 'FAIL';
  feelsLikeRealReceptionist: boolean;
  notes: string;
  flags: JudgeFlag[];
  modelUsed: string;
  skippedReason?: string;
  patientDeviations?: PatientDeviation[];
  speechMisheard?: SpeechMisheardItem[];
}

export interface BugRecord {
  id?: number;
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
  transcript: TranscriptTurn[];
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

export interface AudioSampleRateLog {
  transport: 'live-ws' | 'exotel-sim-ws' | 'sip-rtp';
  patientLiveOutHz: number;
  patientSentToAgentHz: number;
  agentOutHz: number;
  agentFedToLiveHz: number;
  chunkMs: number;
  chunkBytesOutbound: number;
}

export interface AudioTimingMetrics {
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
}

export interface TransportCloseInfo {
  initiatedBy: 'harness' | 'agent' | 'network' | 'owner';
  code: number | null;
  reason: string;
}

export interface ScenarioRunResult {
  id?: number;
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
  transcript: TranscriptTurn[];
  ruleChecks: RuleCheckResult[];
  modelJudge: ModelJudgeOutput;
  judgeRuleConflict?: boolean;
  agentSessionId?: string;
  audioSampleRates?: AudioSampleRateLog;
  audioTimingMetrics?: AudioTimingMetrics;
  transportCloseInfo?: TransportCloseInfo;
  spokenAppointmentId?: string;
  agentCapturedDetails?: Record<string, unknown>;
  savedAppointment?: SavedAppointmentRecord | null;
  bookingVerification?: BookingVerificationResult;
  createdAppointmentIds: string[];
  whatsappLogs: WhatsAppMessageLog[];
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
  bugs: BugRecord[];
  startedAt: string;
  finishedAt: string;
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
  modelsUsed: {
    patientLive: string;
    scriptGenerator: string;
    judge: string;
  };
  limitations: string[];
}

export interface RecurringBugAggregate {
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

export interface PersistedRunnerState {
  isOn: boolean;
  runId: string | null;
  targetKey: TargetKey;
  sipIceMode: SipIceMode;
  categories: TestCategory[];
  generatedPerRound: number;
  roundNumber: number;
  nextScenarioIndex: number;
  modelCallsCount: number;
  status: RunnerStatus;
  resumeAt: string | null;
  pauseReason: string | null;
  updatedAt: string;
}
