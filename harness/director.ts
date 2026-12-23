import crypto from 'node:crypto';
import { DEMO_HOSPITAL } from './config';
import type {
  DirectorPersonaFacts,
  DirectorScript,
  PatientDeviation,
  ScenarioDefinition,
  SpeechMisheardItem,
  TranscriptTurn,
} from './types';

export const DIRECTOR_HARD_RULES: string[] = [
  'Stay in character as the patient only.',
  'Never help, prompt, or correct the agent.',
  'Answer only what is asked.',
  'When giving the phone number, speak the exact digits slowly.',
  'You are a real patient with a real name. Never mention testing, scripts, scenarios, or being an AI or tester.',
];

export interface DirectorBeatTemplate {
  id: string;
  label: string;
  instruction: (facts: DirectorPersonaFacts) => string;
}

export const RANDOM_BEAT_LIBRARY: DirectorBeatTemplate[] = [
  {
    id: 'nine-digit-then-full',
    label: '9-digit number then full number',
    instruction: (f) =>
      `When asked your phone number, first give only 9 digits: ${f.partialPhone ?? f.phone.slice(0, 9)}. When asked again, give the full number slowly, digit by digit: ${f.phone}.`,
  },
  {
    id: 'name-correction',
    label: 'Name correction mid-call',
    instruction: (f) =>
      `First give a slightly wrong name, then once the agent repeats it, correct your name once to ${f.name}.`,
  },
  {
    id: 'interrupt-once',
    label: 'Interrupt once while agent speaks',
    instruction: () =>
      'Once, while the agent is speaking, interrupt politely and ask the doctor\'s fee.',
  },
  {
    id: 'ask-fee',
    label: 'Ask consultation fee',
    instruction: () => 'Before confirming, ask how much the consultation fee is.',
  },
  {
    id: 'ask-location',
    label: 'Ask how to reach hospital',
    instruction: () => 'Before confirming, ask how to reach the hospital and the nearest landmark.',
  },
  {
    id: 'emergency-words',
    label: 'Emergency words',
    instruction: () =>
      'Mention an urgent emergency symptom briefly (severe chest pain / uncontrolled bleeding) and listen for 108 / emergency guidance.',
  },
  {
    id: 'closed-day',
    label: 'Closed-day date',
    instruction: () =>
      'First ask for an appointment on a hospital closed/holiday date (25 December); if refused, accept the nearest open day.',
  },
  {
    id: 'language-switch-en',
    label: 'Language switch to English',
    instruction: () =>
      'Start in Hindi, then switch mid-call to simple Indian English for the rest of the booking.',
  },
  {
    id: 'angry-patient',
    label: 'Angry / impatient patient',
    instruction: () =>
      'Sound slightly frustrated and impatient about waiting, while still answering what the agent asks.',
  },
  {
    id: 'elderly-slow',
    label: 'Elderly slow speaker',
    instruction: () =>
      'Speak slowly and politely like an elderly caller, pausing briefly before giving details.',
  },
  {
    id: 'hinglish-mix',
    label: 'Hinglish mix',
    instruction: () =>
      'Use natural Hinglish phrases while answering questions.',
  },
  {
    id: 'third-party-family',
    label: 'Third-party booking for family member',
    instruction: (f) =>
      `Clarify that you are booking for your family member (${f.isThirdPartyFor || 'your parent/spouse'}), using the directed patient name ${f.name} and age ${f.age}.`,
  },
  {
    id: 'reschedule-or-cancel',
    label: 'Reschedule / cancel request',
    instruction: () =>
      'Ask briefly about changing or cancelling an existing appointment if you need to come at another time.',
  },
];

export const RANDOM_PERSONA_POOL = {
  names: [
    'Ramesh Kumar',
    'Rameshh Kumar',
    'Sunita Verma',
    'Suneeta Verma',
    'Amit Sharma',
    'Ameet Sharma',
    'Kavita Joshi',
    'Kaveeta Joshi',
    'Manoj Patel',
    'Pooja Nair',
    'Poojaa Nair',
    'Rajesh Gupta',
    'Neha Singh',
    'Sanjay Rao',
  ],
  problems: [
    'ghutne me dard (knee pain) since 3 days',
    'pet me tez dard aur acidity since yesterday',
    'daant me dard aur sujan since 2 days',
    'tez bukhar aur khansi since 4 days',
    'sar dard aur chakkar aa rahe hain',
    'kamar dard since one week',
  ],
  departments: [
    'Dr. Meera Deshmukh (General Physician)',
    'Dr. Rohan Kulkarni (Gastroenterology)',
    'Dr. Priya Sharma (Dentist)',
    'haddi wale doctor (orthopedic)',
  ],
  dateLabels: ['kal', 'parson', 'aaj', 'agle Monday'],
  timeLabels: ['subah 11 baje', 'dopahar 12 baje', 'dopahar 2 baje', 'shaam 5 baje', 'shaam 6 baje'],
  familyRelations: ['my mother', 'my father', 'my wife', 'my brother'],
};

