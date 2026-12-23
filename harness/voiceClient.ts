import WebSocket from 'ws';
import crypto from 'node:crypto';
import {
  buildMixedCallWav,
  EXOTEL_CHUNK_BYTES,
  EXOTEL_SAMPLE_RATE,
  resamplePcm16Mono,
  type AudioSegment,
} from './audio';
import {
  APPOINTMENT_ID_REGEX,
  MAX_CALL_DURATION_MS,
  resolveAllowedTarget,
  TARGET_DISPLAY_LABELS,
} from './config';
import { buildFixedDirectorScript } from './director';
import {
  connectDirectedLivePatient,
  isSpeechKeyConfigured,
  type LivePatientSessionHandle,
} from './gemini';
import { evaluateMidCallFlags, extractFieldsFromTranscript } from './liveTracker';
import type {
  AudioSampleRateLog,
  AudioTimingMetrics,
  DirectorScript,
  ExotelEventShapeLog,
  LiveCallState,
  MidCallFlag,
  SavedAppointmentRecord,
  ScenarioDefinition,
  TargetKey,
  TranscriptTurn,
  TransportCloseInfo,
  WhatsAppMessageLog,
} from './types';

export const LIVE_WS_OUT_SAMPLE_RATE = 16000;
export const LIVE_WS_FRAME_MS = 100;
export const LIVE_WS_CHUNK_BYTES = Math.round(LIVE_WS_OUT_SAMPLE_RATE * (LIVE_WS_FRAME_MS / 1000)) * 2; // 3200 bytes = 100ms at 16kHz PCM16 mono

const JITTER_LONG_TURN_PREFILL_BYTES_24K = 24000 * 2 * 4; // 4.0s at 24kHz PCM16 mono
const JITTER_STALL_FLUSH_MS = 3500; // flush partial Live utterance if stalled >3.5s

export function parseSampleRateFromMimeType(mime: unknown, fallbackHz: number): number {
  if (typeof mime !== 'string') return fallbackHz;
  const m = mime.match(/rate\s*=\s*(\d{4,6})/i);
  if (!m) return fallbackHz;
  const rate = Number(m[1]);
  return Number.isFinite(rate) && rate >= 4000 && rate <= 48000 ? rate : fallbackHz;
}

/**
 * Extracts a spoken/written Appointment ID from agent transcript or details.
 * Matches canonical YYYYMMDD-DOC-SEQ as well as common hospital ID formats.
 */
export function extractAppointmentIdFromText(text: string): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  const canonicalMatch = trimmed.match(/\b(\d{8}-\d{2}-\d{3})\b/);
  if (canonicalMatch && APPOINTMENT_ID_REGEX.test(canonicalMatch[1])) {
    return canonicalMatch[1];
  }
  const altMatch = trimmed.match(/\b((?:20\d{6}|APT|BK)[-_][A-Z0-9]{2,10}[-_][A-Z0-9]{2,10}|(?:APT|BK)[-_]?\d{4,10})\b/i);
  if (altMatch) {
    return altMatch[1].toUpperCase();
  }
  return null;
}

/**
 * Tracks continuous per-utterance outbound frame pacing metrics without
 * conflating normal agent speaking time with pacer stalls.
 */
export class AudioTimingTracker {
  private framesSent = 0;
  private gapSumMs = 0;
  private gapCount = 0;
  private maxInterFrameGapMs = 0;
  private gapsOver250MsCount = 0;
  private bufferUnderruns = 0;
  private midUtteranceSilenceFrames = 0;
  private patientAudioMsDropped = 0;
  private turnStartToFirstAudioMs: number[] = [];
  private intraUtteranceGapsOver1s: number[] = [];
  private lastUtteranceFrameAt: number | null = null;

  public startNewUtteranceStream(): void {
    this.lastUtteranceFrameAt = null;
  }

  public recordFrameSent(nowMs: number, isSilence: boolean, midUtterance: boolean): void {
    this.framesSent += 1;
    if (isSilence && midUtterance) {
      this.midUtteranceSilenceFrames += 1;
    }
    if (this.lastUtteranceFrameAt !== null) {
      const gap = Math.max(0, nowMs - this.lastUtteranceFrameAt);
      this.gapSumMs += gap;
      this.gapCount += 1;
      if (gap > this.maxInterFrameGapMs) {
        this.maxInterFrameGapMs = gap;
      }
      if (gap > 250) {
        this.gapsOver250MsCount += 1;
      }
    }
    this.lastUtteranceFrameAt = nowMs;
  }

  public recordUnderrun(): void {
    this.bufferUnderruns += 1;
  }

  public recordDroppedAudioMs(ms: number): void {
    if (ms > 0) {
      this.patientAudioMsDropped += Math.round(ms);
    }
  }

  public recordTurnStartToFirstAudio(ms: number): void {
    if (ms >= 0 && Number.isFinite(ms)) {
      this.turnStartToFirstAudioMs.push(Math.round(ms));
    }
  }

  public recordIntraUtteranceGap(gapMs: number): void {
    if (gapMs > 1000 && Number.isFinite(gapMs)) {
      this.intraUtteranceGapsOver1s.push(Math.round(gapMs));
    }
  }

  public snapshot(): AudioTimingMetrics {
    return {
      framesSent: this.framesSent,
      meanInterFrameGapMs: this.gapCount > 0 ? Math.round(this.gapSumMs / this.gapCount) : 0,
      maxInterFrameGapMs: Math.round(this.maxInterFrameGapMs),
      gapsOver250MsCount: this.gapsOver250MsCount,
      bufferUnderruns: this.bufferUnderruns,
      midUtteranceSilenceFrames: this.midUtteranceSilenceFrames,
      patientAudioMsDropped: this.patientAudioMsDropped,
      patientStallsOver1sCount: this.intraUtteranceGapsOver1s.length,
      turnStartToFirstAudioMs: [...this.turnStartToFirstAudioMs],
      intraUtteranceGapsOver1s: [...this.intraUtteranceGapsOver1s],
    };
  }
}

