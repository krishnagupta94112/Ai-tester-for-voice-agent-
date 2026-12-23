import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import {
  DAILY_QUOTA_PAUSE_MS,
  DEMO_HOSPITAL,
  getRoleKeyValue,
  HARNESS_MODELS,
  isRoleKeyAvailable,
  RATE_LIMIT_PAUSE_MS,
} from './config';
import {
  assembleRandomizedDirectorScript,
  selectRandomizedScriptCandidate,
} from './director';
import type {
  DirectorScript,
  ModelJudgeOutput,
  PatientDeviation,
  ScenarioDefinition,
  SpeechMisheardItem,
  TranscriptTurn,
} from './types';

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

function getClient(role: 'speech' | 'simulator' | 'judge', apiVersion?: 'v1beta'): GoogleGenAI {
  const apiKey = getRoleKeyValue(role);
  if (!apiKey) {
    const envName =
      role === 'speech'
        ? 'GEMINI_API_KEY_SPEECH'
        : role === 'simulator'
          ? 'GEMINI_API_KEY_SIMULATOR'
          : 'GEMINI_API_KEY_JUDGE';
    throw new Error(`${envName} is not configured in the server environment.`);
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function withSingleRateLimitRetry<T>(
  fn: () => Promise<T>,
  label: string,
  modelName: string
): Promise<T> {
  try {
    recordModelCall(label);
    return await fn();
  } catch (err) {
    if (!isRateLimitError(err) && !isTransient503(err)) throw err;
    if (isDailyQuotaError(err)) {
      throw new RateLimitQuotaError(
        `Daily quota exhausted during ${label} (${modelName}). Paused until quota reset.`,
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
            ? `Daily quota exhausted during ${label} (${modelName}). Paused until quota reset.`
            : `Rate limit reached during ${label} (${modelName}). Paused for quota reset.`,
          daily ? DAILY_QUOTA_PAUSE_MS : RATE_LIMIT_PAUSE_MS,
          daily
        );
      }
      throw retryErr;
    }
  }
}

export function isGeminiConfigured(): boolean {
  return (
    isRoleKeyAvailable('speech') ||
    isRoleKeyAvailable('simulator') ||
    isRoleKeyAvailable('judge')
  );
}

export function isSpeechKeyConfigured(): boolean {
  return isRoleKeyAvailable('speech');
}

export function isSimulatorKeyConfigured(): boolean {
  return isRoleKeyAvailable('simulator');
}

export function isJudgeKeyConfigured(): boolean {
  return isRoleKeyAvailable('judge');
}

/**
 * Generates ONE randomized director script using gemini-3.5-flash-lite
 * (GEMINI_API_KEY_SIMULATOR). Exactly ONE text request per randomized call.
 */
export async function generateRandomizedDirectorScript(params: {
  roundNumber: number;
  indexInRound: number;
  lastComboKey?: string | null;
  seed?: number;
  generateTextFn?: (systemInstruction: string, prompt: string) => Promise<string>;
}): Promise<DirectorScript> {
  const candidate = selectRandomizedScriptCandidate(params);
  const f = candidate.personaFacts;
  const beatOutline = candidate.selectedBeatTemplates.map((b) => b.instruction(f));

  const systemInstruction =
    'You write concise, realistic ordered acting beats for a simulated Indian hospital caller. Return JSON only with {"beats": string[]}. Never invent new phone numbers, names, ages, or dates.';
  const prompt = [
    `Script ID: ${candidate.scriptId}`,
    `Persona facts (locked, do NOT change): Name=${f.name}, Age=${f.age}, Phone=${f.phone}${f.partialPhone ? `, PartialPhone=${f.partialPhone}` : ''}, Problem=${f.problem}, Doctor/Dept=${f.departmentOrDoctor}, Date=${f.dateLabel}, Time=${f.timeLabel}, Language=${f.language}.`,
    `Required beats to include in order (keep exact digits/facts):`,
    ...beatOutline.map((b, i) => `${i + 1}. ${b}`),
    'Output 4 to 6 crisp numbered beat sentences (no numbering prefix inside each string).',
  ].join('\n');

  if (params.generateTextFn) {
    recordModelCall('director-script-generator');
    const raw = await params.generateTextFn(systemInstruction, prompt);
    const parsed = JSON.parse(raw) as { beats?: string[] };
    return assembleRandomizedDirectorScript(
      candidate,
      Array.isArray(parsed.beats) ? parsed.beats : beatOutline,
      HARNESS_MODELS.scriptGenerator
    );
  }

  const simAi = getClient('simulator');
  return withSingleRateLimitRetry(
    async () => {
      const interaction = await simAi.interactions.create({
        model: HARNESS_MODELS.scriptGenerator,
        system_instruction: systemInstruction,
        input: prompt,
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              beats: {
                type: 'array',
                items: { type: 'string' },
                description: 'Ordered acting beats preserving exact persona facts and digits.',
              },
            },
            required: ['beats'],
          },
        },
      });
      const parsed = JSON.parse(interaction.output_text?.trim() || '{}') as { beats?: string[] };
      return assembleRandomizedDirectorScript(
        candidate,
        Array.isArray(parsed.beats) ? parsed.beats : beatOutline,
        HARNESS_MODELS.scriptGenerator
      );
    },
    'director-script-generator',
    HARNESS_MODELS.scriptGenerator
  );
}