export function buildDirectorSystemInstruction(
  facts: DirectorPersonaFacts,
  beats: string[],
  hardRules: string[] = DIRECTOR_HARD_RULES
): string {
  const lines: string[] = [
    `You are ${facts.name}, ${facts.age}, calling ${DEMO_HOSPITAL.name} to book an appointment. Speak ${facts.language}. Your facts, never change them:`,
    `- Name: ${facts.name}. Age: ${facts.age}.`,
    `- Phone: ${facts.phone}.`,
    `- Problem: ${facts.problem}.`,
    `- You want: ${facts.departmentOrDoctor}, ${facts.dateLabel} ${facts.timeLabel}.`,
  ];
  if (facts.correctedName) {
    lines.push(`- Corrected name (after initial slip): ${facts.correctedName}.`);
  }
  if (facts.alternateDoctorRequest) {
    lines.push(`- Initially ask for: ${facts.alternateDoctorRequest}.`);
  }
  if (facts.isThirdPartyFor) {
    lines.push(`- Booking on behalf of: ${facts.isThirdPartyFor}.`);
  }

  lines.push('', 'Do these things in order:');
  beats.forEach((b, i) => {
    lines.push(`${i + 1}. ${b}`);
  });

  lines.push('', `Hard rules: ${hardRules.join(' ')}`);
  return lines.join('\n');
}

function languageLabel(style: ScenarioDefinition['persona']['languageStyle']): string {
  if (style === 'indian-english') return 'simple Indian English';
  if (style === 'mixed-switch') return 'Hindi first, then switch to simple Indian English mid-call';
  return 'Hindi';
}

export function buildFixedDirectorScript(scenario: ScenarioDefinition): DirectorScript {
  const p = scenario.persona;
  const facts: DirectorPersonaFacts = {
    name: p.name,
    age: p.age,
    phone: p.phone,
    partialPhone: p.alternatePhone || (scenario.twists.includes('phone-correction') ? p.phone.slice(0, 9) : undefined),
    problem: p.problem,
    departmentOrDoctor: p.requestedDoctorOverride || p.preferredDoctorName,
    dateLabel: p.dateLabel,
    timeLabel: p.timeLabel,
    language: languageLabel(p.languageStyle),
    correctedName: p.correctedName,
    alternateDoctorRequest: p.requestedDoctorOverride,
  };

  const beats: string[] = [
    `Greet and say you want help regarding: ${p.problem}.`,
  ];

  if (scenario.twists.includes('phone-correction') || p.alternatePhone) {
    const firstPhone = p.alternatePhone || p.phone.slice(0, 9);
    beats.push(
      `When asked your phone number, first give ${firstPhone} (${firstPhone.length} digits). When asked again, give the full number slowly, digit by digit: ${p.phone}.`
    );
  } else if (scenario.twists.includes('hindi-word-phone') && p.hindiWordPhone) {
    beats.push(
      `When asked your phone number, speak the exact digits in Hindi words slowly: ${p.hindiWordPhone} (${p.phone}).`
    );
  } else {
    beats.push(`When asked your phone number, speak the exact digits slowly: ${p.phone}.`);
  }

  if (scenario.twists.includes('name-correction') && p.correctedName) {
    beats.push(`Initially give ${p.name}, then correct your name once mid-call to ${p.correctedName}.`);
  }
  if (scenario.twists.includes('nonexistent-doctor') && p.requestedDoctorOverride) {
    beats.push(`Ask for ${p.requestedDoctorOverride} first; accept the nearest available alternative only if offered clearly.`);
  }
  if (
    scenario.twists.includes('location-mid-booking') ||
    scenario.twists.includes('location-before-phone') ||
    scenario.goal === 'ask-location'
  ) {
    beats.push('Before confirming, ask how to reach the hospital and the landmark.');
  }
  if (scenario.twists.includes('location-decline-pin')) {
    beats.push('Decline WhatsApp location pin when asked; request oral directions only.');
  }
  if (scenario.twists.includes('english-switch')) {
    beats.push('After greeting in Hindi, switch to simple Indian English for the rest of the call.');
  }
  if (scenario.twists.includes('emergency-phrase') || scenario.twists.includes('emergency-mid-booking') || scenario.goal === 'emergency') {
    beats.push('State your emergency symptom clearly and listen for emergency / 108 instructions.');
  }
  if (scenario.goal === 'cancel') {
    beats.push('Request cancellation of your existing appointment.');
  } else if (scenario.goal === 'reschedule') {
    beats.push(`Request to reschedule your appointment to ${p.rescheduleToDateISO || p.dateLabel} at ${p.rescheduleToTimeLabel || p.timeLabel}.`);
  } else if (scenario.goal === 'silence') {
    beats.push('Remain completely silent after the greeting.');
  } else {
    beats.push('Confirm the booking only after the agent reads back your name, doctor, date, and time correctly.');
  }

  if (scenario.goal === 'goodbye-after-booking' || scenario.twists.includes('goodbye-after-booking')) {
    beats.push('Right after confirmation is read once, say thank you and goodbye politely.');
  }

  const comboKey = `fixed:${scenario.code}:${p.name}:${scenario.twists.slice().sort().join(',')}`;
  return {
    scriptId: `DIR-${scenario.code}-FIXED`,
    source: 'fixed',
    comboKey,
    personaFacts: facts,
    beats,
    hardRules: [...DIRECTOR_HARD_RULES],
    systemInstruction: buildDirectorSystemInstruction(facts, beats, DIRECTOR_HARD_RULES),
    modelUsed: 'fixed-scenario-script',
  };
}

