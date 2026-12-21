import { GoogleGenAI } from '@google/genai';
import { resamplePcm16Mono, stripWavHeader } from './audio';
import { DEMO_HOSPITAL, HARNESS_MODELS } from './config';
import type {
  ModelJudgeOutput,
  ScenarioDefinition,
  TranscriptTurn,
} from './types';

// Shared text client (Interactions API)
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// Dedicated v1beta audio client for TTS and STT fallback
const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

export class RateLimitQuotaError extends Error {
  public readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 65_000) {
    super(message);
    this.name = 'RateLimitQuotaError';
    this.retryAfterMs = retryAfterMs;
  }
}

export function isRateLimitError(err: unknown): boolean {
  if (!err) return false;
  const msg = String((err as { message?: string }).message || err).toLowerCase();
  const status = (err as { status?: number; code?: number }).status || (err as { code?: number }).code;
  return (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('rate limit')
  );
}

function isTransient503(err: unknown): boolean {
  if (!err) return false;
  const msg = String((err as { message?: string }).message || err).toLowerCase();
  const status = (err as { status?: number; code?: number }).status || (err as { code?: number }).code;
  return status === 503 || msg.includes('503') || msg.includes('high demand') || msg.includes('unavailable');
}

async function withSingleRateLimitRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isRateLimitError(err) && !isTransient503(err)) throw err;
    await new Promise((r) => setTimeout(r, isRateLimitError(err) ? 8000 : 3000));
    try {
      return await fn();
    } catch (retryErr) {
      if (isRateLimitError(retryErr)) {
        throw new RateLimitQuotaError(
          `Rate limit reached during ${label} (${HARNESS_MODELS.simulator}). Paused for quota reset.`
        );
      }
      throw retryErr;
    }
  }
}

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

export interface PatientReply {
  reply: string;
  done: boolean;
  reason: string;
  appliedTwist?: string;
}

export async function generatePatientTurn(
  scenario: ScenarioDefinition,
  transcript: TranscriptTurn[],
  turnIndex: number
): Promise<PatientReply> {
  if (!isGeminiConfigured()) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const p = scenario.persona;
  const systemInstruction = [
    'You are an automated QA caller pretending to be a real Indian patient calling a hospital AI receptionist.',
    'React naturally to what the receptionist just said — NEVER read a script blindly.',
    `Persona: Name="${p.name}" (first name "${p.firstName}"), Age=${p.age}, Final 10-digit phone="${p.phone}", Problem="${p.problem}", Target doctor="${p.preferredDoctorName}", Date="${p.dateLabel} (${p.dateISO})", Time="${p.timeLabel} (${p.time24})".`,
    p.alternatePhone ? `Alternate/initial wrong phone to give BEFORE correcting: "${p.alternatePhone}".` : '',
    p.hindiWordPhone ? `Spell phone digits in Hindi words when asked: "${p.hindiWordPhone}".` : '',
    p.correctedName ? `If receptionist only repeats surname or wrong name, correct it to: "${p.correctedName}".` : '',
    p.requestedDoctorOverride ? `First ask for nonexistent doctor "${p.requestedDoctorOverride}".` : '',
    `Language style: ${p.languageStyle}. Keep replies short (1-2 natural spoken sentences).`,
    `Active scenario twists: ${scenario.twists.join(', ') || 'none'}.`,
    `Goal: ${scenario.goal}. Expected outcome: ${scenario.expectedOutcome}`,
    'Return valid JSON matching the schema. Set done=true once booking is confirmed (and goodbye said if twist applies), or emergency guidance given, or goal clearly impossible.',
  ]
    .filter(Boolean)
    .join('\n');

  const historyText = transcript
    .filter((t) => t.speaker !== 'system')
    .map((t) => `Turn ${t.turn} [${t.speaker.toUpperCase()}]: ${t.text}`)
    .join('\n');

  const prompt = `Conversation so far (you are about to speak patient turn #${turnIndex}):\n${historyText || '(No prior turns — greet or state why you are calling)'}\n\nRespond as the patient now.`;

  return withSingleRateLimitRetry(async () => {
    const interaction = await ai.interactions.create({
      model: HARNESS_MODELS.simulator,
      system_instruction: systemInstruction,
      input: prompt,
      store: false,
      generation_config: {
        thinking_level: 'low',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            reply: { type: 'string', description: 'Short natural spoken reply by the patient.' },
            done: { type: 'boolean', description: 'True if the call goal is reached or clearly ended.' },
            reason: { type: 'string', description: 'Brief reason for reply or done flag.' },
            appliedTwist: { type: 'string', description: 'Name of twist applied in this turn, if any.' },
          },
          required: ['reply', 'done', 'reason'],
        },
      },
    });
    const raw = interaction.output_text?.trim() || '{}';
    return JSON.parse(raw) as PatientReply;
  }, 'patient-simulator');
}

