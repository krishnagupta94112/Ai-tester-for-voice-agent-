import { APPOINTMENT_ID_REGEX, DEMO_HOSPITAL } from './config';
import { extractAppointmentIdFromText } from './voiceClient';
import type {
  BookingFieldComparison,
  BookingVerificationResult,
  BookingVerificationStatus,
  LiveExtractedFields,
  SavedAppointmentRecord,
  ScenarioDefinition,
  TargetKey,
  TranscriptTurn,
} from './types';

export const DEFAULT_BOOKING_VERIFY_API_PATH = '/api/qa/bookings';
export const DEFAULT_BOOKING_VERIFY_POLL_TIMEOUT_MS = 15_000;
export const DEFAULT_BOOKING_VERIFY_POLL_INTERVAL_MS = 2_500;
const FETCH_TIMEOUT_MS = 5_000;
const CALL_WINDOW_PAD_MS = 2 * 60 * 1000;

export interface BookingVerifyConfig {
  configured: boolean;
  baseUrl?: string;
  token?: string;
  apiPath: string;
  pollTimeoutMs: number;
  pollIntervalMs: number;
  reason?: string;
}

export interface VerifyBookingParams {
  scenario: ScenarioDefinition;
  targetKey: TargetKey;
  callStartedAt: string;
  callEndedAt: string;
  transcript: TranscriptTurn[];
  spokenAppointmentId?: string;
  agentCapturedDetails?: Record<string, unknown>;
  extractedFields?: LiveExtractedFields;
  wsSavedAppointment?: SavedAppointmentRecord | null;
  abortSignal?: AbortSignal;
  // Injectable for unit tests
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowFn?: () => number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function parsePositiveMs(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function sanitizeBaseUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'Configured DEMO_API_BASE_URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `Configured DEMO_API_BASE_URL must use http: or https: (got ${parsed.protocol}).`,
    };
  }
  if (parsed.hostname === '169.254.169.254') {
    return { ok: false, reason: 'Blocked cloud metadata address in DEMO_API_BASE_URL.' };
  }
  return { ok: true, url: parsed };
}

function redactSecret(text: string, token?: string): string {
  if (!token) return text;
  const trimmed = token.trim();
  if (trimmed.length < 4) return text;
  return text.split(trimmed).join('[REDACTED]');
}

export function resolveBookingVerifyConfig(
  targetKey: TargetKey,
  env: NodeJS.ProcessEnv = process.env
): BookingVerifyConfig {
  const apiPathRaw = env.BOOKING_VERIFY_API_PATH?.trim() || DEFAULT_BOOKING_VERIFY_API_PATH;
  const apiPath = apiPathRaw.startsWith('/') ? apiPathRaw : `/${apiPathRaw}`;
  const pollTimeoutMs = parsePositiveMs(
    env.BOOKING_VERIFY_POLL_TIMEOUT_MS,
    DEFAULT_BOOKING_VERIFY_POLL_TIMEOUT_MS
  );
  const pollIntervalMs = parsePositiveMs(
    env.BOOKING_VERIFY_POLL_INTERVAL_MS,
    DEFAULT_BOOKING_VERIFY_POLL_INTERVAL_MS
  );

  const targetSpecificBase =
    targetKey === 'voice'
      ? env.DEMO_API_BASE_URL_VOICE?.trim()
      : targetKey === 'demo'
        ? env.DEMO_API_BASE_URL_DEMO?.trim()
        : targetKey === 'exotel'
          ? env.DEMO_API_BASE_URL_EXOTEL?.trim()
          : env.DEMO_API_BASE_URL_SIP?.trim();

  const rawBase = targetSpecificBase || env.DEMO_API_BASE_URL?.trim() || '';
  const token = env.DEMO_API_TOKEN?.trim() || undefined;

  if (!rawBase) {
    const hasRawDbUri = Boolean(
      env.READ_ONLY_DB_URI?.trim() || env.DATABASE_URL?.trim() || env.MONGODB_URI?.trim()
    );
    const reason = hasRawDbUri
      ? 'Only a raw database URI is set; set DEMO_API_BASE_URL (read-only HTTP verification API) to enable automatic post-call DB verification.'
      : 'DEMO_API_BASE_URL is not configured in the environment. Set DEMO_API_BASE_URL (and optional DEMO_API_TOKEN / BOOKING_VERIFY_API_PATH) to enable automatic post-call DB verification.';
    return {
      configured: false,
      apiPath,
      pollTimeoutMs,
      pollIntervalMs,
      reason,
    };
  }

  const parsedCheck = sanitizeBaseUrl(rawBase);
  if (!parsedCheck.ok) {
    return {
      configured: false,
      apiPath,
      pollTimeoutMs,
      pollIntervalMs,
      reason: parsedCheck.reason,
    };
  }

  return {
    configured: true,
    baseUrl: parsedCheck.url.toString().replace(/\/+$/, ''),
    token,
    apiPath,
    pollTimeoutMs,
    pollIntervalMs,
  };
}