export interface VoiceCallOutcome {
  transportMode: 'live-ws' | 'exotel-sim-ws' | 'unreachable';
  transcriptSourceNote: string;
  transcript: TranscriptTurn[];
  savedAppointment: SavedAppointmentRecord | null;
  whatsappLogs: WhatsAppMessageLog[];
  emergencyDetected: boolean;
  maxGapMs: number;
  hangupLatencyMs?: number;
  errorMessage?: string;
  mixedWavBuffer: Buffer | null;
  exotelEvents: ExotelEventShapeLog[];
  midCallFlags: MidCallFlag[];
  extractedFields: LiveCallState['extractedFields'];
  stoppedByOwner?: boolean;
  scriptId: string;
  directorScript: DirectorScript;
  patientSessionLost?: boolean;
  agentSessionId?: string;
  audioSampleRates?: AudioSampleRateLog;
  audioTimingMetrics?: AudioTimingMetrics;
  transportCloseInfo?: TransportCloseInfo;
  spokenAppointmentId?: string;
  agentCapturedDetails?: Record<string, unknown>;
}

interface QueuedUtterance {
  pcmOut: Buffer;
  complete: boolean;
}

/**
 * Connects strictly to an allowlisted WebSocket target and bridges audio directly
 * to a single directed gemini-3.8-live patient session using a jitter buffer +
 * drift-free 100ms wall-clock pacing clock.
 * - /ws/voice (Main setup): Live 24k -> 16k PCM16 mono (100ms/3200B), Agent 24k -> 16k PCM16 mono
 * - /ws/demo (Isolated demo DB): Live 24k -> 16k PCM16 mono (100ms/3200B), Agent 24k -> 16k PCM16 mono
 * - /ws/exotel (simulation only): Live 24k -> 8k raw/slin (100ms/1600B), Agent 8k -> 16k PCM16 mono
 */
