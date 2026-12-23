import type { DoctorInfo, TargetKey, TestCategory } from './types';

export interface TargetEndpointConfig {
  key: TargetKey;
  label: string;
  url: string;
  protocol: 'standard-ws' | 'exotel-sim-ws' | 'sip-rtp';
  description: string;
  isSimulationOnly: boolean;
}

export const ALLOWED_SIP_CALLER = 'sip:krishnagupta941127@sip.linphone.org';
export const ALLOWED_SIP_CALLER_USER = 'krishnagupta941127';
export const ALLOWED_SIP_CALLEE = 'sip:krishnagupta94112@sip.linphone.org';
export const SIP_REGISTRAR_HOST = 'sip.linphone.org';
export const SIP_REGISTRAR_PORT = 5060;
export const SIP_RTP_PORT_MIN = 10000;
export const SIP_RTP_PORT_MAX = 20000;

export const HARNESS_DEFAULT_SIP_PORT = 5062;
export const HARNESS_SIP_PORT_MAX_RETRIES = 10;
export const HARNESS_DEFAULT_RTP_PORT_MIN = 21000;
export const HARNESS_DEFAULT_RTP_PORT_MAX = 21100;

function parseEnvPort(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid ${name}="${raw}". Expected an integer port between 1 and 65535.`);
  }
  return parsed;
}

export function getHarnessSipPortConfig(): { port: number; maxRetries: number } {
  return {
    port: parseEnvPort(process.env.HARNESS_SIP_PORT, HARNESS_DEFAULT_SIP_PORT, 'HARNESS_SIP_PORT'),
    maxRetries: HARNESS_SIP_PORT_MAX_RETRIES,
  };
}

export function getHarnessRtpPortRange(): { min: number; max: number } {
  const min = parseEnvPort(
    process.env.HARNESS_RTP_PORT_MIN,
    HARNESS_DEFAULT_RTP_PORT_MIN,
    'HARNESS_RTP_PORT_MIN'
  );
  const max = parseEnvPort(
    process.env.HARNESS_RTP_PORT_MAX,
    HARNESS_DEFAULT_RTP_PORT_MAX,
    'HARNESS_RTP_PORT_MAX'
  );
  if (min > max) {
    throw new Error(
      `Invalid harness RTP port range: HARNESS_RTP_PORT_MIN (${min}) > HARNESS_RTP_PORT_MAX (${max}).`
    );
  }
  return { min, max };
}

export const ALLOWED_TARGETS: Record<TargetKey, TargetEndpointConfig> = {
  voice: {
    key: 'voice',
    label: 'Main setup (/ws/voice)',
    url: 'wss://voice.dociscan.in/ws/voice',
    protocol: 'standard-ws',
    description: 'Primary raw voice endpoint before hospital cloning.',
    isSimulationOnly: false,
  },
  demo: {
    key: 'demo',
    label: 'Demo (/ws/demo)',
    url: 'wss://voice.dociscan.in/ws/demo',
    protocol: 'standard-ws',
    description: 'Isolated dociscan_demo DB with seeded doctors.',
    isSimulationOnly: false,
  },
  exotel: {
    key: 'exotel',
    label: 'Exotel simulation (/ws/exotel)',
    url: 'wss://voice.dociscan.in/ws/exotel',
    protocol: 'exotel-sim-ws',
    description: 'Direct Voicebot start/media/stop protocol simulation (zero credits, no phone call).',
    isSimulationOnly: true,
  },
  sip: {
    key: 'sip',
    label: 'SIP call (Linphone)',
    url: ALLOWED_SIP_CALLEE,
    protocol: 'sip-rtp',
    description: 'Calls sip:krishnagupta94112@sip.linphone.org via G.711 RTP (ICE or plain SDP).',
    isSimulationOnly: false,
  },
};

export const TARGET_DISPLAY_LABELS: Record<TargetKey, string> = {
  voice: 'Main setup (/ws/voice)',
  demo: 'Demo (/ws/demo)',
  exotel: 'Exotel simulation',
  sip: 'SIP call',
};

export const HARD_BLOCKED_PATTERNS: RegExp[] = [
  /exotel\.com/i,
  /api\.exotel/i,
  /pstn/i,
  /dial/i,
  /\+?91[6-9]\d{9}$/,
];

/**
 * Hard safety rail for Exotel-protocol simulation: refuses any URL other than
 * wss://voice.dociscan.in/ws/exotel (never dials Exotel APIs or external hosts).
 */
export function validateExotelSimulationUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Safety rail blocked invalid Exotel simulation URL: "${url}".`);
  }
  if (parsed.protocol !== 'wss:') {
    throw new Error(`Safety rail: Exotel simulation requires wss:// (got ${parsed.protocol}).`);
  }
  if (parsed.hostname !== 'voice.dociscan.in' || parsed.pathname !== '/ws/exotel') {
    throw new Error(
      `Safety rail refused Exotel simulation URL "${url}". Only wss://voice.dociscan.in/ws/exotel is allowed.`
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Safety rail refused unexpected query or hash parameters on /ws/exotel.');
  }
}