export function normalizePhone10(raw: string | undefined | null): string {
  if (!raw) return '';
  return String(raw).replace(/\D/g, '').slice(-10);
}

export function normalizeTimeTo24h(raw: string | undefined | null): string {
  if (!raw) return '';
  const s = String(raw).trim();
  if (!s) return '';
  const m24 = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m24) {
    const h = Number(m24[1]);
    const min = Number(m24[2]);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    }
  }
  const m12 = s.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (m12) {
    let h = Number(m12[1]);
    const min = Number(m12[2]);
    const meridiem = m12[3].toLowerCase();
    if (meridiem === 'pm' && h < 12) h += 12;
    if (meridiem === 'am' && h === 12) h = 0;
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    }
  }
  const mHr = s.match(/^(\d{1,2})\s*(am|pm)$/i);
  if (mHr) {
    let h = Number(mHr[1]);
    const meridiem = mHr[2].toLowerCase();
    if (meridiem === 'pm' && h < 12) h += 12;
    if (meridiem === 'am' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:00`;
  }
  return s.toLowerCase();
}

function normalizeDateISO(raw: string | undefined | null): string {
  if (!raw) return '';
  const s = String(raw).trim();
  const iso = s.match(/(\d{4}-\d{2}-\d{2})/);
  return iso ? iso[1] : s.toLowerCase();
}

function normalizeNameForCompare(raw: string | undefined | null): string {
  if (!raw) return '';
  return String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
}

function pickFirstString(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function mapRawDoctorCode(rawCode: string, rawName: string): string {
  const c = rawCode.trim();
  if (/^\d{2}$/.test(c)) return c;
  if (/^\d$/.test(c)) return c.padStart(2, '0');
  const lowerName = rawName.toLowerCase();
  const matched = DEMO_HOSPITAL.doctors.find(
    (d) =>
      lowerName.includes(d.name.toLowerCase()) ||
      d.aliases.some((a) => lowerName.includes(a.toLowerCase()))
  );
  return matched?.code || c;
}

export function normalizeDbBookingRecord(raw: unknown): {
  record: SavedAppointmentRecord;
  verbatim: {
    name: string;
    age: string;
    phone: string;
    doctor: string;
    date: string;
    time: string;
    appointmentId: string;
  };
} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const appointmentId = pickFirstString(o, [
    'appointmentId',
    'appointment_id',
    'bookingId',
    'booking_id',
    'referenceId',
    'reference_id',
    'code',
    'id',
  ]);
  if (!appointmentId) return null;

  const rawName = pickFirstString(o, ['name', 'patientName', 'patient_name', 'fullName', 'full_name']);
  const rawAge = pickFirstString(o, ['age', 'patientAge', 'patient_age']);
  const rawPhone = pickFirstString(o, ['phone', 'patientPhone', 'patient_phone', 'mobile', 'phoneNumber', 'phone_number']);
  const rawDoctorCode = pickFirstString(o, ['doctorCode', 'doctor_code', 'docCode', 'doc_code']);
  const rawDoctorName = pickFirstString(o, ['doctorName', 'doctor_name', 'doctor', 'departmentOrDoctor']);
  const rawDate = pickFirstString(o, ['dateISO', 'date_iso', 'appointmentDate', 'appointment_date', 'date']);
  const rawTime = pickFirstString(o, ['time24', 'time_24', 'appointmentTime', 'appointment_time', 'slotTime', 'slot_time', 'time']);
  const rawStatus = pickFirstString(o, ['status']).toLowerCase();
  const status: SavedAppointmentRecord['status'] =
    rawStatus === 'cancelled' || rawStatus === 'canceled'
      ? 'cancelled'
      : rawStatus === 'completed'
        ? 'completed'
        : 'confirmed';

  const doctorCode = mapRawDoctorCode(rawDoctorCode, rawDoctorName);
  const doctorDisplay = rawDoctorCode && rawDoctorName
    ? `${doctorCode} (${rawDoctorName})`
    : rawDoctorName || doctorCode || '—';

  const parsedAge = rawAge && Number.isFinite(Number(rawAge)) ? Math.round(Number(rawAge)) : 0;
  const time24 = normalizeTimeTo24h(rawTime);
  const dateISO = normalizeDateISO(rawDate);
  const createdAt = pickFirstString(o, ['createdAt', 'created_at', 'savedAt', 'saved_at']) || new Date().toISOString();
  const updatedAt = pickFirstString(o, ['updatedAt', 'updated_at']) || createdAt;

  const record: SavedAppointmentRecord = {
    appointmentId,
    name: rawName,
    age: parsedAge,
    phone: normalizePhone10(rawPhone) || rawPhone,
    doctorCode,
    doctorName: rawDoctorName || (DEMO_HOSPITAL.doctors.find((d) => d.code === doctorCode)?.name ?? ''),
    dateISO,
    time24,
    status,
    cancelledVia: (pickFirstString(o, ['cancelledVia', 'cancelled_via']) || undefined) as SavedAppointmentRecord['cancelledVia'],
    patientConfirmed: Boolean(o.patientConfirmed ?? o.patient_confirmed ?? false),
    needsReschedule: Boolean(o.needsReschedule ?? o.needs_reschedule ?? false),
    emergencyDetected: Boolean(o.emergencyDetected ?? o.emergency_detected ?? false),
    createdAt,
    updatedAt,
    isTestRecord: Boolean(o.isTestRecord ?? o.is_test_record ?? true),
  };

  return {
    record,
    verbatim: {
      appointmentId,
      name: rawName || '—',
      age: rawAge || '—',
      phone: rawPhone || '—',
      doctor: doctorDisplay,
      date: rawDate || '—',
      time: rawTime || '—',
    },
  };
}

function extractRecordsFromPayload(payload: unknown): {
  explicitEmpty: boolean;
  candidates: Array<NonNullable<ReturnType<typeof normalizeDbBookingRecord>>>;
} {
  if (payload === null || payload === undefined) {
    return { explicitEmpty: true, candidates: [] };
  }
  if (Array.isArray(payload)) {
    const candidates = payload
      .map(normalizeDbBookingRecord)
      .filter((x): x is NonNullable<typeof x> => x !== null);
    return { explicitEmpty: payload.length === 0, candidates };
  }
  if (typeof payload !== 'object') {
    return { explicitEmpty: false, candidates: [] };
  }

  const obj = payload as Record<string, unknown>;
  if (obj.found === false) {
    return { explicitEmpty: true, candidates: [] };
  }

  for (const listKey of ['bookings', 'appointments', 'records', 'items', 'results', 'data']) {
    const val = obj[listKey];
    if (Array.isArray(val)) {
      const candidates = val
        .map(normalizeDbBookingRecord)
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return { explicitEmpty: val.length === 0, candidates };
    }
  }

  for (const singleKey of ['booking', 'appointment', 'record', 'data']) {
    const val = obj[singleKey];
    if (val === null) {
      return { explicitEmpty: true, candidates: [] };
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const norm = normalizeDbBookingRecord(val);
      return { explicitEmpty: norm === null, candidates: norm ? [norm] : [] };
    }
  }

  const direct = normalizeDbBookingRecord(obj);
  if (direct) {
    return { explicitEmpty: false, candidates: [direct] };
  }

  return { explicitEmpty: false, candidates: [] };
}

function pickBestCandidate(
  candidates: Array<NonNullable<ReturnType<typeof normalizeDbBookingRecord>>>,
  opts: { appointmentId?: string; callStartedMs: number; callEndedMs: number }
) {
  if (candidates.length === 0) return null;
  if (opts.appointmentId) {
    const exact = candidates.find(
      (c) => c.record.appointmentId.toLowerCase() === opts.appointmentId!.toLowerCase()
    );
    if (exact) return exact;
  }
  const winStart = opts.callStartedMs - CALL_WINDOW_PAD_MS;
  const winEnd = opts.callEndedMs + CALL_WINDOW_PAD_MS;
  const inWindow = candidates.filter((c) => {
    const ts = Date.parse(c.record.createdAt);
    return Number.isFinite(ts) && ts >= winStart && ts <= winEnd;
  });
  const pool = inWindow.length > 0 ? inWindow : candidates;
  return pool.sort((a, b) => {
    const ta = Date.parse(a.record.createdAt) || 0;
    const tb = Date.parse(b.record.createdAt) || 0;
    return tb - ta;
  })[0];
}

function extractSpokenIdFallback(
  explicitId: string | undefined,
  agentCapturedDetails: Record<string, unknown> | undefined,
  wsSaved: SavedAppointmentRecord | null | undefined,
  transcript: TranscriptTurn[]
): string | undefined {
  if (explicitId && explicitId.trim()) return explicitId.trim();
  if (wsSaved?.appointmentId?.trim()) return wsSaved.appointmentId.trim();
  if (agentCapturedDetails) {
    for (const k of ['appointmentId', 'bookingId', 'matchedBookingId', 'appointment_id', 'booking_id']) {
      const v = agentCapturedDetails[k];
      if (typeof v === 'string' && v.trim()) {
        return extractAppointmentIdFromText(v.trim()) || v.trim();
      }
    }
  }
  for (const t of transcript) {
    if (t.speaker !== 'agent') continue;
    const found = extractAppointmentIdFromText(t.text);
    if (found) return found;
  }
  return undefined;
}

function getCapturedValue(
  key: 'name' | 'age' | 'phone' | 'doctor' | 'date' | 'time' | 'appointmentId',
  agentCapturedDetails?: Record<string, unknown>,
  extractedFields?: LiveExtractedFields,
  spokenId?: string
): string {
  if (key === 'appointmentId') {
    if (spokenId) return spokenId;
    if (agentCapturedDetails) {
      for (const k of ['appointmentId', 'bookingId', 'matchedBookingId', 'appointment_id', 'booking_id']) {
        const v = agentCapturedDetails[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    }
    return '—';
  }

  const detKeys: Record<typeof key, string[]> = {
    name: ['name', 'patientName', 'patient_name'],
    age: ['age', 'patientAge', 'patient_age'],
    phone: ['phone', 'patientPhone', 'patient_phone', 'mobile'],
    doctor: ['doctor', 'doctorName', 'doctor_name', 'doctorCode', 'doctor_code', 'service'],
    date: ['date', 'dateISO', 'date_iso', 'appointmentDate'],
    time: ['time', 'time24', 'time_24', 'appointmentTime'],
  };
  if (agentCapturedDetails) {
    const fromDet = pickFirstString(agentCapturedDetails, detKeys[key]);
    if (fromDet) return fromDet;
  }
  const fromExt = extractedFields?.[key];
  if (fromExt && String(fromExt).trim()) return String(fromExt).trim();
  return '—';
}

export function buildBookingFieldComparisons(params: {
  scenario: ScenarioDefinition;
  status: BookingVerificationStatus;
  dbVerbatim?: {
    appointmentId: string;
    name: string;
    age: string;
    phone: string;
    doctor: string;
    date: string;
    time: string;
  } | null;
  dbRecord?: SavedAppointmentRecord | null;
  spokenAppointmentId?: string;
  agentCapturedDetails?: Record<string, unknown>;
  extractedFields?: LiveExtractedFields;
}): BookingFieldComparison[] {
  const { scenario, status, dbVerbatim, dbRecord, spokenAppointmentId, agentCapturedDetails, extractedFields } = params;
  const expectedName = scenario.persona.correctedName || scenario.persona.name;
  const expectedAge = String(scenario.persona.age);
  const expectedPhone = normalizePhone10(scenario.persona.phone);
  const expectedDoctor = `${scenario.persona.preferredDoctorCode} (${scenario.persona.preferredDoctorName})`;
  const expectedDate =
    scenario.goal === 'reschedule' && scenario.persona.rescheduleToDateISO
      ? scenario.persona.rescheduleToDateISO
      : scenario.persona.dateISO;
  const expectedTime =
    scenario.goal === 'reschedule' && scenario.persona.rescheduleToTime24
      ? scenario.persona.rescheduleToTime24
      : scenario.persona.time24;

  const isInconclusive = status === 'inconclusive' || status === 'skipped';
  const hasRecord = status === 'found' && Boolean(dbRecord && dbVerbatim);

  const matchOrPending = (
    matched: boolean,
    mismatchNote: string
  ): Pick<BookingFieldComparison, 'match' | 'mismatchNote'> => {
    if (isInconclusive) return { match: 'inconclusive' };
    if (!hasRecord) return { match: 'no', mismatchNote: 'Record not found in database' };
    return matched ? { match: 'yes' } : { match: 'no', mismatchNote };
  };

  // Name match
  const dbNameNorm = normalizeNameForCompare(dbRecord?.name);
  const expNameNorm = normalizeNameForCompare(expectedName);
  const nameMatched =
    Boolean(dbNameNorm && expNameNorm) &&
    (dbNameNorm === expNameNorm ||
      dbNameNorm.includes(expNameNorm) ||
      expNameNorm.includes(dbNameNorm));

  // Age match
  const ageMatched =
    dbRecord !== undefined &&
    dbRecord !== null &&
    Number.isFinite(dbRecord.age) &&
    dbRecord.age === scenario.persona.age;

  // Phone match
  const dbPhone = normalizePhone10(dbRecord?.phone);
  const phoneMatched = /^\d{10}$/.test(dbPhone) && dbPhone === expectedPhone;

  // Doctor match
  const dbDocName = normalizeNameForCompare(dbRecord?.doctorName);
  const expDocName = normalizeNameForCompare(scenario.persona.preferredDoctorName);
  const doctorMatched =
    Boolean(dbRecord) &&
    (dbRecord!.doctorCode === scenario.persona.preferredDoctorCode ||
      Boolean(dbDocName && expDocName && (dbDocName.includes(expDocName) || expDocName.includes(dbDocName))));

  // Date match
  const dbDate = normalizeDateISO(dbRecord?.dateISO);
  const dateMatched = Boolean(dbDate && dbDate === normalizeDateISO(expectedDate));

  // Time match
  const dbTime = normalizeTimeTo24h(dbRecord?.time24 || dbVerbatim?.time);
  const timeMatched = Boolean(dbTime && dbTime === normalizeTimeTo24h(expectedTime));

  // Appointment ID match (format YYYYMMDD-DOC-SEQ, and matches spoken ID when spoken)
  const dbId = dbRecord?.appointmentId || '';
  const idFormatOk = APPOINTMENT_ID_REGEX.test(dbId);
  const idSpokenMatches = !spokenAppointmentId || dbId.toLowerCase() === spokenAppointmentId.toLowerCase();
  const idMatched = Boolean(dbId && idFormatOk && idSpokenMatches);
  const idMismatchNote = !dbId
    ? 'Missing Appointment ID in DB'
    : !idFormatOk
      ? `DB ID "${dbId}" does not match YYYYMMDD-DOC-SEQ`
      : `Spoken ID "${spokenAppointmentId}" !== DB ID "${dbId}"`;

  return [
    {
      field: 'Patient name',
      directed: expectedName,
      captured: getCapturedValue('name', agentCapturedDetails, extractedFields),
      inDatabase: hasRecord ? dbVerbatim!.name : '—',
      ...matchOrPending(nameMatched, `DB name "${dbVerbatim?.name ?? '—'}" != directed "${expectedName}"`),
    },
    {
      field: 'Age',
      directed: expectedAge,
      captured: getCapturedValue('age', agentCapturedDetails, extractedFields),
      inDatabase: hasRecord ? dbVerbatim!.age : '—',
      ...matchOrPending(ageMatched, `DB age "${dbVerbatim?.age ?? '—'}" != directed "${expectedAge}"`),
    },
    {
      field: 'Phone',
      directed: expectedPhone,
      captured: getCapturedValue('phone', agentCapturedDetails, extractedFields),
      inDatabase: hasRecord ? dbVerbatim!.phone : '—',
      ...matchOrPending(phoneMatched, `DB phone "${dbVerbatim?.phone ?? '—'}" != directed "${expectedPhone}"`),
    },
    {
      field: 'Doctor',
      directed: expectedDoctor,
      captured: getCapturedValue('doctor', agentCapturedDetails, extractedFields),
      inDatabase: hasRecord ? dbVerbatim!.doctor : '—',
      ...matchOrPending(doctorMatched, `DB doctor "${dbVerbatim?.doctor ?? '—'}" != directed "${expectedDoctor}"`),
    },
    {
      field: 'Date',
      directed: expectedDate,
      captured: getCapturedValue('date', agentCapturedDetails, extractedFields),
      inDatabase: hasRecord ? dbVerbatim!.date : '—',
      ...matchOrPending(dateMatched, `DB date "${dbVerbatim?.date ?? '—'}" != directed "${expectedDate}"`),
    },
    {
      field: 'Time',
      directed: expectedTime,
      captured: getCapturedValue('time', agentCapturedDetails, extractedFields),
      inDatabase: hasRecord ? dbVerbatim!.time : '—',
      ...matchOrPending(timeMatched, `DB time "${dbVerbatim?.time ?? '—'}" != directed "${expectedTime}"`),
    },
    {
      field: 'Appointment ID',
      directed: 'YYYYMMDD-DOC-SEQ',
      captured: getCapturedValue('appointmentId', agentCapturedDetails, extractedFields, spokenAppointmentId),
      inDatabase: hasRecord ? dbVerbatim!.appointmentId : '—',
      ...matchOrPending(idMatched, idMismatchNote),
    },
  ];
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  parentSignal?: AbortSignal
): Promise<{ status: number; json: unknown; parseOk: boolean; textSnippet: string }> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const text = await resp.text();
    let json: unknown = null;
    let parseOk = false;
    if (text.trim()) {
      try {
        json = JSON.parse(text);
        parseOk = true;
      } catch {
        parseOk = false;
      }
    }
    return {
      status: resp.status,
      json,
      parseOk,
      textSnippet: text.slice(0, 180),
    };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

export async function verifyBookingInDatabase(
  params: VerifyBookingParams
): Promise<BookingVerificationResult> {
  const env = params.env ?? process.env;
  const fetchFn = params.fetchFn ?? fetch;
  const sleepFn = params.sleepFn ?? defaultSleep;
  const nowFn = params.nowFn ?? (() => Date.now());
  const startedMs = nowFn();
  const verifiedAt = new Date(startedMs).toISOString();

  const cfg = resolveBookingVerifyConfig(params.targetKey, env);
  const spokenId = extractSpokenIdFallback(
    params.spokenAppointmentId,
    params.agentCapturedDetails,
    params.wsSavedAppointment,
    params.transcript
  );

  const capturedPhoneRaw = getCapturedValue('phone', params.agentCapturedDetails, params.extractedFields);
  const queryPhone =
    normalizePhone10(capturedPhoneRaw !== '—' ? capturedPhoneRaw : '') ||
    normalizePhone10(params.scenario.persona.phone);

  const capturedDateRaw = getCapturedValue('date', params.agentCapturedDetails, params.extractedFields);
  const capturedDateIso = capturedDateRaw !== '—' ? normalizeDateISO(capturedDateRaw) : '';
  const queryDate =
    /^\d{4}-\d{2}-\d{2}$/.test(capturedDateIso)
      ? capturedDateIso
      : params.scenario.goal === 'reschedule' && params.scenario.persona.rescheduleToDateISO
        ? params.scenario.persona.rescheduleToDateISO
        : params.scenario.persona.dateISO;

  const callStartedMs = Date.parse(params.callStartedAt) || startedMs;
  const callEndedMs = Date.parse(params.callEndedAt) || startedMs;
  const windowStart = new Date(callStartedMs - CALL_WINDOW_PAD_MS).toISOString();
  const windowEnd = new Date(callEndedMs + CALL_WINDOW_PAD_MS).toISOString();

  const querySummaryParts = [
    spokenId ? `appointmentId=${spokenId}` : '',
    queryPhone ? `phone=${queryPhone}` : '',
    queryDate ? `date=${queryDate}` : '',
    `window=${windowStart}..${windowEnd}`,
  ].filter(Boolean);
  const querySummary = querySummaryParts.join(' | ');

  if (!cfg.configured || !cfg.baseUrl) {
    return {
      status: 'inconclusive',
      source: 'unconfigured',
      matchedBy: 'none',
      queryUsed: {
        appointmentId: spokenId,
        phone: queryPhone,
        dateISO: queryDate,
        windowStart,
        windowEnd,
        summary: querySummary,
      },
      attempts: 0,
      elapsedMs: 0,
      reason: cfg.reason || 'Database verification API is not configured.',
      fieldComparisons: buildBookingFieldComparisons({
        scenario: params.scenario,
        status: 'inconclusive',
        spokenAppointmentId: spokenId,
        agentCapturedDetails: params.agentCapturedDetails,
        extractedFields: params.extractedFields,
      }),
      verifiedAt,
    };
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  }

  const buildUrl = (qs: Record<string, string>): string => {
    const u = new URL(`${cfg.baseUrl}${cfg.apiPath}`);
    for (const [k, v] of Object.entries(qs)) {
      if (v) u.searchParams.set(k, v);
    }
    return u.toString();
  };

  const deadline = startedMs + cfg.pollTimeoutMs;
  let attempts = 0;
  let lastNetworkOrHttpError = '';
  let sawValidEmptyResponse = false;

  while (true) {
    if (params.abortSignal?.aborted) {
      return {
        status: 'inconclusive',
        source: cfg.apiPath,
        matchedBy: 'none',
        queryUsed: {
          appointmentId: spokenId,
          phone: queryPhone,
          dateISO: queryDate,
          windowStart,
          windowEnd,
          summary: querySummary,
        },
        attempts,
        elapsedMs: Math.max(0, nowFn() - startedMs),
        reason: 'DB verification aborted before completion.',
        fieldComparisons: buildBookingFieldComparisons({
          scenario: params.scenario,
          status: 'inconclusive',
          spokenAppointmentId: spokenId,
          agentCapturedDetails: params.agentCapturedDetails,
          extractedFields: params.extractedFields,
        }),
        verifiedAt: new Date(nowFn()).toISOString(),
      };
    }

    attempts += 1;
    let attemptSawValidEmpty = false;
    let attemptSawFatalAuth = '';
    let attemptSawEndpointMissing = '';

    // 1) Primary lookup by spoken Appointment ID
    if (spokenId) {
      const idUrl = buildUrl({
        appointmentId: spokenId,
        target: params.targetKey,
        windowStart,
        windowEnd,
      });
      try {
        const res = await fetchJsonWithTimeout(idUrl, headers, fetchFn, params.abortSignal);
        if (res.status === 401 || res.status === 403) {
          attemptSawFatalAuth = `Database API rejected credentials (HTTP ${res.status}). Check DEMO_API_TOKEN.`;
        } else if (res.status >= 200 && res.status < 300 && res.parseOk) {
          const extracted = extractRecordsFromPayload(res.json);
          const picked = pickBestCandidate(extracted.candidates, {
            appointmentId: spokenId,
            callStartedMs,
            callEndedMs,
          });
          if (picked) {
            return {
              status: 'found',
              source: cfg.apiPath,
              matchedBy: 'appointment-id',
              queryUsed: {
                appointmentId: spokenId,
                phone: queryPhone,
                dateISO: queryDate,
                windowStart,
                windowEnd,
                summary: `appointmentId=${spokenId}`,
              },
              attempts,
              elapsedMs: Math.max(0, nowFn() - startedMs),
              dbRecord: picked.record,
              fieldComparisons: buildBookingFieldComparisons({
                scenario: params.scenario,
                status: 'found',
                dbVerbatim: picked.verbatim,
                dbRecord: picked.record,
                spokenAppointmentId: spokenId,
                agentCapturedDetails: params.agentCapturedDetails,
                extractedFields: params.extractedFields,
              }),
              verifiedAt: new Date(nowFn()).toISOString(),
            };
          }
          attemptSawValidEmpty = true;
        } else if (res.status === 404) {
          if (res.parseOk && extractRecordsFromPayload(res.json).explicitEmpty) {
            attemptSawValidEmpty = true;
          } else {
            attemptSawEndpointMissing = `Database API returned HTTP 404 at ${cfg.apiPath}. Verify BOOKING_VERIFY_API_PATH.`;
          }
        } else if (res.status >= 500) {
          lastNetworkOrHttpError = `Database API error (HTTP ${res.status}).`;
        } else {
          lastNetworkOrHttpError = `Unexpected response from database API (HTTP ${res.status}).`;
        }
      } catch (err) {
        lastNetworkOrHttpError = redactSecret(
          `Database API unreachable: ${err instanceof Error ? err.message : String(err)}`,
          cfg.token
        );
      }
    }

    if (attemptSawFatalAuth) {
      return {
        status: 'inconclusive',
        source: cfg.apiPath,
        matchedBy: 'none',
        queryUsed: {
          appointmentId: spokenId,
          phone: queryPhone,
          dateISO: queryDate,
          windowStart,
          windowEnd,
          summary: querySummary,
        },
        attempts,
        elapsedMs: Math.max(0, nowFn() - startedMs),
        reason: attemptSawFatalAuth,
        fieldComparisons: buildBookingFieldComparisons({
          scenario: params.scenario,
          status: 'inconclusive',
          spokenAppointmentId: spokenId,
          agentCapturedDetails: params.agentCapturedDetails,
          extractedFields: params.extractedFields,
        }),
        verifiedAt: new Date(nowFn()).toISOString(),
      };
    }

    // 2) Fallback lookup by patient phone + appointment date + call time window
    if (queryPhone) {
      const fbUrl = buildUrl({
        phone: queryPhone,
        date: queryDate,
        windowStart,
        windowEnd,
        target: params.targetKey,
      });
      try {
        const res = await fetchJsonWithTimeout(fbUrl, headers, fetchFn, params.abortSignal);
        if (res.status === 401 || res.status === 403) {
          return {
            status: 'inconclusive',
            source: cfg.apiPath,
            matchedBy: 'none',
            queryUsed: {
              appointmentId: spokenId,
              phone: queryPhone,
              dateISO: queryDate,
              windowStart,
              windowEnd,
              summary: querySummary,
            },
            attempts,
            elapsedMs: Math.max(0, nowFn() - startedMs),
            reason: `Database API rejected credentials (HTTP ${res.status}). Check DEMO_API_TOKEN.`,
            fieldComparisons: buildBookingFieldComparisons({
              scenario: params.scenario,
              status: 'inconclusive',
              spokenAppointmentId: spokenId,
              agentCapturedDetails: params.agentCapturedDetails,
              extractedFields: params.extractedFields,
            }),
            verifiedAt: new Date(nowFn()).toISOString(),
          };
        }
        if (res.status >= 200 && res.status < 300 && res.parseOk) {
          const extracted = extractRecordsFromPayload(res.json);
          const picked = pickBestCandidate(extracted.candidates, {
            appointmentId: spokenId,
            callStartedMs,
            callEndedMs,
          });
          if (picked) {
            return {
              status: 'found',
              source: cfg.apiPath,
              matchedBy: 'phone-date-window',
              queryUsed: {
                appointmentId: spokenId,
                phone: queryPhone,
                dateISO: queryDate,
                windowStart,
                windowEnd,
                summary: `phone=${queryPhone} | date=${queryDate} | window=${windowStart}..${windowEnd}`,
              },
              attempts,
              elapsedMs: Math.max(0, nowFn() - startedMs),
              dbRecord: picked.record,
              fieldComparisons: buildBookingFieldComparisons({
                scenario: params.scenario,
                status: 'found',
                dbVerbatim: picked.verbatim,
                dbRecord: picked.record,
                spokenAppointmentId: spokenId,
                agentCapturedDetails: params.agentCapturedDetails,
                extractedFields: params.extractedFields,
              }),
              verifiedAt: new Date(nowFn()).toISOString(),
            };
          }
          attemptSawValidEmpty = true;
          attemptSawEndpointMissing = '';
        } else if (res.status === 404) {
          if (res.parseOk && extractRecordsFromPayload(res.json).explicitEmpty) {
            attemptSawValidEmpty = true;
          } else {
            attemptSawEndpointMissing = `Database API returned HTTP 404 at ${cfg.apiPath}. Verify BOOKING_VERIFY_API_PATH.`;
          }
        } else if (res.status >= 500) {
          lastNetworkOrHttpError = `Database API error (HTTP ${res.status}).`;
        } else {
          lastNetworkOrHttpError = `Unexpected response from database API (HTTP ${res.status}).`;
        }
      } catch (err) {
        lastNetworkOrHttpError = redactSecret(
          `Database API unreachable: ${err instanceof Error ? err.message : String(err)}`,
          cfg.token
        );
      }
    }

    if (attemptSawEndpointMissing && !attemptSawValidEmpty) {
      return {
        status: 'inconclusive',
        source: cfg.apiPath,
        matchedBy: 'none',
        queryUsed: {
          appointmentId: spokenId,
          phone: queryPhone,
          dateISO: queryDate,
          windowStart,
          windowEnd,
          summary: querySummary,
        },
        attempts,
        elapsedMs: Math.max(0, nowFn() - startedMs),
        reason: attemptSawEndpointMissing,
        fieldComparisons: buildBookingFieldComparisons({
          scenario: params.scenario,
          status: 'inconclusive',
          spokenAppointmentId: spokenId,
          agentCapturedDetails: params.agentCapturedDetails,
          extractedFields: params.extractedFields,
        }),
        verifiedAt: new Date(nowFn()).toISOString(),
      };
    }

    if (attemptSawValidEmpty) {
      sawValidEmptyResponse = true;
    }

    const remaining = deadline - nowFn();
    if (remaining <= 0) {
      break;
    }
    await sleepFn(Math.min(cfg.pollIntervalMs, remaining), params.abortSignal);
  }

  const elapsedMs = Math.max(0, nowFn() - startedMs);
  if (!sawValidEmptyResponse && lastNetworkOrHttpError) {
    return {
      status: 'inconclusive',
      source: cfg.apiPath,
      matchedBy: 'none',
      queryUsed: {
        appointmentId: spokenId,
        phone: queryPhone,
        dateISO: queryDate,
        windowStart,
        windowEnd,
        summary: querySummary,
      },
      attempts,
      elapsedMs,
      reason: redactSecret(lastNetworkOrHttpError, cfg.token),
      fieldComparisons: buildBookingFieldComparisons({
        scenario: params.scenario,
        status: 'inconclusive',
        spokenAppointmentId: spokenId,
        agentCapturedDetails: params.agentCapturedDetails,
        extractedFields: params.extractedFields,
      }),
      verifiedAt: new Date(nowFn()).toISOString(),
    };
  }

  return {
    status: 'not-found',
    source: cfg.apiPath,
    matchedBy: 'none',
    queryUsed: {
      appointmentId: spokenId,
      phone: queryPhone,
      dateISO: queryDate,
      windowStart,
      windowEnd,
      summary: querySummary,
    },
    attempts,
    elapsedMs,
    reason: `No record returned after ${attempts} attempt(s) over ${(elapsedMs / 1000).toFixed(1)}s. Query: ${querySummary}`,
    fieldComparisons: buildBookingFieldComparisons({
      scenario: params.scenario,
      status: 'not-found',
      spokenAppointmentId: spokenId,
      agentCapturedDetails: params.agentCapturedDetails,
      extractedFields: params.extractedFields,
    }),
    verifiedAt: new Date(nowFn()).toISOString(),
  };
}