export async function executeVoiceCall(
  scenario: ScenarioDefinition,
  targetKey: TargetKey,
  options?: {
    directorScript?: DirectorScript;
    onLiveUpdate?: (live: LiveCallState) => void;
    exotelOverrideUrlForSafetyTest?: string;
    abortSignal?: AbortSignal;
  }
): Promise<VoiceCallOutcome> {
  const target = resolveAllowedTarget(targetKey, {
    exotelSimulationMode: true,
    overrideUrl: options?.exotelOverrideUrlForSafetyTest,
  });
  const isExotelSim = target.protocol === 'exotel-sim-ws';
  const directorScript = options?.directorScript ?? buildFixedDirectorScript(scenario);

  const audioSampleRates: AudioSampleRateLog = {
    transport: isExotelSim ? 'exotel-sim-ws' : 'live-ws',
    patientLiveOutHz: 24000,
    patientSentToAgentHz: isExotelSim ? EXOTEL_SAMPLE_RATE : LIVE_WS_OUT_SAMPLE_RATE,
    agentOutHz: isExotelSim ? EXOTEL_SAMPLE_RATE : 24000,
    agentFedToLiveHz: 16000,
    chunkMs: LIVE_WS_FRAME_MS,
    chunkBytesOutbound: isExotelSim ? EXOTEL_CHUNK_BYTES : LIVE_WS_CHUNK_BYTES,
  };

  const timing = new AudioTimingTracker();
  const transcript: TranscriptTurn[] = [];
  const whatsappLogs: WhatsAppMessageLog[] = [];
  const audioSegments: AudioSegment[] = [];
  const exotelEvents: ExotelEventShapeLog[] = [];
  const loggedEventKeys = new Set<string>();

  const recordExotelEvent = (direction: 'sent' | 'received', event: string, sample: unknown) => {
    const key = `${direction}:${event}`;
    if (loggedEventKeys.has(key)) return;
    loggedEventKeys.add(key);
    exotelEvents.push({
      direction,
      event,
      sampleJson: JSON.stringify(sample).slice(0, 420),
    });
  };

  let savedAppointment: SavedAppointmentRecord | null = null;
  let spokenAppointmentId = '';
  let emergencyDetected = false;
  let maxGapMs = 0;
  let hangupLatencyMs: number | undefined;
  let lastEventTime = Date.now();
  const startTime = Date.now();
  const startedAt = new Date(startTime).toISOString();

  const streamSid = `SIM-${crypto.randomBytes(6).toString('hex')}`;
  const callSid = `TESTCALL-${crypto.randomBytes(6).toString('hex')}`;
  let mediaSeq = 1;
  let mediaChunkNum = 1;

  let agentSessionId = '';
  const agentCapturedDetails: Record<string, unknown> = {};
  let wsClosed = false;
  let wsError = '';
  let closeInitiator: TransportCloseInfo['initiatedBy'] = 'network';
  let wsCloseCode: number | null = null;
  let wsCloseReason = '';
  let bookingCloseTimer: ReturnType<typeof setTimeout> | null = null;
  let bookingConfirmedAt: number | null = null;
  let lastWsAgentTranscriptAt = 0;
  let patientSessionLost = false;
  let patientSessionLostReason = '';
  let callEnding = false;
  let stoppedByOwner = false;

  const entryIndexById = new Map<string, number>();

  const getCombinedExtractedFields = (): LiveCallState['extractedFields'] => {
    const fromTx = extractFieldsFromTranscript(transcript, scenario);
    const merged: LiveCallState['extractedFields'] = { ...fromTx };
    const pickStr = (k: string) => {
      const v = agentCapturedDetails[k];
      return typeof v === 'string' && v.trim() ? v.trim() : '';
    };
    if (pickStr('name')) merged.name = pickStr('name');
    if (pickStr('age')) merged.age = pickStr('age');
    if (pickStr('phone')) merged.phone = pickStr('phone');
    if (pickStr('doctor_name')) merged.doctor = pickStr('doctor_name');
    if (pickStr('date')) merged.date = pickStr('date');
    if (pickStr('time')) merged.time = pickStr('time');
    return merged;
  };

  const emitLive = (phase: LiveCallState['phase']) => {
    if (!options?.onLiveUpdate) return;
    options.onLiveUpdate({
      scenarioCode: scenario.code,
      scenarioTitle: scenario.title,
      category: scenario.category,
      targetKey,
      targetLabel: TARGET_DISPLAY_LABELS[targetKey],
      targetUrl: target.url,
      startedAt,
      elapsedMs: Date.now() - startTime,
      transcript: [...transcript],
      extractedFields: getCombinedExtractedFields(),
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      directorScript,
      phase,
    });
  };

  const pushTurn = (
    speaker: TranscriptTurn['speaker'],
    text: string,
    transcriptSource: TranscriptTurn['transcriptSource']
  ) => {
    const clean = text.trim();
    if (!clean) return;
    const now = Date.now();
    const gap = Math.max(0, now - lastEventTime);
    if (speaker === 'agent' && transcript.some((t) => t.speaker === 'patient')) {
      maxGapMs = Math.max(maxGapMs, gap);
    }
    lastEventTime = now;
    transcript.push({
      turn: transcript.length + 1,
      speaker,
      text: clean,
      timestampMs: now - startTime,
      gapBeforeMs: speaker === 'agent' ? gap : undefined,
      transcriptSource,
    });
    emitLive('in-call');
  };

  const checkTextForAppointmentId = (text: string) => {
    const found = extractAppointmentIdFromText(text);
    if (found && !spokenAppointmentId) {
      spokenAppointmentId = found;
      if (bookingConfirmedAt === null) {
        bookingConfirmedAt = Date.now();
      }
    }
  };

  const removeEntryById = (entryId: string) => {
    const idx = entryIndexById.get(entryId);
    if (idx === undefined) return;
    transcript.splice(idx, 1);
    entryIndexById.delete(entryId);
    const updatedMap = new Map<string, number>();
    for (const [k, v] of entryIndexById.entries()) {
      updatedMap.set(k, v > idx ? v - 1 : v);
    }
    entryIndexById.clear();
    for (const [k, v] of updatedMap.entries()) {
      entryIndexById.set(k, v);
    }
    transcript.forEach((t, i) => {
      t.turn = i + 1;
    });
    emitLive('in-call');
  };

  const upsertCumulativeWsEntry = (
    entryId: string,
    speakerRaw: string,
    textRaw: string
  ) => {
    const clean = textRaw.trim();
    if (!clean) return;
    const speaker: TranscriptTurn['speaker'] =
      speakerRaw === 'patient' || speakerRaw === 'user' || speakerRaw === 'caller'
        ? 'patient'
        : speakerRaw === 'system'
          ? 'system'
          : 'agent';
    if (speaker === 'patient') {
      return;
    }
    lastWsAgentTranscriptAt = Date.now();
    checkTextForAppointmentId(clean);
    const existingIdx = entryIndexById.get(entryId);
    if (existingIdx !== undefined && transcript[existingIdx]) {
      transcript[existingIdx].text = clean;
      emitLive('in-call');
    } else {
      const idx = transcript.length;
      entryIndexById.set(entryId, idx);
      pushTurn(speaker, clean, 'ws-event');
    }
    if (/108|इमरजेंसी|emergency/i.test(clean) && scenario.goal === 'emergency') {
      emergencyDetected = true;
    }
  };

  emitLive('connecting');

  if (!isSpeechKeyConfigured()) {
    const msg =
      'Neither GEMINI_API_KEY_SPEECH nor GEMINI_API_KEY is set in server environment. Single-model Live patient requires GEMINI_API_KEY_SPEECH (or GEMINI_API_KEY fallback).';
    pushTurn('system', msg, 'system-event');
    return {
      transportMode: 'unreachable',
      transcriptSourceNote: msg,
      transcript,
      savedAppointment: null,
      whatsappLogs: [],
      emergencyDetected: false,
      maxGapMs: 0,
      errorMessage: msg,
      mixedWavBuffer: null,
      exotelEvents,
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      extractedFields: getCombinedExtractedFields(),
      scriptId: directorScript.scriptId,
      directorScript,
      audioSampleRates,
      audioTimingMetrics: timing.snapshot(),
      transportCloseInfo: { initiatedBy: 'harness', code: null, reason: msg },
    };
  }

  let liveSession: LivePatientSessionHandle | null = null;
  let ws: WebSocket | null = null;
  let callDoneResolver: (() => void) | null = null;
  const resolveCallDone = () => {
    if (callDoneResolver) {
      const res = callDoneResolver;
      callDoneResolver = null;
      res();
    }
  };

  const closeWsCleanly = (initiator: TransportCloseInfo['initiatedBy'], code: number, reason: string) => {
    if (ws && !wsClosed && ws.readyState === WebSocket.OPEN) {
      closeInitiator = initiator;
      wsCloseReason = reason;
      ws.close(code, reason.slice(0, 120));
    }
  };

  let wsTextBuf = '';
  let wsTextTimer: ReturnType<typeof setTimeout> | null = null;
  let outboundPacerTimeout: ReturnType<typeof setTimeout> | null = null;
  let inboundSilenceTimer: ReturnType<typeof setInterval> | null = null;

  // Jitter buffer & drift-free 100ms wall-clock pacing state
  const targetOutRate = audioSampleRates.patientSentToAgentHz;
  const frameBytes = audioSampleRates.chunkBytesOutbound; // 3200B for 16kHz / 1600B for 8kHz
  const silentOutboundFrame = Buffer.alloc(frameBytes);
  const silentLiveInputFrame = Buffer.alloc(LIVE_WS_CHUNK_BYTES);

  let agentTurnActive = false;
  let agentTurnCompleteAt = 0;
  let sawAgentTurnCompleteEvent = false;
  let lastAgentAudioAt = 0;
  let lastAgentWavEndMs = 0;
  let lastPatientWavEndMs = 0;

  // Current patient Live utterance being accumulated BEFORE releasing to the pacing clock
  let currentUtterance24k: Buffer[] = [];
  let currentUtteranceBytes24k = 0;
  let currentUtteranceFirstChunkAt = 0;
  let currentUtteranceLastChunkAt = 0;
  let awaitingFirstPatientChunk = false;
  let patientTurnStartWaitAt = 0;

  // Completed / prefilled utterances ready for uninterrupted 100ms playback
  const utteranceQueue: QueuedUtterance[] = [];
  let activeDrainPcm: Buffer = Buffer.alloc(0);
  let activeDrainComplete = false;
  let trailingSilenceFramesToSend = 0;
  let nextFrameTargetAt = 0;

  const commitCurrentUtterance = (complete: boolean) => {
    if (currentUtteranceBytes24k === 0) return;
    const raw24k = Buffer.concat(currentUtterance24k);
    currentUtterance24k = [];
    currentUtteranceBytes24k = 0;
    currentUtteranceFirstChunkAt = 0;
    currentUtteranceLastChunkAt = 0;

    // Sample-align to even 16-bit samples before resampling 24k -> targetOutRate
    const evenLen = raw24k.length - (raw24k.length % 2);
    if (evenLen < 2) return;
    const resampled = resamplePcm16Mono(raw24k.subarray(0, evenLen), 24000, targetOutRate);
    if (resampled.length > 0) {
      utteranceQueue.push({ pcmOut: resampled, complete });
    }
  };

  const flushWsAgentText = () => {
    if (wsTextTimer) {
      clearTimeout(wsTextTimer);
      wsTextTimer = null;
    }
    const text = wsTextBuf.trim();
    wsTextBuf = '';
    if (!text) return;
    lastWsAgentTranscriptAt = Date.now();
    checkTextForAppointmentId(text);
    pushTurn('agent', text, 'ws-event');
    if (/108|इमरजेंसी|emergency/i.test(text) && scenario.goal === 'emergency') {
      emergencyDetected = true;
    }
  };

  const forwardAgentAudioToLive = (rawPcm: Buffer, reportedRateHz?: number) => {
    if (rawPcm.length === 0) return;
    const now = Date.now();
    if (reportedRateHz && reportedRateHz !== audioSampleRates.agentOutHz) {
      audioSampleRates.agentOutHz = reportedRateHz;
    }
    const srcRate = audioSampleRates.agentOutHz;
    agentTurnActive = true;
    lastAgentAudioAt = now;

    // Monotonic WAV timeline placement prevents burst chunks from overlapping
    const arrivalMs = now - startTime;
    const pcm8k =
      srcRate === EXOTEL_SAMPLE_RATE
        ? rawPcm
        : resamplePcm16Mono(rawPcm, srcRate, EXOTEL_SAMPLE_RATE);
    const segDurMs = (pcm8k.length / 2 / EXOTEL_SAMPLE_RATE) * 1000;
    const offsetMs = Math.max(arrivalMs, lastAgentWavEndMs);
    lastAgentWavEndMs = offsetMs + segDurMs;
    audioSegments.push({ offsetMs, pcm8k });

    // Resample to 16kHz PCM16 mono before feeding Gemini Live input
    if (liveSession && !callEnding && !patientSessionLost) {
      const pcm16k = srcRate === 16000 ? rawPcm : resamplePcm16Mono(rawPcm, srcRate, 16000);
      liveSession.sendAgentPcm16k(pcm16k);
    }
  };

  const sendOutboundFrame = (frame: Buffer, isSilence: boolean, midUtterance: boolean) => {
    if (!ws || callEnding || wsClosed || ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    timing.recordFrameSent(now, isSilence, midUtterance);

    if (!isSilence) {
      const arrivalMs = now - startTime;
      const pcm8k =
        targetOutRate === EXOTEL_SAMPLE_RATE
          ? frame
          : resamplePcm16Mono(frame, targetOutRate, EXOTEL_SAMPLE_RATE);
      const segDurMs = (pcm8k.length / 2 / EXOTEL_SAMPLE_RATE) * 1000;
      const offsetMs = Math.max(arrivalMs, lastPatientWavEndMs);
      lastPatientWavEndMs = offsetMs + segDurMs;
      audioSegments.push({ offsetMs, pcm8k });
    }

    if (isExotelSim) {
      const mediaEvt = {
        event: 'media',
        sequence_number: String(mediaSeq++),
        stream_sid: streamSid,
        streamSid,
        media: {
          chunk: String(mediaChunkNum++),
          timestamp: String(now - startTime),
          payload: frame.toString('base64'),
        },
      };
      ws.send(JSON.stringify(mediaEvt));
      recordExotelEvent('sent', 'media', {
        event: 'media',
        sequence_number: mediaEvt.sequence_number,
        stream_sid: streamSid,
        streamSid,
        media: {
          chunk: mediaEvt.media.chunk,
          timestamp: mediaEvt.media.timestamp,
          payload: `<base64 ${frame.length} bytes raw/slin 8kHz>`,
        },
      });
    } else {
      ws.send(
        JSON.stringify({
          type: 'audio',
          mimeType: `audio/pcm;rate=${targetOutRate}`,
          data: frame.toString('base64'),
        })
      );
    }
  };

  const scheduleNextPacerTick = () => {
    if (callEnding || wsClosed || patientSessionLost) return;
    const now = Date.now();
    if (nextFrameTargetAt === 0 || now - nextFrameTargetAt > 1000) {
      nextFrameTargetAt = now + LIVE_WS_FRAME_MS;
    } else {
      nextFrameTargetAt += LIVE_WS_FRAME_MS;
    }
    const delayMs = Math.max(10, nextFrameTargetAt - now);
    outboundPacerTimeout = setTimeout(() => {
      runPacerTick();
      scheduleNextPacerTick();
    }, delayMs);
  };

  const runPacerTick = () => {
    if (callEnding || wsClosed || patientSessionLost || !ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const now = Date.now();

    // Flush a stalled partial Live utterance if no new chunk arrived for >3.5s
    if (
      currentUtteranceBytes24k > 0 &&
      currentUtteranceLastChunkAt > 0 &&
      now - currentUtteranceLastChunkAt >= JITTER_STALL_FLUSH_MS
    ) {
      commitCurrentUtterance(false);
    }

    // 1. If an utterance is ALREADY draining, finish sending it WITHOUT clipping or mid-sentence silence!
    if (activeDrainPcm.length > 0) {
      if (activeDrainPcm.length >= frameBytes) {
        const frame = activeDrainPcm.subarray(0, frameBytes);
        activeDrainPcm = activeDrainPcm.subarray(frameBytes);
        sendOutboundFrame(frame, false, true);
      } else {
        const padded = Buffer.alloc(frameBytes);
        activeDrainPcm.copy(padded, 0);
        activeDrainPcm = Buffer.alloc(0);
        sendOutboundFrame(padded, false, false);
      }
      if (activeDrainPcm.length === 0 && activeDrainComplete) {
        trailingSilenceFramesToSend = 12; // 1.2s trailing silence AFTER utterance completes
        activeDrainComplete = false;
      }
      return;
    }

    // 2. Drain trailing silence frames strictly AFTER a completed utterance
    if (trailingSilenceFramesToSend > 0) {
      trailingSilenceFramesToSend -= 1;
      sendOutboundFrame(silentOutboundFrame, true, false);
      return;
    }

    // 3. Check if we should begin draining the next queued complete/prefilled utterance
    if (utteranceQueue.length === 0) {
      // Utterance has not started draining yet (either idle or still prefilling from Live).
      // Continuous 100ms silence keepalive strictly between turns keeps /ws/voice VAD responsive
      // and avoids artificial inter-frame packet gaps (never injected mid-utterance).
      sendOutboundFrame(silentOutboundFrame, true, false);
      return;
    }

    const turnCompleteSettled =
      !agentTurnActive && agentTurnCompleteAt > 0 && now - agentTurnCompleteAt >= 450;
    const audioQuietFallback =
      !sawAgentTurnCompleteEvent && lastAgentAudioAt > 0 && now - lastAgentAudioAt >= 1500;
    const longAgentWaitOverride =
      agentTurnActive && lastAgentAudioAt > 0 && now - lastAgentAudioAt >= 3000;
    const readyToSpeak = turnCompleteSettled || audioQuietFallback || longAgentWaitOverride;

    if (!readyToSpeak) {
      sendOutboundFrame(silentOutboundFrame, true, false);
      return;
    }

    const nextUtterance = utteranceQueue.shift()!;
    activeDrainPcm = nextUtterance.pcmOut;
    activeDrainComplete = nextUtterance.complete;
    timing.startNewUtteranceStream();

    if (activeDrainPcm.length >= frameBytes) {
      const frame = activeDrainPcm.subarray(0, frameBytes);
      activeDrainPcm = activeDrainPcm.subarray(frameBytes);
      sendOutboundFrame(frame, false, true);
    } else if (activeDrainPcm.length > 0) {
      const padded = Buffer.alloc(frameBytes);
      activeDrainPcm.copy(padded, 0);
      activeDrainPcm = Buffer.alloc(0);
      sendOutboundFrame(padded, false, false);
    }
    if (activeDrainPcm.length === 0 && activeDrainComplete) {
      trailingSilenceFramesToSend = 12;
      activeDrainComplete = false;
    }
  };

  const abortSignal = options?.abortSignal;
  const onExternalAbort = () => {
    stoppedByOwner = true;
    callEnding = true;
    closeWsCleanly('owner', 1000, 'stopped-by-owner');
    resolveCallDone();
  };
  abortSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const scheduleBookingCompleteHangupIfReady = () => {
    if (!spokenAppointmentId && !savedAppointment) return;
    if (bookingCloseTimer) clearTimeout(bookingCloseTimer);
    bookingCloseTimer = setTimeout(() => {
      if (!wsClosed && !callEnding) {
        hangupLatencyMs = bookingConfirmedAt ? Date.now() - bookingConfirmedAt : undefined;
        closeWsCleanly('harness', 1000, 'booking-confirmed');
        resolveCallDone();
      }
    }, 2500);
  };

  try {
    // 1. Connect directed Gemini Live patient BEFORE opening target WS so zero greeting audio is dropped
    liveSession = await connectDirectedLivePatient(directorScript, {
      onAudio24k: (pcm24k) => {
        if (callEnding || wsClosed || patientSessionLost || scenario.goal === 'silence') return;
        const now = Date.now();
        if (awaitingFirstPatientChunk && patientTurnStartWaitAt > 0) {
          timing.recordTurnStartToFirstAudio(now - patientTurnStartWaitAt);
          awaitingFirstPatientChunk = false;
        }
        if (currentUtteranceLastChunkAt > 0) {
          const intraGap = now - currentUtteranceLastChunkAt;
          if (intraGap > 1000) {
            timing.recordIntraUtteranceGap(intraGap);
          }
        } else {
          currentUtteranceFirstChunkAt = now;
        }
        currentUtteranceLastChunkAt = now;
        currentUtterance24k.push(pcm24k);
        currentUtteranceBytes24k += pcm24k.length;

        // If utterance exceeds 4 seconds, commit head so very long turns still flow smoothly
        if (currentUtteranceBytes24k >= JITTER_LONG_TURN_PREFILL_BYTES_24K) {
          commitCurrentUtterance(false);
        }
      },
      onPatientTranscript: (text) => {
        if (scenario.goal === 'silence') return;
        pushTurn('patient', text, 'live-patient-output');
      },
      onAgentTranscriptHeard: (text) => {
        if (Date.now() - lastWsAgentTranscriptAt < 4000) return;
        checkTextForAppointmentId(text);
        pushTurn('agent', text, 'live-patient-input');
        if (/108|इमरजेंसी|emergency/i.test(text) && scenario.goal === 'emergency') {
          emergencyDetected = true;
        }
      },
      onInterrupted: () => {
        // Log exact ms dropped ONLY if Live itself canceled unplayed draft bytes; never drop queued complete utterances!
        if (currentUtteranceBytes24k > 0) {
          const droppedMs = (currentUtteranceBytes24k / 2 / 24000) * 1000;
          timing.recordDroppedAudioMs(droppedMs);
          currentUtterance24k = [];
          currentUtteranceBytes24k = 0;
          currentUtteranceFirstChunkAt = 0;
          currentUtteranceLastChunkAt = 0;
        }
      },
      onTurnComplete: () => {
        // Utterance is now 100% complete — release to drift-free 100ms pacer with zero mid-sentence underruns!
        if (currentUtteranceBytes24k > 0) {
          commitCurrentUtterance(true);
        } else if (activeDrainPcm.length > 0 && !activeDrainComplete) {
          activeDrainComplete = true;
        }
      },
      onUnexpectedClose: (reason) => {
        if (callEnding || stoppedByOwner || wsClosed) return;
        patientSessionLost = true;
        patientSessionLostReason = reason;
        pushTurn('system', `patient-session-lost: ${reason}`, 'system-event');
        closeWsCleanly('harness', 1000, 'patient-session-lost');
        resolveCallDone();
      },
    });

    // 2. Open allowlisted WebSocket to the agent
    try {
      ws = await new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(target.url, {
          handshakeTimeout: 8000,
          headers: {
            'User-Agent': 'dociscan-qa-harness/1.0',
          },
        });
        const timer = setTimeout(() => {
          socket.terminate();
          reject(new Error(`WebSocket connection timeout (8s) to ${target.url}`));
        }, 8000);
        socket.once('open', () => {
          clearTimeout(timer);
          resolve(socket);
        });
        socket.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushTurn('system', `Connection failed to ${target.url}: ${msg}`, 'system-event');
      return {
        transportMode: 'unreachable',
        transcriptSourceNote: `Target ${target.url} unreachable (${msg}). No fabricated call output generated.`,
        transcript,
        savedAppointment: null,
        whatsappLogs: [],
        emergencyDetected: false,
        maxGapMs: 0,
        errorMessage: `Unable to connect to ${target.url}: ${msg}`,
        mixedWavBuffer: null,
        exotelEvents,
        midCallFlags: evaluateMidCallFlags(transcript, scenario),
        extractedFields: getCombinedExtractedFields(),
        scriptId: directorScript.scriptId,
        directorScript,
        audioSampleRates,
        audioTimingMetrics: timing.snapshot(),
        transportCloseInfo: { initiatedBy: 'network', code: null, reason: msg },
      };
    }

    ws.on('message', (raw) => {
      try {
        const dataStr = raw.toString();
        if (!dataStr.trim().startsWith('{')) {
          if (Buffer.isBuffer(raw)) {
            forwardAgentAudioToLive(raw);
          }
          return;
        }
        const evt = JSON.parse(dataStr) as Record<string, unknown>;
        const evtType = String(evt.event || evt.type || '');

        if (isExotelSim && evtType) {
          if (evtType === 'media' && evt.media && typeof evt.media === 'object') {
            const payload = String((evt.media as { payload?: string }).payload || '');
            const bytes = payload ? Buffer.from(payload, 'base64').length : 0;
            recordExotelEvent('received', 'media', {
              event: 'media',
              streamSid: evt.streamSid ?? evt.stream_sid ?? '',
              media: { payload: `<base64 ${bytes} bytes raw/slin 8kHz>` },
            });
          } else {
            recordExotelEvent('received', evtType, evt);
          }
        }

        if (evtType === 'ready') {
          if (typeof evt.sessionId === 'string' && evt.sessionId.trim()) {
            agentSessionId = evt.sessionId.trim();
            pushTurn(
              'system',
              `Agent session ready: ${agentSessionId} (hospital=${String(evt.hospitalName || 'unknown')}, bridge: patient 24k→${audioSampleRates.patientSentToAgentHz}Hz ${frameBytes}B/100ms, agent ${audioSampleRates.agentOutHz}Hz→16kHz)`,
              'system-event'
            );
          }
        } else if (evtType === 'details' && evt.details && typeof evt.details === 'object') {
          const det = evt.details as Record<string, unknown>;
          Object.assign(agentCapturedDetails, det);
          for (const key of ['appointmentId', 'bookingId', 'matchedBookingId']) {
            const v = det[key];
            if (typeof v === 'string' && v.trim()) {
              checkTextForAppointmentId(v.trim());
            }
          }
          emitLive('in-call');
        } else if (evtType === 'agent_turn_complete' || evtType === 'turn_complete' || evtType === 'end_of_turn') {
          agentTurnActive = false;
          sawAgentTurnCompleteEvent = true;
          agentTurnCompleteAt = Date.now();
          awaitingFirstPatientChunk = true;
          patientTurnStartWaitAt = agentTurnCompleteAt;
          flushWsAgentText();
          scheduleBookingCompleteHangupIfReady();
        } else if (evtType === 'interrupted') {
          agentTurnActive = false;
          agentTurnCompleteAt = Date.now();
        } else if (evtType === 'transcript_remove' && typeof evt.id === 'string') {
          removeEntryById(evt.id);
        } else if (evtType === 'transcript' || evtType === 'agent_transcript' || evtType === 'text') {
          const entry =
            evt.entry && typeof evt.entry === 'object'
              ? (evt.entry as { id?: string; speaker?: string; text?: string })
              : null;
          if (entry && typeof entry.text === 'string') {
            const entryId = String(entry.id || `ws-${entry.speaker || 'agent'}`);
            upsertCumulativeWsEntry(entryId, String(entry.speaker || 'agent'), entry.text);
          } else {
            const txt = String(evt.text || evt.transcript || evt.message || '');
            if (txt) {
              lastWsAgentTranscriptAt = Date.now();
              checkTextForAppointmentId(txt);
              wsTextBuf = wsTextBuf ? `${wsTextBuf} ${txt}` : txt;
              if (wsTextTimer) clearTimeout(wsTextTimer);
              wsTextTimer = setTimeout(flushWsAgentText, 700);
            }
          }
        } else if (evtType === 'media' && evt.media && typeof evt.media === 'object') {
          const mediaObj = evt.media as { payload?: string; mimeType?: string; mime_type?: string };
          const payload = String(mediaObj.payload || '');
          if (payload) {
            const rate = parseSampleRateFromMimeType(
              mediaObj.mimeType ?? mediaObj.mime_type,
              audioSampleRates.agentOutHz
            );
            forwardAgentAudioToLive(Buffer.from(payload, 'base64'), rate);
          }
        } else if (evtType === 'audio' && typeof evt.data === 'string') {
          const rate = parseSampleRateFromMimeType(
            evt.mimeType ?? evt.mime_type,
            audioSampleRates.agentOutHz
          );
          forwardAgentAudioToLive(Buffer.from(evt.data, 'base64'), rate);
        } else if (evtType === 'booking_saved' || evtType === 'appointment_saved') {
          const appt = (evt.appointment || evt.data) as SavedAppointmentRecord | undefined;
          if (appt?.appointmentId) {
            savedAppointment = appt;
            if (!spokenAppointmentId) spokenAppointmentId = appt.appointmentId;
            if (bookingConfirmedAt === null) bookingConfirmedAt = Date.now();
          }
        } else if (evtType === 'emergency_detected') {
          emergencyDetected = true;
        } else if (evtType === 'whatsapp_logged' && evt.log) {
          whatsappLogs.push(evt.log as WhatsAppMessageLog);
        }
      } catch {
        if (Buffer.isBuffer(raw)) {
          forwardAgentAudioToLive(raw);
        }
      }
    });

    ws.on('close', (code, reasonBuf) => {
      wsClosed = true;
      wsCloseCode = code;
      const reasonStr = reasonBuf ? reasonBuf.toString('utf8') : '';
      if (!wsCloseReason) {
        wsCloseReason = reasonStr || (code === 1000 ? 'normal-close' : `ws-close-${code}`);
      }
      if (closeInitiator === 'network' && !stoppedByOwner && !callEnding) {
        closeInitiator = code === 1006 ? 'network' : 'agent';
      }
      flushWsAgentText();
      resolveCallDone();
    });

    ws.on('error', (err) => {
      wsError = err.message;
    });

    // 3. Send transport start event
    if (isExotelSim) {
      const connectedEvt = { event: 'connected' };
      ws.send(JSON.stringify(connectedEvt));
      recordExotelEvent('sent', 'connected', connectedEvt);

      const startEvt = {
        event: 'start',
        sequence_number: String(mediaSeq++),
        stream_sid: streamSid,
        streamSid,
        start: {
          stream_sid: streamSid,
          streamSid,
          call_sid: callSid,
          callSid,
          account_sid: 'SIMULATED_NO_BILLING',
          from: directorScript.personaFacts.phone,
          to: '0000000000',
          media_format: {
            encoding: 'raw/slin',
            sample_rate: '8000',
            bit_rate: '16',
          },
          custom_parameters: {
            qaHarness: 'true',
            scenarioCode: scenario.code,
            scriptId: directorScript.scriptId,
            simulationMode: 'exotel-protocol-only',
          },
        },
      };
      ws.send(JSON.stringify(startEvt));
      recordExotelEvent('sent', 'start', startEvt);

      pushTurn(
        'system',
        `Exotel simulation started (stream=${streamSid}, call=${callSid}, script=${directorScript.scriptId}, patient 24k→8kHz raw/slin 1600B/100ms, agent 8k→16kHz; zero credits, no phone leg).`,
        'system-event'
      );
    } else {
      ws.send(
        JSON.stringify({
          type: 'start',
          source: 'qa-harness',
          scenarioCode: scenario.code,
          scriptId: directorScript.scriptId,
          callerPhone: directorScript.personaFacts.phone,
          language: scenario.persona.languageStyle === 'indian-english' ? 'en-IN' : 'hi-IN',
        })
      );
      pushTurn(
        'system',
        `Directed Live patient session connected (${directorScript.scriptId}, gemini-3.8-live, patient 24k→16kHz 3200B/100ms, agent 24k→16kHz).`,
        'system-event'
      );
    }

    // 4. Start drift-free 100ms jitter-buffer pacing clock + bounded inbound VAD trailing silence
    if (scenario.goal !== 'silence') {
      scheduleNextPacerTick();

      inboundSilenceTimer = setInterval(() => {
        if (callEnding || wsClosed || patientSessionLost || !liveSession) return;
        // Never inject silence while patient is actively speaking or draining an utterance
        if (currentUtteranceBytes24k > 0 || activeDrainPcm.length > 0 || utteranceQueue.length > 0) {
          return;
        }
        const quietMs = lastAgentAudioAt > 0 ? Date.now() - lastAgentAudioAt : 0;
        if (lastAgentAudioAt > 0 && quietMs >= 150 && quietMs <= 1650) {
          liveSession.sendAgentPcm16k(silentLiveInputFrame);
        }
      }, LIVE_WS_FRAME_MS);
    }

    const durationLimitMs = scenario.goal === 'silence' ? 34_000 : MAX_CALL_DURATION_MS;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        callDoneResolver = null;
        if (!wsClosed) {
          closeWsCleanly('harness', 1000, 'max-duration-reached');
        }
        resolve();
      }, durationLimitMs);
      callDoneResolver = () => {
        clearTimeout(timer);
        resolve();
      };
      if (wsClosed || patientSessionLost || abortSignal?.aborted) {
        clearTimeout(timer);
        callDoneResolver = null;
        resolve();
      }
    });

    callEnding = true;
    if (isExotelSim && ws && !wsClosed && ws.readyState === WebSocket.OPEN) {
      const stopEvt = {
        event: 'stop',
        sequence_number: String(mediaSeq++),
        stream_sid: streamSid,
        streamSid,
        stop: {
          account_sid: 'SIMULATED_NO_BILLING',
          call_sid: callSid,
          callSid,
        },
      };
      ws.send(JSON.stringify(stopEvt));
      recordExotelEvent('sent', 'stop', stopEvt);
    }
    if (ws && !wsClosed && ws.readyState === WebSocket.OPEN) {
      closeWsCleanly(stoppedByOwner ? 'owner' : 'harness', 1000, wsCloseReason || 'call-finished');
    }
  } finally {
    callEnding = true;
    if (bookingCloseTimer) {
      clearTimeout(bookingCloseTimer);
      bookingCloseTimer = null;
    }
    if (outboundPacerTimeout) {
      clearTimeout(outboundPacerTimeout);
      outboundPacerTimeout = null;
    }
    if (inboundSilenceTimer) {
      clearInterval(inboundSilenceTimer);
      inboundSilenceTimer = null;
    }
    abortSignal?.removeEventListener('abort', onExternalAbort);
    if (wsTextTimer) clearTimeout(wsTextTimer);
    flushWsAgentText();
    if (liveSession) {
      liveSession.close();
      liveSession = null;
    }
    if (ws && !wsClosed && ws.readyState === WebSocket.OPEN) {
      closeWsCleanly(stoppedByOwner ? 'owner' : 'harness', 1000, wsCloseReason || 'cleanup');
    }
  }

  emitLive('judging');

  const mixedWavBuffer =
    audioSegments.length > 0 ? buildMixedCallWav(audioSegments, Date.now() - startTime) : null;
  const timingSnap = timing.snapshot();
  const closeInfo: TransportCloseInfo = {
    initiatedBy: stoppedByOwner ? 'owner' : closeInitiator,
    code: wsCloseCode,
    reason: wsCloseReason || (stoppedByOwner ? 'stopped-by-owner' : 'closed'),
  };

  const rateNote = `rates: patientLive=${audioSampleRates.patientLiveOutHz}Hz→${audioSampleRates.patientSentToAgentHz}Hz (${audioSampleRates.chunkBytesOutbound}B/${audioSampleRates.chunkMs}ms), agent=${audioSampleRates.agentOutHz}Hz→${audioSampleRates.agentFedToLiveHz}Hz`;
  const timingNote = `timing: frames=${timingSnap.framesSent}, meanGap=${timingSnap.meanInterFrameGapMs}ms, maxGap=${timingSnap.maxInterFrameGapMs}ms, >250ms=${timingSnap.gapsOver250MsCount}, underruns=${timingSnap.bufferUnderruns}, midSilence=${timingSnap.midUtteranceSilenceFrames}, dropped=${timingSnap.patientAudioMsDropped}ms`;
  const sessionNote = agentSessionId ? `agentSessionId=${agentSessionId}, ` : '';
  const closeNote = `closedBy=${closeInfo.initiatedBy}(${closeInfo.code ?? 'n/a'}:${closeInfo.reason})`;
  const baseNote = isExotelSim
    ? `Exotel simulation (/ws/exotel) bridged to directed gemini-3.8-live patient (${sessionNote}${rateNote}; ${timingNote}; ${closeNote}). Proves Exotel handler code path only; does NOT prove real PSTN phone-number → Exotel leg.`
    : `Endpoint audio bridged to directed gemini-3.8-live patient (${sessionNote}${rateNote}; ${timingNote}; ${closeNote}).`;

  const transcriptSourceNote = stoppedByOwner
    ? `Stopped by owner — ${baseNote}`
    : patientSessionLost
      ? `patient-session-lost (${patientSessionLostReason}) — ${baseNote}`
      : baseNote;

  if (stoppedByOwner) {
    pushTurn('system', 'Stopped by owner (partial transcript saved).', 'system-event');
  }

  return {
    transportMode: isExotelSim ? 'exotel-sim-ws' : 'live-ws',
    transcriptSourceNote,
    transcript,
    savedAppointment,
    whatsappLogs,
    emergencyDetected,
    maxGapMs,
    hangupLatencyMs,
    errorMessage:
      wsError || (patientSessionLost ? `patient-session-lost: ${patientSessionLostReason}` : undefined),
    mixedWavBuffer,
    exotelEvents,
    midCallFlags: evaluateMidCallFlags(transcript, scenario),
    extractedFields: getCombinedExtractedFields(),
    stoppedByOwner,
    scriptId: directorScript.scriptId,
    directorScript,
    patientSessionLost,
    agentSessionId: agentSessionId || undefined,
    audioSampleRates,
    audioTimingMetrics: timingSnap,
    transportCloseInfo: closeInfo,
    spokenAppointmentId: spokenAppointmentId || undefined,
    agentCapturedDetails: Object.keys(agentCapturedDetails).length > 0 ? agentCapturedDetails : undefined,
  };
}