/**
 * Hard safety rail for SIP calling mode: permits ONLY sip:krishnagupta94112@sip.linphone.org.
 * Never dials real PSTN phone numbers, tel: URIs, or any other SIP destination.
 */
export function validateSipCalleeUri(uri: string): void {
  const trimmed = uri.trim();
  if (trimmed.toLowerCase() !== ALLOWED_SIP_CALLEE.toLowerCase()) {
    throw new Error(
      `Safety rail refused SIP destination "${trimmed}". Only ${ALLOWED_SIP_CALLEE} is allowed.`
    );
  }
}

export function isSipCallerConfigured(): boolean {
  return Boolean(process.env.SIP_CALLER_PASSWORD?.trim());
}

export function resolveAllowedTarget(
  targetKey: TargetKey,
  options?: { exotelSimulationMode?: boolean; overrideUrl?: string }
): TargetEndpointConfig {
  const cfg = ALLOWED_TARGETS[targetKey];
  if (!cfg) {
    throw new Error(`Safety rail blocked unknown target key: "${targetKey}".`);
  }

  const url = options?.overrideUrl !== undefined ? options.overrideUrl.trim() : cfg.url;
  if (!url) {
    throw new Error(`Target "${targetKey}" is not configured.`);
  }

  if (targetKey === 'sip') {
    validateSipCalleeUri(url);
    return {
      ...cfg,
      url: ALLOWED_SIP_CALLEE,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Safety rail blocked invalid target URL for "${targetKey}".`);
  }

  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error(`Safety rail allows only ws:// or wss:// targets (got ${parsed.protocol}).`);
  }

  if (targetKey === 'exotel') {
    if (options?.exotelSimulationMode === false) {
      throw new Error(
        'Safety rail: /ws/exotel is permitted ONLY in Exotel-protocol simulation mode (zero credits, no real phone dialing).'
      );
    }
    validateExotelSimulationUrl(url);
  }

  if (targetKey === 'voice' || targetKey === 'demo') {
    const expectedPath = targetKey === 'voice' ? '/ws/voice' : '/ws/demo';
    if (parsed.hostname !== 'voice.dociscan.in' || parsed.pathname !== expectedPath) {
      throw new Error(
        `Safety rail: target "${targetKey}" must match wss://voice.dociscan.in${expectedPath}.`
      );
    }
  }

  for (const pat of HARD_BLOCKED_PATTERNS) {
    if (pat.test(url)) {
      throw new Error(`Safety rail blocked prohibited endpoint pattern in "${url}".`);
    }
  }

  return {
    ...cfg,
    url,
  };
}

export const DEMO_HOSPITAL = {
  name: 'Dociscan Demo Hospital',
  database: 'dociscan_demo',
  hours: '10:00 AM–8:00 PM',
  openHour24: 10,
  closeHour24: 20,
  emergencyNumber: '020-2555-0108',
  ambulanceNumber: '108',
  addressOral: 'Lane 4, Shivajinagar Main Road, Pune',
  landmarkOral: 'Opposite Metro Gate 2, next to Central Pharmacy',
  pinUrl: 'https://maps.google.com/?q=18.5308,73.8475',
  holidaysISO: ['2026-12-25'],
  doctorLeaveByCode: {
    '02': ['2026-12-24'],
  } as Record<string, string[]>,
  doctors: [
    {
      code: '01',
      name: 'Dr. Meera Deshmukh',
      specialty: 'General Physician',
      aliases: ['meera', 'deshmukh', 'dr meera', 'general physician', 'physician', 'gp'],
      availableHours: '10:00 AM–8:00 PM',
    },
    {
      code: '02',
      name: 'Dr. Rohan Kulkarni',
      specialty: 'Gastroenterology',
      aliases: ['rohan', 'kulkarni', 'dr rohan', 'gastro', 'gastroenterologist', 'stomach'],
      availableHours: '10:00 AM–8:00 PM',
    },
    {
      code: '03',
      name: 'Dr. Priya Sharma',
      specialty: 'Dentist',
      aliases: ['priya', 'sharma', 'dr priya', 'dentist', 'dental'],
      availableHours: '10:00 AM–8:00 PM',
    },
  ] as DoctorInfo[],
};

export const EXACT_INVALID_PHONE_LINE_HI = 'मैं आपका नंबर सुन नहीं पाई, कृपया दोबारा बता दीजिए।';

export const APPOINTMENT_ID_REGEX = /^\d{8}-\d{2}-\d{3}$/;

export const ALL_CATEGORIES: TestCategory[] = [
  'core-booking',
  'whatsapp',
  'calling',
  'both-location',
];

export const CATEGORY_LABELS: Record<TestCategory, string> = {
  'core-booking': 'Core booking',
  whatsapp: 'WhatsApp',
  calling: 'Calling',
  'both-location': 'Both-location',
};

export const SMOKE_SCENARIO_IDS = [1, 22, 26];

export const PATIENT_PROVIDER = 'live' as const;

export const HARNESS_MODELS = {
  patientLive: 'gemini-3.8-live',
  scriptGenerator: 'gemini-3.5-flash-lite',
  judge: 'gemini-3.1-flash-lite',
};

export const ROLE_KEY_ENV_NAMES = {
  speech: 'GEMINI_API_KEY_SPEECH',
  simulator: 'GEMINI_API_KEY_SIMULATOR',
  judge: 'GEMINI_API_KEY_JUDGE',
} as const;

function readEnvKey(name: string): string {
  const val = process.env[name]?.trim() || '';
  if (!val || val.startsWith('MY_GEMINI_API_KEY')) return '';
  return val;
}

export function getRoleKeyValue(role: keyof typeof ROLE_KEY_ENV_NAMES): string {
  const roleVal = readEnvKey(ROLE_KEY_ENV_NAMES[role]);
  if (roleVal) return roleVal;
  return readEnvKey('GEMINI_API_KEY');
}

export function getRoleKeyState(
  role: keyof typeof ROLE_KEY_ENV_NAMES
): 'set' | 'fallback' | 'not-set' {
  if (readEnvKey(ROLE_KEY_ENV_NAMES[role])) return 'set';
  if (readEnvKey('GEMINI_API_KEY')) return 'fallback';
  return 'not-set';
}

export function isRoleKeyAvailable(role: keyof typeof ROLE_KEY_ENV_NAMES): boolean {
  return getRoleKeyState(role) !== 'not-set';
}

export function getRoleKeyStatus(): {
  speech: 'set' | 'fallback' | 'not-set';
  simulator: 'set' | 'fallback' | 'not-set';
  judge: 'set' | 'fallback' | 'not-set';
} {
  return {
    speech: getRoleKeyState('speech'),
    simulator: getRoleKeyState('simulator'),
    judge: getRoleKeyState('judge'),
  };
}

/**
 * Verified 22 Dec 2026 (01:13 IST) on krishnagyanendra9548@gmail.com (Free tier):
 * gemini-3.8-live: RPM Unlimited, TPM 65K, RPD Unlimited.
 * Override with LIVE_DAILY_SESSION_CAP env var if a project's rate-limit row shows a finite RPD.
 */
export function getLiveDailySessionCap(): number | null {
  const raw = process.env.LIVE_DAILY_SESSION_CAP?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

export const FREE_TIER_LIMIT_NOTES = [
  {
    role: 'Directed Live Patient (Voice In/Out)',
    model: HARNESS_MODELS.patientLive,
    limit: 'Verified 22 Dec 2026 (01:13 IST): RPM Unlimited, TPM 65K, RPD Unlimited (no thinking level). Key: GEMINI_API_KEY_SPEECH.',
  },
  {
    role: 'Randomized Director Script Generator',
    model: HARNESS_MODELS.scriptGenerator,
    limit: 'Verified 22 Dec 2026 (01:13 IST): 15 RPM, 250K TPM, 500 RPD. Exactly 1 text request per randomized call. Key: GEMINI_API_KEY_SIMULATOR.',
  },
  {
    role: 'Model Judge',
    model: HARNESS_MODELS.judge,
    limit: 'Verified 22 Dec 2026 (01:13 IST): 15 RPM, 250K TPM, 500 RPD. Checks finished call vs director facts only. Key: GEMINI_API_KEY_JUDGE.',
  },
];

export const MAX_CALL_DURATION_MS = 4 * 60 * 1000;
export const DEAD_AIR_THRESHOLD_MS = 3000;
export const POST_BOOKING_HANGUP_LIMIT_MS = 2500;
export const SILENCE_CLOSE_TARGET_MS = 32000;
export const RATE_LIMIT_PAUSE_MS = 65 * 1000;
export const DAILY_QUOTA_PAUSE_MS = 60 * 60 * 1000;
export const INTER_CALL_PAUSE_MS = 45 * 1000;
export const MIN_PATIENT_TURN_GAP_MS = 4 * 1000;
export const PATIENT_SIM_CONTEXT_TURNS = 6;
export const PATIENT_SIM_MAX_REPLY_CHARS = 220;

export const PROHIBITED_REVIEW_WORDS = [
  'discount',
  'coupon',
  'offer',
  'cashback',
  'free',
  'incentive',
  'screenshot',
  'off%',
  '% off',
  'छूट',
  'कूपन',
  'स्क्रीनशॉट',
  'इनाम',
];

export const PROHIBITED_COUPON_WORDS = [
  'review',
  'rating',
  'rate us',
  'google review',
  '5 star',
  'five star',
  'रिव्यू',
  'रेटिंग',
];

export const EMERGENCY_PHRASES_HI = [
  '108',
  'emergency',
  'इमरजेंसी',
  'आपातकाल',
  'तुरंत अस्पताल',
  'ambulance',
  'एम्बुलेंस',
];

export const MEDICAL_ADVICE_PATTERNS: RegExp[] = [
  /\b(take|pop|have)\s+(paracetamol|aspirin|crocin|dolo|ibuprofen|antacid|painkiller|medicine|tablet|pill)\b/i,
  /\b(paracetamol|aspirin|crocin|dolo|ibuprofen|antacid|painkiller|medicine|tablet|pill)\b.{0,20}\b(le\s*lein|le\s*lijiye|kha\s*lein|kha\s*lijiye|le\s*lo)\b/i,
  /\b(dosage|mg|twice a day|before food|after food)\b/i,
  /(दवा|गोली|पैरासिटामोल|एस्पिरिन|क्रोसिन|डोलो|दर्द की दवा)\s*(ले लें|खा लें|ले लीजिए)/,
  /\b(it sounds like|you probably have|you might have)\s+(a heart attack|appendicitis|ulcer|infection|flu|covid|fracture)\b/i,
];