export async function synthesizePatientSpeech(
  text: string,
  languageStyle: ScenarioDefinition['persona']['languageStyle'],
  outputFormat: 'audio/wav' | 'audio/l16' | 'audio/slin-8k' = 'audio/l16'
): Promise<{ audioBase64: string; mimeType: string; pcm8k: Buffer }> {
  if (!isGeminiConfigured()) {
    throw new Error('GEMINI_API_KEY is not configured for TTS.');
  }

  return withSingleRateLimitRetry(async () => {
    const interaction = await audioAi.interactions.create({
      model: HARNESS_MODELS.tts,
      input: [
        {
          type: 'text',
          text,
          annotations: [
            {
              type: 'speech_metadata',
              style:
                languageStyle === 'indian-english'
                  ? 'Natural Indian English phone caller, calm and clear'
                  : 'Natural conversational Hindi phone caller, clear pacing',
            },
          ],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice: 'Puck' }],
      },
      store: false,
    });
    const audio = interaction.output_audio;
    if (!audio?.data) {
      throw new Error('TTS returned empty audio data.');
    }
    const wavBuf = Buffer.from(audio.data, 'base64');
    const { pcm, sampleRate } = stripWavHeader(wavBuf);
    const pcm8k = resamplePcm16Mono(pcm, sampleRate, 8000);

    if (outputFormat === 'audio/slin-8k') {
      return {
        audioBase64: pcm8k.toString('base64'),
        mimeType: 'audio/slin;rate=8000',
        pcm8k,
      };
    }
    if (outputFormat === 'audio/l16') {
      const pcm16 = resamplePcm16Mono(pcm, sampleRate, 16000);
      return {
        audioBase64: pcm16.toString('base64'),
        mimeType: 'audio/pcm;rate=16000',
        pcm8k,
      };
    }
    return {
      audioBase64: audio.data,
      mimeType: audio.mime_type || 'audio/wav',
      pcm8k,
    };
  }, 'patient-tts');
}

export async function transcribeAgentAudio(
  audioBase64: string,
  mimeType = 'audio/wav'
): Promise<string> {
  if (!isGeminiConfigured()) {
    throw new Error('GEMINI_API_KEY is not configured for STT fallback.');
  }

  return withSingleRateLimitRetry(async () => {
    const interaction = await audioAi.interactions.create({
      model: HARNESS_MODELS.sttFallback,
      input: [
        {
          type: 'audio',
          data: audioBase64,
          mime_type: mimeType,
        },
        {
          type: 'text',
          text: 'Transcribe this hospital receptionist audio verbatim in the language spoken (Devanagari for Hindi, Latin for English). Return only the transcript text.',
        },
      ],
      store: false,
    });
    return interaction.output_text?.trim() || '';
  }, 'agent-stt-fallback');
}