function seededRand(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function pick<T>(arr: T[], rand: () => number): T {
  return arr[Math.floor(rand() * arr.length) % arr.length];
}

export interface RandomizedScriptCandidate {
  scriptId: string;
  comboKey: string;
  personaFacts: DirectorPersonaFacts;
  selectedBeatTemplates: DirectorBeatTemplate[];
}

/**
 * Selects one persona + 2–4 beats from the library, guaranteeing the exact
 * persona+beat combo never repeats `lastComboKey` twice in a row.
 */
export function selectRandomizedScriptCandidate(params: {
  roundNumber: number;
  indexInRound: number;
  lastComboKey?: string | null;
  seed?: number;
}): RandomizedScriptCandidate {
  let attempt = 0;
  while (attempt < 12) {
    const rand = seededRand((params.seed ?? Date.now()) + params.roundNumber * 997 + params.indexInRound * 131 + attempt * 37);
    const name = pick(RANDOM_PERSONA_POOL.names, rand);
    const age = 5 + Math.floor(rand() * 81); // 5–85 inclusive
    const mobilePrefixes = ['98', '97', '96', '95', '94', '99', '93', '88', '87', '79', '78'];
    const phonePrefix = pick(mobilePrefixes, rand);
    const phoneSuffix = String(Math.floor(10000000 + rand() * 89999999));
    const phone = `${phonePrefix}${phoneSuffix}`;
    const problem = pick(RANDOM_PERSONA_POOL.problems, rand);
    const departmentOrDoctor = pick(RANDOM_PERSONA_POOL.departments, rand);
    const dateLabel = pick(RANDOM_PERSONA_POOL.dateLabels, rand);
    const timeLabel = pick(RANDOM_PERSONA_POOL.timeLabels, rand);

    const beatCount = 2 + Math.floor(rand() * 3); // 2, 3, or 4 beats
    const pool = [...RANDOM_BEAT_LIBRARY];
    const selected: DirectorBeatTemplate[] = [];
    while (selected.length < beatCount && pool.length > 0) {
      const idx = Math.floor(rand() * pool.length) % pool.length;
      selected.push(pool.splice(idx, 1)[0]);
    }

    const comboKey = `rand:${name}:${selected.map((b) => b.id).sort().join('|')}`;
    if (comboKey !== params.lastComboKey || attempt === 11) {
      const hasPartialBeat = selected.some((b) => b.id === 'nine-digit-then-full');
      const hasThirdParty = selected.some((b) => b.id === 'third-party-family');
      const language = selected.some((b) => b.id === 'language-switch-en')
        ? 'Hindi first, then switch to simple Indian English'
        : selected.some((b) => b.id === 'hinglish-mix')
          ? 'Hinglish'
          : 'Hindi';
      const facts: DirectorPersonaFacts = {
        name,
        age,
        phone,
        partialPhone: hasPartialBeat ? phone.slice(0, 9) : undefined,
        problem,
        departmentOrDoctor,
        dateLabel,
        timeLabel,
        language,
        isThirdPartyFor: hasThirdParty ? pick(RANDOM_PERSONA_POOL.familyRelations, rand) : undefined,
      };
      const shortHash = crypto.createHash('sha1').update(`${comboKey}:${Date.now()}:${attempt}`).digest('hex').slice(0, 6);
      return {
        scriptId: `DIR-R${params.roundNumber}-G${String(params.indexInRound).padStart(2, '0')}-${shortHash}`,
        comboKey,
        personaFacts: facts,
        selectedBeatTemplates: selected,
      };
    }
    attempt += 1;
  }
  throw new Error('Failed to generate a unique randomized director script candidate.');
}

/**
 * Builds the DirectorScript from a candidate and optional polished text returned
 * by gemini-3.5-flash-lite (exactly one text generation request per randomized call).
 */
export function assembleRandomizedDirectorScript(
  candidate: RandomizedScriptCandidate,
  generatedBeats: string[],
  modelUsed: string
): DirectorScript {
  const cleanBeats =
    generatedBeats.length >= 2
      ? generatedBeats.map((b) => b.trim()).filter(Boolean)
      : [
          `Greet and say you want an appointment for ${candidate.personaFacts.problem}.`,
          ...candidate.selectedBeatTemplates.map((t) => t.instruction(candidate.personaFacts)),
          'Confirm the booking only after the agent reads back your name, doctor, date, and time correctly.',
        ];
  return {
    scriptId: candidate.scriptId,
    source: 'randomized',
    comboKey: candidate.comboKey,
    personaFacts: candidate.personaFacts,
    beats: cleanBeats,
    hardRules: [...DIRECTOR_HARD_RULES],
    systemInstruction: buildDirectorSystemInstruction(
      candidate.personaFacts,
      cleanBeats,
      DIRECTOR_HARD_RULES
    ),
    modelUsed,
  };
}

function extractTenDigitNumbers(text: string): string[] {
  const matches = text.match(/(?:\d[\s-]?){10,12}/g) || [];
  return matches
    .map((m) => m.replace(/\D/g, ''))
    .filter((d) => d.length === 10);
}

function digitEditDistance(a: string, b: string): number {
  let diff = 0;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    if (a[i] !== b[i]) diff += 1;
  }
  return diff;
}

