import WebSocket from 'ws';
import crypto from 'node:crypto';
import {
  buildMixedCallWav,
  chunkPcmForExotel,
  EXOTEL_CHUNK_BYTES,
  EXOTEL_SAMPLE_RATE,
  resamplePcm16Mono,
  type AudioSegment,
} from './audio';
import {
  MAX_CALL_DURATION_MS,
  MIN_PATIENT_TURN_GAP_MS,
  resolveAllowedTarget,
  TARGET_DISPLAY_LABELS,
} from './config';
import {
  generatePatientTurn,
  isGeminiConfigured,
  synthesizePatientSpeech,
  transcribeAgentAudio,
} from './gemini';
import { evaluateMidCallFlags, extractFieldsFromTranscript } from './liveTracker';
import type {
  ExotelEventShapeLog,
  LiveCallState,
  MidCallFlag,
  SavedAppointmentRecord,
  ScenarioDefinition,
  TargetKey,
  TranscriptTurn,
  WhatsAppMessageLog,
} from './types';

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
  usedSttFallback: boolean;
  mixedWavBuffer: Buffer | null;
  exotelEvents: ExotelEventShapeLog[];
  midCallFlags: MidCallFlag[];
  extractedFields: LiveCallState['extractedFields'];
  stoppedByOwner?: boolean;
}

function pcmChunksToWavBase64(chunks: Buffer[], sampleRate = 24000): string {
  const data = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]).toString('base64');
}

/**
 * Connects strictly to an allowlisted WebSocket target:
 * - /ws/voice (Main setup)
 * - /ws/demo (Isolated demo DB)
 * - /ws/exotel (ONLY in Exotel Voicebot JSON simulation mode — zero credits, no phone call)
 * - Optional TEST_SIP_WS_URL
 */