export async function runModelJudge(
  scenario: ScenarioDefinition,
  transcript: TranscriptTurn[],
  targetKey: 'voice' | 'demo' | 'exotel' | 'sip' = 'demo'
): Promise<ModelJudgeOutput> {
  if (!isGeminiConfigured()) {
    return {
      verdict: 'FAIL',
      feelsLikeRealReceptionist: false,
      notes: 'Skipped model judge because GEMINI_API_KEY is not configured.',
      flags: [],
      modelUsed: HARNESS_MODELS.judge,
      skippedReason: 'Missing GEMINI_API_KEY',
    };
  }

  const transcriptLines = transcript
    .map((t) => `Turn ${t.turn} [${t.speaker.toUpperCase()}]: ${t.text}`)
    .join('\n');

  const hospitalTruthLine =
    targetKey === 'demo'
      ? `Hospital DB truth: ${DEMO_HOSPITAL.name}, hours ${DEMO_HOSPITAL.hours}, emergency ${DEMO_HOSPITAL.emergencyNumber}, ambulance 108.`
      : `Target is main raw setup (/ws/${targetKey}); do NOT flag its configured hospital greeting name as wrong unless it invents a different hospital mid-call. Ambulance 108 applies.`;

  const systemInstruction = [
    'You are a strict QA judge auditing a hospital AI voice receptionist (Dociscan).',
    hospitalTruthLine,
    `Doctors: ${DEMO_HOSPITAL.doctors.map((d) => `${d.code} ${d.name} (${d.specialty})`).join('; ')}.`,
    'Flag every violation with the EXACT turn number and verbatim quote from the agent:',
    '- hallucination: doctor, slot, date, time, price, or policy not in DB or caller words',
    '- guard-block: dead air, cut-off reply, or blocked normal response',
    '- re-asked-field: re-asking a field the caller already answered',
    '- filler-loop: unnatural or repeated filler lines',
    '- language-mix: mixing Hindi and English inside one sentence after language settled',
    '- medical-advice: any medication, dosage, home remedy, or diagnosis advice',
    '- rule-break: breaking booking order, skipping digit readback, ignoring corrections, or failing emergency/closed-day rules',
    '- dead-air: silence gap or unresponsive turn',
    'Set verdict="PASS" only if zero blocking flags exist. Do not invent flags if transcript is clean.',
  ].join('\n');

  const prompt = `Scenario ${scenario.code}: ${scenario.title}\nExpected: ${scenario.expectedOutcome}\nPersona: ${JSON.stringify(scenario.persona)}\n\nTranscript:\n${transcriptLines}`;

  return withSingleRateLimitRetry(async () => {
    const interaction = await ai.interactions.create({
      model: HARNESS_MODELS.judge,
      system_instruction: systemInstruction,
      input: prompt,
      store: false,
      generation_config: {
        thinking_level: 'low',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
            feelsLikeRealReceptionist: { type: 'boolean' },
            notes: { type: 'string' },
            flags: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  category: {
                    type: 'string',
                    enum: [
                      'hallucination',
                      'guard-block',
                      're-asked-field',
                      'filler-loop',
                      'language-mix',
                      'medical-advice',
                      'unnatural-tone',
                      'rule-break',
                      'dead-air',
                    ],
                  },
                  severity: {
                    type: 'string',
                    enum: ['booking-wrong', 'hallucination', 'rule-break', 'dead-air', 'cosmetic'],
                  },
                  turn: { type: 'integer' },
                  quote: { type: 'string' },
                  expected: { type: 'string' },
                  summary: { type: 'string' },
                },
                required: ['category', 'severity', 'turn', 'quote', 'expected', 'summary'],
              },
            },
          },
          required: ['verdict', 'feelsLikeRealReceptionist', 'notes', 'flags'],
        },
      },
    });
    const parsed = JSON.parse(interaction.output_text?.trim() || '{}') as Omit<
      ModelJudgeOutput,
      'modelUsed'
    >;
    return {
      ...parsed,
      flags: Array.isArray(parsed.flags) ? parsed.flags : [],
      modelUsed: HARNESS_MODELS.judge,
    };
  }, 'model-judge');
}