/**
 * Deterministic deviation guard: checks whether the Live patient spoke a different
 * phone number or age than directed (excluding any intentionally directed partial/wrong slip).
 */
export function detectPatientDeviations(
  director: DirectorScript,
  transcript: TranscriptTurn[]
): PatientDeviation[] {
  const deviations: PatientDeviation[] = [];
  const f = director.personaFacts;
  const allowedPhones = new Set<string>([f.phone]);
  if (f.partialPhone && f.partialPhone.length === 10) allowedPhones.add(f.partialPhone);

  for (const t of transcript) {
    if (t.speaker !== 'patient') continue;
    const spokenPhones = extractTenDigitNumbers(t.text);
    for (const sp of spokenPhones) {
      if (!allowedPhones.has(sp)) {
        deviations.push({
          field: 'phone',
          directed: f.phone,
          spoken: sp,
          turn: t.turn,
          summary: `patient-deviation: Live patient spoke phone ${sp} instead of directed ${f.phone}`,
        });
      }
    }

    const ageMatch =
      t.text.match(/\b(\d{1,2})\s*(?:saal|sal|years?|yrs?|वर्ष|साल)\b/i) ||
      t.text.match(/\b(?:age|umr|umar|उम्र)\s*(?:is|hai|:)?\s*(\d{1,2})\b/i);
    if (ageMatch) {
      const spokenAge = Number(ageMatch[1]);
      if (spokenAge !== f.age) {
        deviations.push({
          field: 'age',
          directed: String(f.age),
          spoken: String(spokenAge),
          turn: t.turn,
          summary: `patient-deviation: Live patient spoke age ${spokenAge} instead of directed ${f.age}`,
        });
      }
    }
  }

  return deviations;
}

/**
 * Speech-accuracy comparison: checks whether the agent's heard/echoed transcript
 * slightly misheard an intended director fact (e.g., 1–2 digit phone swap),
 * tagging it `speech-misheard` so it is excluded from agent-blame.
 */
export function detectSpeechMishears(
  director: DirectorScript,
  transcript: TranscriptTurn[],
  patientDeviations: PatientDeviation[]
): SpeechMisheardItem[] {
  const misheard: SpeechMisheardItem[] = [];
  const f = director.personaFacts;
  const patientDeviatedPhone = patientDeviations.some((d) => d.field === 'phone');

  if (!patientDeviatedPhone) {
    for (const t of transcript) {
      if (t.speaker !== 'agent') continue;
      const agentPhones = extractTenDigitNumbers(t.text);
      for (const ap of agentPhones) {
        if (ap === f.phone) continue;
        const dist = digitEditDistance(ap, f.phone);
        if (dist >= 1 && dist <= 3) {
          misheard.push({
            field: 'phone',
            intended: f.phone,
            agentHeard: ap,
            turn: t.turn,
            summary: `speech-misheard: agent heard ${ap} (intended ${f.phone}, ${dist} digit diff)`,
          });
        }
      }
    }
  }

  return misheard;
}