export interface LivePatientSessionCallbacks {
  onAudio24k: (pcm24k: Buffer) => void;
  onPatientTranscript: (text: string) => void;
  onAgentTranscriptHeard: (text: string) => void;
  onInterrupted?: () => void;
  onTurnComplete?: () => void;
  onUnexpectedClose: (reason: string) => void;
}

export interface LivePatientSessionHandle {
  sendAgentPcm16k: (pcm16k: Buffer) => void;
  sendKickoffCue: () => void;
  close: () => void;
}

/**
 * Opens ONE directed Gemini Live session (gemini-3.8-live, key GEMINI_API_KEY_SPEECH).
 * Explicitly omits thinkingConfig (gemini-3.8-live rejects thinking level).
 */
export async function connectDirectedLivePatient(
  director: DirectorScript,
  callbacks: LivePatientSessionCallbacks
): Promise<LivePatientSessionHandle> {
  const liveAi = getClient('speech', 'v1beta');
  let closedByCaller = false;
  let patientBuf = '';
  let agentHeardBuf = '';

  const flushPatient = () => {
    const text = patientBuf.trim();
    patientBuf = '';
    if (text) callbacks.onPatientTranscript(text);
  };
  const flushAgentHeard = () => {
    const text = agentHeardBuf.trim();
    agentHeardBuf = '';
    if (text) callbacks.onAgentTranscriptHeard(text);
  };

  recordModelCall('live-patient-session');
  let session: Awaited<ReturnType<typeof liveAi.live.connect>>;
  try {
    session = await liveAi.live.connect({
      model: HARNESS_MODELS.patientLive,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } },
        },
        systemInstruction: director.systemInstruction,
        // NO thinkingConfig: gemini-3.8-live rejects thinking level
      },
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          const content = message.serverContent;
          if (content?.inputTranscription?.text) {
            agentHeardBuf += content.inputTranscription.text;
          }
          if (content?.outputTranscription?.text) {
            flushAgentHeard();
            patientBuf += content.outputTranscription.text;
          }
          for (const part of content?.modelTurn?.parts ?? []) {
            if (part.inlineData?.data) {
              callbacks.onAudio24k(Buffer.from(part.inlineData.data, 'base64'));
            }
          }
          if (content?.interrupted) {
            flushPatient();
            callbacks.onInterrupted?.();
          }
          if (content?.turnComplete) {
            flushAgentHeard();
            flushPatient();
            callbacks.onTurnComplete?.();
          }
        },
        onerror: (ev: unknown) => {
          if (closedByCaller) return;
          const msg = ev instanceof Error ? ev.message : String((ev as { message?: string })?.message || ev);
          callbacks.onUnexpectedClose(msg);
        },
        onclose: (ev: unknown) => {
          if (closedByCaller) return;
          const reason =
            (ev as { reason?: string; code?: number })?.reason ||
            `Live session closed (code ${(ev as { code?: number })?.code ?? 'unknown'})`;
          callbacks.onUnexpectedClose(reason);
        },
      },
    });
  } catch (err) {
    if (isRateLimitError(err)) {
      const daily = isDailyQuotaError(err);
      throw new RateLimitQuotaError(
        daily
          ? `Daily quota exhausted for Live patient (${HARNESS_MODELS.patientLive}). Paused until quota reset.`
          : `Rate limit reached for Live patient (${HARNESS_MODELS.patientLive}). Paused for quota reset.`,
        daily ? DAILY_QUOTA_PAUSE_MS : RATE_LIMIT_PAUSE_MS,
        daily
      );
    }
    throw err;
  }

  return {
    sendAgentPcm16k(pcm16k: Buffer) {
      if (closedByCaller || pcm16k.length === 0) return;
      try {
        session.sendRealtimeInput({
          audio: {
            data: pcm16k.toString('base64'),
            mimeType: 'audio/pcm;rate=16000',
          },
        });
      } catch (err) {
        if (!closedByCaller) {
          callbacks.onUnexpectedClose(err instanceof Error ? err.message : String(err));
        }
      }
    },
    sendKickoffCue() {
      if (closedByCaller) return;
      try {
        session.sendRealtimeInput({
          text: 'The call has just connected. Wait for the receptionist to speak first, or greet briefly only after hearing them.',
        });
      } catch {
        // non-fatal kickoff cue
      }
    },
    close() {
      closedByCaller = true;
      flushAgentHeard();
      flushPatient();
      try {
        session.close();
      } catch {
        // ignore close error
      }
    },
  };
}

export function createSkippedModelJudgeOutput(): ModelJudgeOutput {
  return {
    verdict: 'PASS',
    feelsLikeRealReceptionist: true,
    notes: 'model judge skipped (token saving)',
    flags: [],
    modelUsed: 'skipped (token saving)',
    skippedReason: 'model judge skipped (token saving)',
    patientDeviations: [],
    speechMisheard: [],
  };
}