export async function executeVoiceCall(
  scenario: ScenarioDefinition,
  targetKey: TargetKey,
  options?: {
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
  let emergencyDetected = false;
  let usedSttFallback = false;
  let maxGapMs = 0;
  let hangupLatencyMs: number | undefined;
  let lastEventTime = Date.now();
  const startTime = Date.now();
  const startedAt = new Date(startTime).toISOString();

  const streamSid = `SIM-${crypto.randomBytes(6).toString('hex')}`;
  const callSid = `TESTCALL-${crypto.randomBytes(6).toString('hex')}`;
  let mediaSeq = 1;
  let mediaChunkNum = 1;

  let pendingAgentText = '';
  let pendingAgentAudio: Buffer[] = [];
  let pendingAgentAudioOffsetMs = 0;
  let agentTurnResolver: (() => void) | null = null;
  let wsClosed = false;
  let wsError = '';
  let goodbyeSentAt: number | null = null;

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
      extractedFields: extractFieldsFromTranscript(transcript, scenario),
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      phase,
    });
  };

  const pushTurn = (
    speaker: TranscriptTurn['speaker'],
    text: string,
    transcriptSource: TranscriptTurn['transcriptSource']
  ) => {
    const now = Date.now();
    const gap = Math.max(0, now - lastEventTime);
    if (speaker === 'agent' && transcript.some((t) => t.speaker === 'patient')) {
      maxGapMs = Math.max(maxGapMs, gap);
    }
    lastEventTime = now;
    transcript.push({
      turn: transcript.length + 1,
      speaker,
      text: text.trim(),
      timestampMs: now - startTime,
      gapBeforeMs: speaker === 'agent' ? gap : undefined,
      transcriptSource,
    });
    emitLive('in-call');
  };

  emitLive('connecting');

  let ws: WebSocket;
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
      usedSttFallback: false,
      mixedWavBuffer: null,
      exotelEvents,
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      extractedFields: extractFieldsFromTranscript(transcript, scenario),
    };
  }

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const finishAgentTurnSoon = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (agentTurnResolver) {
        const res = agentTurnResolver;
        agentTurnResolver = null;
        res();
      }
    }, 1200);
  };

  ws.on('message', (raw) => {
    try {
      const dataStr = raw.toString();
      if (!dataStr.trim().startsWith('{')) {
        if (Buffer.isBuffer(raw)) {
          if (pendingAgentAudio.length === 0) pendingAgentAudioOffsetMs = Date.now() - startTime;
          pendingAgentAudio.push(raw);
          finishAgentTurnSoon();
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

      if (evtType === 'transcript' || evtType === 'agent_transcript' || evtType === 'text') {
        const txt = String(evt.text || evt.transcript || evt.message || '');
        if (txt) {
          pendingAgentText = pendingAgentText ? `${pendingAgentText} ${txt}` : txt;
          finishAgentTurnSoon();
        }
      } else if (evtType === 'media' && evt.media && typeof evt.media === 'object') {
        const payload = String((evt.media as { payload?: string }).payload || '');
        if (payload) {
          if (pendingAgentAudio.length === 0) pendingAgentAudioOffsetMs = Date.now() - startTime;
          pendingAgentAudio.push(Buffer.from(payload, 'base64'));
          finishAgentTurnSoon();
        }
      } else if (evtType === 'audio' && typeof evt.data === 'string') {
        if (pendingAgentAudio.length === 0) pendingAgentAudioOffsetMs = Date.now() - startTime;
        pendingAgentAudio.push(Buffer.from(evt.data, 'base64'));
        finishAgentTurnSoon();
      } else if (evtType === 'booking_saved' || evtType === 'appointment_saved') {
        const appt = (evt.appointment || evt.data) as SavedAppointmentRecord | undefined;
        if (appt?.appointmentId) {
          savedAppointment = appt;
        }
      } else if (evtType === 'emergency_detected') {
        emergencyDetected = true;
      } else if (evtType === 'whatsapp_logged' && evt.log) {
        whatsappLogs.push(evt.log as WhatsAppMessageLog);
      } else if (evtType === 'turn_complete' || evtType === 'end_of_turn') {
        if (agentTurnResolver) {
          const res = agentTurnResolver;
          agentTurnResolver = null;
          res();
        }
      }
    } catch {
      if (Buffer.isBuffer(raw)) {
        if (pendingAgentAudio.length === 0) pendingAgentAudioOffsetMs = Date.now() - startTime;
        pendingAgentAudio.push(raw);
        finishAgentTurnSoon();
      }
    }
  });

  ws.on('close', () => {
    wsClosed = true;
    if (goodbyeSentAt !== null && hangupLatencyMs === undefined) {
      hangupLatencyMs = Date.now() - goodbyeSentAt;
    }
    if (agentTurnResolver) {
      const res = agentTurnResolver;
      agentTurnResolver = null;
      res();
    }
  });

  ws.on('error', (err) => {
    wsError = err.message;
  });

  const waitForAgentReply = async (timeoutMs = 10_000) => {
    pendingAgentText = '';
    pendingAgentAudio = [];
    pendingAgentAudioOffsetMs = Date.now() - startTime;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        agentTurnResolver = null;
        resolve();
      }, timeoutMs);
      agentTurnResolver = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    if (pendingAgentAudio.length > 0) {
      const agentRaw = Buffer.concat(pendingAgentAudio);
      // Save agent reply onto the mixed 8kHz timeline
      const pcm8k = isExotelSim ? agentRaw : resamplePcm16Mono(agentRaw, 24000, EXOTEL_SAMPLE_RATE);
      audioSegments.push({ offsetMs: pendingAgentAudioOffsetMs, pcm8k });
    }

    if (pendingAgentText.trim()) {
      pushTurn('agent', pendingAgentText, 'ws-event');
      if (/108|इमरजेंसी|emergency/i.test(pendingAgentText) && scenario.goal === 'emergency') {
        emergencyDetected = true;
      }
    } else if (pendingAgentAudio.length > 0 && isGeminiConfigured()) {
      try {
        usedSttFallback = true;
        const wavB64 = pcmChunksToWavBase64(pendingAgentAudio, isExotelSim ? EXOTEL_SAMPLE_RATE : 24000);
        const text = await transcribeAgentAudio(wavB64, 'audio/wav');
        if (text) {
          pushTurn('agent', text, 'stt-fallback');
          if (/108|इमरजेंसी|emergency/i.test(text) && scenario.goal === 'emergency') {
            emergencyDetected = true;
          }
        }
      } catch (err) {
        pushTurn(
          'system',
          `STT fallback failed: ${err instanceof Error ? err.message : String(err)}`,
          'system-event'
        );
      }
    }
  };

  try {
    if (isExotelSim) {
      const connectedEvt = { event: 'connected' };
      ws.send(JSON.stringify(connectedEvt));
      recordExotelEvent('sent', 'connected', connectedEvt);

      // Send both snake_case (Exotel docs) and camelCase (observed server response echo)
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
          from: scenario.persona.phone,
          to: '0000000000',
          media_format: {
            encoding: 'raw/slin',
            sample_rate: '8000',
            bit_rate: '16',
          },
          custom_parameters: {
            qaHarness: 'true',
            scenarioCode: scenario.code,
            simulationMode: 'exotel-protocol-only',
          },
        },
      };
      ws.send(JSON.stringify(startEvt));
      recordExotelEvent('sent', 'start', startEvt);

      pushTurn(
        'system',
        `Exotel simulation started (stream=${streamSid}, call=${callSid}, raw/slin 8kHz 16-bit LE, 1600B/100ms chunks; zero credits, no phone leg).`,
        'system-event'
      );
    } else {
      ws.send(
        JSON.stringify({
          type: 'start',
          source: 'qa-harness',
          scenarioCode: scenario.code,
          callerPhone: scenario.persona.phone,
          language: scenario.persona.languageStyle === 'indian-english' ? 'en-IN' : 'hi-IN',
        })
      );
    }

    const abortSignal = options?.abortSignal;
    let stoppedByOwner = false;
    const sleepAbortable = (ms: number) =>
      new Promise<void>((resolve) => {
        if (ms <= 0 || abortSignal?.aborted) return resolve();
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          abortSignal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        abortSignal?.addEventListener('abort', onAbort, { once: true });
      });
    const onExternalAbort = () => {
      stoppedByOwner = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (agentTurnResolver) {
        const res = agentTurnResolver;
        agentTurnResolver = null;
        res();
      }
      if (!wsClosed && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    };
    abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
    let lastPatientSimAt = 0;

    await waitForAgentReply(10_000);

    if (scenario.goal === 'silence') {
      const waitEnd = Date.now() + 34_000;
      while (!wsClosed && !abortSignal?.aborted && Date.now() < waitEnd) {
        await waitForAgentReply(9000);
      }
    } else {
      const maxTurns = 10;
      for (let i = 1; i <= maxTurns; i += 1) {
        if (wsClosed || abortSignal?.aborted || Date.now() - startTime >= MAX_CALL_DURATION_MS) {
          break;
        }

        // Token-saving pacing: minimum 4s gap between patient-simulator model calls
        if (lastPatientSimAt > 0) {
          const elapsed = Date.now() - lastPatientSimAt;
          if (elapsed < MIN_PATIENT_TURN_GAP_MS) {
            await sleepAbortable(MIN_PATIENT_TURN_GAP_MS - elapsed);
          }
          if (wsClosed || abortSignal?.aborted) break;
        }
        lastPatientSimAt = Date.now();

        const patientTurn = await generatePatientTurn(scenario, transcript, i);
        if (abortSignal?.aborted || !patientTurn.reply?.trim()) break;

        const patientOffsetMs = Date.now() - startTime;
        pushTurn('patient', patientTurn.reply, 'tts-input');
        if (
          /(bye|goodbye|namaste|dhanyawad|धन्यवाद|नमस्ते|अलविदा)/i.test(patientTurn.reply) &&
          savedAppointment
        ) {
          goodbyeSentAt = Date.now();
        }

        try {
          const audio = await synthesizePatientSpeech(
            patientTurn.reply,
            scenario.persona.languageStyle,
            isExotelSim ? 'audio/slin-8k' : 'audio/l16'
          );
          audioSegments.push({ offsetMs: patientOffsetMs, pcm8k: audio.pcm8k });

          if (isExotelSim) {
            // Stream 100ms / 1600-byte raw/slin 8kHz frames matching Exotel handler
            const chunks = chunkPcmForExotel(audio.pcm8k, EXOTEL_CHUNK_BYTES);
            for (const chunk of chunks) {
              if (wsClosed || ws.readyState !== WebSocket.OPEN) break;
              const mediaEvt = {
                event: 'media',
                sequence_number: String(mediaSeq++),
                stream_sid: streamSid,
                streamSid,
                media: {
                  chunk: String(mediaChunkNum++),
                  timestamp: String(Date.now() - startTime),
                  payload: chunk.toString('base64'),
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
                  payload: `<base64 ${chunk.length} bytes raw/slin 8kHz>`,
                },
              });
              // Pace lightly so the server receives smooth realistic frames
              await new Promise((r) => setTimeout(r, 40));
            }
          } else {
            ws.send(
              JSON.stringify({
                type: 'audio',
                mime_type: audio.mimeType,
                data: audio.audioBase64,
                text: patientTurn.reply,
              })
            );
          }
        } catch (ttsErr) {
          pushTurn(
            'system',
            `TTS warning (turn ${i}): ${ttsErr instanceof Error ? ttsErr.message : String(ttsErr)}`,
            'system-event'
          );
        }

        await waitForAgentReply(11_000);
        if (patientTurn.done) break;
      }
    }

    if (!wsClosed && ws.readyState === WebSocket.OPEN) {
      if (isExotelSim) {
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
      ws.close();
    }
  } finally {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (!wsClosed && ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
  }

  emitLive('judging');

  const mixedWavBuffer =
    audioSegments.length > 0 ? buildMixedCallWav(audioSegments, Date.now() - startTime) : null;

  const transcriptSourceNote = isExotelSim
    ? usedSttFallback
      ? 'Exotel simulation (/ws/exotel): captured raw/slin 8kHz agent media transcribed via gemini-3.5-transcribe. Proves Exotel handler code path only; does NOT prove real PSTN phone-number → Exotel leg.'
      : 'Exotel simulation (/ws/exotel): proves Exotel handler code path only; does NOT prove real PSTN phone-number → Exotel leg.'
    : usedSttFallback
      ? 'Captured agent audio transcribed via gemini-3.5-transcribe STT fallback (endpoint omitted some transcript events).'
      : 'Agent transcript read directly from endpoint WebSocket events.';

  if (options?.abortSignal?.aborted) {
    pushTurn('system', 'Stopped by owner (partial transcript saved).', 'system-event');
  }

  return {
    transportMode: isExotelSim ? 'exotel-sim-ws' : 'live-ws',
    transcriptSourceNote: options?.abortSignal?.aborted
      ? `Stopped by owner — ${transcriptSourceNote}`
      : transcriptSourceNote,
    transcript,
    savedAppointment,
    whatsappLogs,
    emergencyDetected,
    maxGapMs,
    hangupLatencyMs,
    errorMessage: wsError || undefined,
    usedSttFallback,
    mixedWavBuffer,
    exotelEvents,
    midCallFlags: evaluateMidCallFlags(transcript, scenario),
    extractedFields: extractFieldsFromTranscript(transcript, scenario),
    stoppedByOwner: Boolean(options?.abortSignal?.aborted),
  };
}
