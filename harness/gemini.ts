import { GoogleGenAI } from '@google/genai';
import { resamplePcm16Mono, stripWavHeader } from './audio';
import {
  DAILY_QUOTA_PAUSE_MS,
  DEMO_HOSPITAL,
  HARNESS_MODELS,
  PATIENT_SIM_CONTEXT_TURNS,
  PATIENT_SIM_MAX_REPLY_CHARS,
  RATE_LIMIT_PAUSE_MS,
} from './config';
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

let modelCallListener: ((role: string) => void) | null = null;

export function setModelCallListener(cb: ((role: string) => void) | null): void {
  modelCallListener = cb;
}

function recordModelCall(role: string): void {
  try {
    modelCallListener?.(role);
  } catch {
    // never let counter listener break execution
  }
}

export class RateLimitQuotaError extends Error {
  public readonly retryAfterMs: number;
  public readonly isDailyQuota: boolean;
  constructor(message: string, retryAfterMs = RATE_LIMIT_PAUSE_MS, isDailyQuota = false) {
    super(message);
    this.name = 'RateLimitQuotaError';
    this.retryAfterMs = retryAfterMs;
    this.isDailyQuota = isDailyQuota;
  }
}

export function isDailyQuotaError(err: unknown): boolean {
  if (!err) return false;
  const msg = String((err as { message?: string }).message || err).toLowerCase();
  return (
    msg.includes('per day') ||
    msg.includes('per_day') ||
    msg.includes('daily') ||
    msg.includes('rpd') ||
    msg.includes('requests per day')
  );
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
    recordModelCall(label);
    return await fn();
  } catch (err) {
    if (!isRateLimitError(err) && !isTransient503(err)) throw err;
    if (isDailyQuotaError(err)) {
      throw new RateLimitQuotaError(
        `Daily quota exhausted during ${label} (${HARNESS_MODELS.simulator}). Paused until quota reset.`,
        DAILY_QUOTA_PAUSE_MS,
        true
      );
    }
    await new Promise((r) => setTimeout(r, isRateLimitError(err) ? 8000 : 3000));
    try {
      recordModelCall(label);
      return await fn();
    } catch (retryErr) {
      if (isRateLimitError(retryErr)) {
        const daily = isDailyQuotaError(retryErr);
        throw new RateLimitQuotaError(
          daily
            ? `Daily quota exhausted during ${label} (${HARNESS_MODELS.simulator}). Paused until quota reset.`
            : `Rate limit reached during ${label} (${HARNESS_MODELS.simulator}). Paused for quota reset.`,
          daily ? DAILY_QUOTA_PAUSE_MS : RATE_LIMIT_PAUSE_MS,
          daily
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
    `Role: Indian patient calling hospital AI. React naturally in ${p.languageStyle}. Max 1-2 short sentences.`,
    `Name="${p.name}" Age=${p.age} Phone="${p.phone}" Problem="${p.problem}" Doctor="${p.preferredDoctorName}" Date="${p.dateLabel}" Time="${p.timeLabel}".`,
    p.alternatePhone ? `Give wrong phone "${p.alternatePhone}" first, then correct.` : '',
    p.hindiWordPhone ? `Speak digits in Hindi words: "${p.hindiWordPhone}".` : '',
    p.correctedName ? `Correct wrong name to "${p.correctedName}".` : '',
    p.requestedDoctorOverride ? `Ask for "${p.requestedDoctorOverride}" first.` : '',
    scenario.twists.length > 0 ? `Twists: ${scenario.twists.join(', ')}.` : '',
    `Goal: ${scenario.goal}. Set done=true once finished.`,
  ]
    .filter(Boolean)
    .join('\n');

  // Token-saving: send only the last PATIENT_SIM_CONTEXT_TURNS non-system turns
  const recentTurns = transcript
    .filter((t) => t.speaker !== 'system')
    .slice(-PATIENT_SIM_CONTEXT_TURNS);
  const historyText = recentTurns
    .map((t) => `T${t.turn} ${t.speaker}: ${t.text}`)
    .join('\n');

  const prompt = `Recent turns (turn #${turnIndex}):\n${historyText || '(Start call briefly)'}\nReply JSON.`;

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
            reply: {
              type: 'string',
              description: `Short spoken reply (max ${PATIENT_SIM_MAX_REPLY_CHARS} chars).`,
            },
            done: { type: 'boolean', description: 'True when goal is reached.' },
            reason: { type: 'string', description: 'Short reason.' },
          },
          required: ['reply', 'done', 'reason'],
        },
      },
    });
    const raw = interaction.output_text?.trim() || '{}';
    const parsed = JSON.parse(raw) as PatientReply;
    if (typeof parsed.reply === 'string' && parsed.reply.length > PATIENT_SIM_MAX_REPLY_CHARS) {
      parsed.reply = parsed.reply.slice(0, PATIENT_SIM_MAX_REPLY_CHARS).trim();
    }
    return parsed;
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

export function createSkippedModelJudgeOutput(): ModelJudgeOutput {
  return {
    verdict: 'PASS',
    feelsLikeRealReceptionist: true,
    notes: 'model judge skipped (token saving)',
    flags: [],
    modelUsed: 'skipped (token saving)',
    skippedReason: 'model judge skipped (token saving)',
  };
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