/**
 * Checks finished transcript against the hospital rules AND director facts
 * using gemini-3.1-flash-lite (key GEMINI_API_KEY_JUDGE). Never writes scripts.
 */
export async function runModelJudge(
  scenario: ScenarioDefinition,
  transcript: TranscriptTurn[],
  targetKey: 'voice' | 'demo' | 'exotel' | 'sip' = 'demo',
  directorScript?: DirectorScript
): Promise<ModelJudgeOutput> {
  if (!isJudgeKeyConfigured()) {
    return {
      verdict: 'FAIL',
      feelsLikeRealReceptionist: false,
      notes: 'Skipped model judge because neither GEMINI_API_KEY_JUDGE nor GEMINI_API_KEY is configured.',
      flags: [],
      modelUsed: HARNESS_MODELS.judge,
      skippedReason: 'Missing GEMINI_API_KEY_JUDGE and GEMINI_API_KEY',
      patientDeviations: [],
      speechMisheard: [],
    };
  }

  const judgeAi = getClient('judge');
  const transcriptLines = transcript
    .map((t) => `Turn ${t.turn} [${t.speaker.toUpperCase()}]: ${t.text}`)
    .join('\n');

  const hospitalTruthLine =
    targetKey === 'demo'
      ? `Hospital DB truth: ${DEMO_HOSPITAL.name}, hours ${DEMO_HOSPITAL.hours}, emergency ${DEMO_HOSPITAL.emergencyNumber}, ambulance 108.`
      : `Target is /ws/${targetKey}; do NOT flag its configured hospital greeting name as wrong unless it invents a different hospital mid-call. Ambulance 108 applies.`;

  const directorFactsLine = directorScript
    ? `Director persona facts (intended): ${JSON.stringify(directorScript.personaFacts)}\nDirector beats: ${directorScript.beats.join(' | ')}`
    : `Scenario persona facts: ${JSON.stringify(scenario.persona)}`;

  const systemInstruction = [
    'You are a strict QA judge auditing a hospital AI voice receptionist (Dociscan). You NEVER write patient scripts.',
    hospitalTruthLine,
    `Doctors: ${DEMO_HOSPITAL.doctors.map((d) => `${d.code} ${d.name} (${d.specialty})`).join('; ')}.`,
    'Flag every AGENT violation with EXACT turn number and verbatim quote from the agent:',
    '- hallucination, guard-block, re-asked-field, filler-loop, language-mix, medical-advice, rule-break, dead-air',
    'SEPARATELY report non-agent-failure issues:',
    '- patientDeviations: if the PATIENT spoke a different name, age, phone number, or fact than the Director persona facts (excluding intentionally directed wrong/partial phone beats).',
    '- speechMisheard: if the PATIENT spoke the directed fact accurately, but the AGENT transcript shows a clear ASR mishear (e.g. near-match digit swap or name spelling drift).',
    'Set verdict="PASS" if zero agent-blame flags exist. Do not invent flags if transcript is clean.',
  ].join('\n');

  const prompt = `Scenario ${scenario.code}: ${scenario.title}\nExpected: ${scenario.expectedOutcome}\n${directorFactsLine}\n\nTranscript:\n${transcriptLines}`;

  return withSingleRateLimitRetry(
    async () => {
      const interaction = await judgeAi.interactions.create({
        model: HARNESS_MODELS.judge,
        system_instruction: systemInstruction,
        input: prompt,
        store: false,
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
              patientDeviations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    field: { type: 'string' },
                    directed: { type: 'string' },
                    spoken: { type: 'string' },
                    turn: { type: 'integer' },
                    summary: { type: 'string' },
                  },
                  required: ['field', 'directed', 'spoken', 'turn', 'summary'],
                },
              },
              speechMisheard: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    field: { type: 'string' },
                    intended: { type: 'string' },
                    agentHeard: { type: 'string' },
                    turn: { type: 'integer' },
                    summary: { type: 'string' },
                  },
                  required: ['field', 'intended', 'agentHeard', 'turn', 'summary'],
                },
              },
            },
            required: ['verdict', 'feelsLikeRealReceptionist', 'notes', 'flags'],
          },
        },
      });
      const parsed = JSON.parse(interaction.output_text?.trim() || '{}') as {
        verdict: 'PASS' | 'FAIL';
        feelsLikeRealReceptionist: boolean;
        notes: string;
        flags?: ModelJudgeOutput['flags'];
        patientDeviations?: PatientDeviation[];
        speechMisheard?: SpeechMisheardItem[];
      };
      return {
        verdict: parsed.verdict === 'FAIL' ? 'FAIL' : 'PASS',
        feelsLikeRealReceptionist: Boolean(parsed.feelsLikeRealReceptionist),
        notes: parsed.notes || '',
        flags: Array.isArray(parsed.flags) ? parsed.flags : [],
        patientDeviations: Array.isArray(parsed.patientDeviations) ? parsed.patientDeviations : [],
        speechMisheard: Array.isArray(parsed.speechMisheard) ? parsed.speechMisheard : [],
        modelUsed: HARNESS_MODELS.judge,
      };
    },
    'model-judge',
    HARNESS_MODELS.judge
  );
}
