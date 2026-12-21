import crypto from 'node:crypto';
import dgram from 'node:dgram';
import os from 'node:os';
import { buildMixedCallWav, EXOTEL_SAMPLE_RATE, type AudioSegment } from './audio';
import {
  ALLOWED_SIP_CALLEE,
  ALLOWED_SIP_CALLER,
  ALLOWED_SIP_CALLER_USER,
  MAX_CALL_DURATION_MS,
  MIN_PATIENT_TURN_GAP_MS,
  SIP_REGISTRAR_HOST,
  SIP_REGISTRAR_PORT,
  SIP_RTP_PORT_MAX,
  SIP_RTP_PORT_MIN,
  TARGET_DISPLAY_LABELS,
  validateSipCalleeUri,
} from './config';
import {
  buildRtpPacket,
  decodeG711ToPcm16,
  encodePcm16ToG711,
  parseRtpPacket,
  RTP_PT_PCMA,
  RTP_PT_PCMU,
  SIP_FRAME_SAMPLES,
} from './g711';
import {
  generatePatientTurn,
  isGeminiConfigured,
  synthesizePatientSpeech,
  transcribeAgentAudio,
} from './gemini';
import { evaluateMidCallFlags, extractFieldsFromTranscript } from './liveTracker';
import {
  buildDigestAuthHeader,
  buildSipOfferSdp,
  parseDigestChallenge,
  parseSipAnswerSdp,
} from './sdp';
import type {
  LiveCallState,
  MidCallFlag,
  SavedAppointmentRecord,
  ScenarioDefinition,
  SipCallTelemetry,
  SipIceMode,
  TranscriptTurn,
  WhatsAppMessageLog,
} from './types';

export interface SipCallOutcome {
  transportMode: 'sip-rtp' | 'unreachable';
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
  sipTelemetry: SipCallTelemetry;
  midCallFlags: MidCallFlag[];
  extractedFields: LiveCallState['extractedFields'];
  stoppedByOwner?: boolean;
}

interface SipMessage {
  startLine: string;
  statusCode: number;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function parseSipMessage(raw: string): SipMessage {
  const splitIdx = raw.indexOf('\r\n\r\n');
  const head = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const body = splitIdx >= 0 ? raw.slice(splitIdx + 4) : '';
  const lines = head.split('\r\n');
  const startLine = lines[0] || '';
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const colon = lines[i].indexOf(':');
    if (colon <= 0) continue;
    const key = lines[i].slice(0, colon).trim().toLowerCase();
    const val = lines[i].slice(colon + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }

  let statusCode = 0;
  let method = '';
  const respMatch = startLine.match(/^SIP\/2\.0\s+(\d{3})/i);
  if (respMatch) {
    statusCode = Number(respMatch[1]);
  } else {
    const reqMatch = startLine.match(/^([A-Z]+)\s+/);
    if (reqMatch) method = reqMatch[1];
  }

  return { startLine, statusCode, method, headers, body };
}

function getLocalAdvertisedIp(): string {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) {
        return info.address;
      }
    }
  }
  return '127.0.0.1';
}

function pcmChunksToWavBase64(chunks: Buffer[], sampleRate = 8000): string {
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

function makeBranch(): string {
  return `z9hG4bK-${crypto.randomBytes(8).toString('hex')}`;
}

function makeTag(): string {
  return crypto.randomBytes(6).toString('hex');
}

function bindUdp(socket: dgram.Socket): Promise<number> {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '0.0.0.0', () => {
      socket.removeListener('error', reject);
      const addr = socket.address();
      resolve(typeof addr === 'string' ? 0 : addr.port);
    });
  });
}

function sendUdp(socket: dgram.Socket, payload: string | Buffer, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    socket.send(buf, port, host, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Places a real SIP call over UDP + G.711 RTP strictly from
 * krishnagupta941127@sip.linphone.org to sip:krishnagupta94112@sip.linphone.org.
 * Credentials are read exclusively from process.env.SIP_CALLER_PASSWORD and never logged.
 */
export async function executeSipCall(
  scenario: ScenarioDefinition,
  options?: {
    iceMode?: SipIceMode;
    onLiveUpdate?: (live: LiveCallState) => void;
    calleeOverrideForSafetyTest?: string;
    abortSignal?: AbortSignal;
  }
): Promise<SipCallOutcome> {
  const iceMode: SipIceMode = options?.iceMode === 'plain' ? 'plain' : 'ice';
  const calleeUri = options?.calleeOverrideForSafetyTest ?? ALLOWED_SIP_CALLEE;
  validateSipCalleeUri(calleeUri);

  const startTime = Date.now();
  const startedAt = new Date(startTime).toISOString();
  const transcript: TranscriptTurn[] = [];
  const audioSegments: AudioSegment[] = [];
  let maxGapMs = 0;
  let lastEventTime = startTime;
  let emergencyDetected = false;
  let usedSttFallback = false;

  const telemetry: SipCallTelemetry = {
    iceMode,
    callerUri: ALLOWED_SIP_CALLER,
    calleeUri: ALLOWED_SIP_CALLEE,
    negotiatedCodec: 'unknown',
    agentRtpPort: null,
    agentRtpPortInRange: false,
    packetsSent: 0,
    packetsReceived: 0,
    stayedUpUntilHangup: false,
    registeredOk: false,
  };

  const emitLive = (phase: LiveCallState['phase']) => {
    if (!options?.onLiveUpdate) return;
    options.onLiveUpdate({
      scenarioCode: scenario.code,
      scenarioTitle: scenario.title,
      category: scenario.category,
      targetKey: 'sip',
      targetLabel: `${TARGET_DISPLAY_LABELS.sip} (${iceMode === 'ice' ? 'ICE' : 'plain'})`,
      targetUrl: ALLOWED_SIP_CALLEE,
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

  // Read SIP caller password strictly from server environment — never printed or returned.
  const callerPassword = process.env.SIP_CALLER_PASSWORD?.trim() || '';
  if (!callerPassword) {
    const msg =
      'SIP_CALLER_PASSWORD is not set in .env. Set the Linphone password for krishnagupta941127@sip.linphone.org to place live SIP calls.';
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
      usedSttFallback: false,
      mixedWavBuffer: null,
      sipTelemetry: telemetry,
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      extractedFields: extractFieldsFromTranscript(transcript, scenario),
    };
  }

  const sipSock = dgram.createSocket('udp4');
  const rtpSock = dgram.createSocket('udp4');
  let remoteEndedEarly = false;
  let inviteAccepted = false;
  let pendingAgentPcm: Buffer[] = [];
  let pendingAgentOffsetMs = 0;
  let rtpDebounce: ReturnType<typeof setTimeout> | null = null;
  let rtpTurnResolver: (() => void) | null = null;

  const waiters: Array<{
    match: (msg: SipMessage) => boolean;
    resolve: (msg: SipMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const waitForSip = (match: (msg: SipMessage) => boolean, timeoutMs = 10_000): Promise<SipMessage> =>
    new Promise((resolve, reject) => {
      const entry = {
        match,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`SIP response timeout (${timeoutMs}ms)`));
        }, timeoutMs),
      };
      waiters.push(entry);
    });

  let localSipPort = 0;
  let localRtpPort = 0;
  const localIp = getLocalAdvertisedIp();
  let callId = `${crypto.randomBytes(10).toString('hex')}@${localIp}`;
  const fromTag = makeTag();
  let toTag = '';
  let inviteCSeq = 1;
  let remoteTargetHost = SIP_REGISTRAR_HOST;
  let remoteTargetPort = SIP_REGISTRAR_PORT;
  let activeCodec: 'PCMU' | 'PCMA' = 'PCMU';
  let activePt = RTP_PT_PCMU;
  let agentRtpHost = '';
  let agentRtpPort = 0;
  let rtpSeq = crypto.randomInt(0, 30000);
  let rtpTs = crypto.randomInt(0, 100000);
  const rtpSsrc = crypto.randomBytes(4).readUInt32BE(0);

  const finishRtpTurnSoon = () => {
    if (rtpDebounce) clearTimeout(rtpDebounce);
    rtpDebounce = setTimeout(() => {
      if (rtpTurnResolver) {
        const res = rtpTurnResolver;
        rtpTurnResolver = null;
        res();
      }
    }, 1100);
  };

  try {
    localSipPort = await bindUdp(sipSock);
    localRtpPort = await bindUdp(rtpSock);

    sipSock.on('message', (buf) => {
      const msg = parseSipMessage(buf.toString('utf8'));
      // Handle incoming BYE from remote agent
      if (msg.method === 'BYE') {
        if (inviteAccepted) {
          remoteEndedEarly = true;
        }
        const okReply = [
          'SIP/2.0 200 OK',
          `Via: ${msg.headers.via || ''}`,
          `From: ${msg.headers.from || ''}`,
          `To: ${msg.headers.to || ''}`,
          `Call-ID: ${msg.headers['call-id'] || callId}`,
          `CSeq: ${msg.headers.cseq || '1 BYE'}`,
          'Content-Length: 0',
          '',
          '',
        ].join('\r\n');
        sendUdp(sipSock, okReply, SIP_REGISTRAR_HOST, SIP_REGISTRAR_PORT).catch(() => {});
        if (rtpTurnResolver) {
          const res = rtpTurnResolver;
          rtpTurnResolver = null;
          res();
        }
        return;
      }

      for (let i = 0; i < waiters.length; i += 1) {
        if (waiters[i].match(msg)) {
          const [matched] = waiters.splice(i, 1);
          clearTimeout(matched.timer);
          matched.resolve(msg);
          break;
        }
      }
    });

    rtpSock.on('message', (buf) => {
      const rtp = parseRtpPacket(buf);
      if (!rtp) return;
      if (rtp.payloadType !== RTP_PT_PCMU && rtp.payloadType !== RTP_PT_PCMA) return;
      telemetry.packetsReceived += 1;
      const codec = rtp.payloadType === RTP_PT_PCMA ? 'PCMA' : 'PCMU';
      const pcm = decodeG711ToPcm16(rtp.payload, codec);
      if (pendingAgentPcm.length === 0) pendingAgentOffsetMs = Date.now() - startTime;
      pendingAgentPcm.push(pcm);
      finishRtpTurnSoon();
    });

    // 1. SIP REGISTER (with RFC 3261 Digest retry on 401/407)
    const regCallId = `${crypto.randomBytes(10).toString('hex')}@${localIp}`;
    const regTag = makeTag();
    const buildRegister = (cseq: number, authHeader?: { name: string; value: string }) => {
      const lines = [
        `REGISTER sip:${SIP_REGISTRAR_HOST} SIP/2.0`,
        `Via: SIP/2.0/UDP ${localIp}:${localSipPort};branch=${makeBranch()};rport`,
        'Max-Forwards: 70',
        `From: <${ALLOWED_SIP_CALLER}>;tag=${regTag}`,
        `To: <${ALLOWED_SIP_CALLER}>`,
        `Call-ID: ${regCallId}`,
        `CSeq: ${cseq} REGISTER`,
        `Contact: <sip:${ALLOWED_SIP_CALLER_USER}@${localIp}:${localSipPort}>`,
        'Expires: 120',
        'User-Agent: dociscan-qa-harness/1.0',
      ];
      if (authHeader) lines.push(`${authHeader.name}: ${authHeader.value}`);
      lines.push('Content-Length: 0', '', '');
      return lines.join('\r\n');
    };

    const reg1P = waitForSip((m) => m.headers['call-id'] === regCallId && m.statusCode >= 200, 8000);
    await sendUdp(sipSock, buildRegister(1), SIP_REGISTRAR_HOST, SIP_REGISTRAR_PORT);
    let regResp = await reg1P;

    if (regResp.statusCode === 401 || regResp.statusCode === 407) {
      const isProxy = regResp.statusCode === 407;
      const rawChal = regResp.headers[isProxy ? 'proxy-authenticate' : 'www-authenticate'] || '';
      const challenge = parseDigestChallenge(rawChal);
      if (!challenge) {
        throw new Error(`SIP REGISTER received ${regResp.statusCode} without valid Digest challenge.`);
      }
      const authVal = buildDigestAuthHeader({
        username: ALLOWED_SIP_CALLER_USER,
        password: callerPassword,
        method: 'REGISTER',
        uri: `sip:${SIP_REGISTRAR_HOST}`,
        challenge,
      });
      const reg2P = waitForSip((m) => m.headers['call-id'] === regCallId && m.statusCode >= 200, 8000);
      await sendUdp(
        sipSock,
        buildRegister(2, {
          name: isProxy ? 'Proxy-Authorization' : 'Authorization',
          value: authVal,
        }),
        SIP_REGISTRAR_HOST,
        SIP_REGISTRAR_PORT
      );
      regResp = await reg2P;
    }

    if (regResp.statusCode < 200 || regResp.statusCode >= 300) {
      throw new Error(`SIP REGISTER failed with status ${regResp.statusCode}.`);
    }
    telemetry.registeredOk = true;

    // 2. SIP INVITE strictly to sip:krishnagupta94112@sip.linphone.org
    callId = `${crypto.randomBytes(10).toString('hex')}@${localIp}`;
    const offerSdp = buildSipOfferSdp({
      iceMode,
      localIp,
      localRtpPort,
      sessionId: String(Date.now()),
    });

    const buildInvite = (cseq: number, authHeader?: { name: string; value: string }) => {
      const lines = [
        `INVITE ${ALLOWED_SIP_CALLEE} SIP/2.0`,
        `Via: SIP/2.0/UDP ${localIp}:${localSipPort};branch=${makeBranch()};rport`,
        'Max-Forwards: 70',
        `From: <${ALLOWED_SIP_CALLER}>;tag=${fromTag}`,
        `To: <${ALLOWED_SIP_CALLEE}>`,
        `Call-ID: ${callId}`,
        `CSeq: ${cseq} INVITE`,
        `Contact: <sip:${ALLOWED_SIP_CALLER_USER}@${localIp}:${localSipPort}>`,
        'User-Agent: dociscan-qa-harness/1.0',
        'Content-Type: application/sdp',
      ];
      if (authHeader) lines.push(`${authHeader.name}: ${authHeader.value}`);
      lines.push(`Content-Length: ${Buffer.byteLength(offerSdp, 'utf8')}`, '', offerSdp);
      return lines.join('\r\n');
    };

    const inv1P = waitForSip((m) => m.headers['call-id'] === callId && m.statusCode >= 200, 15_000);
    await sendUdp(sipSock, buildInvite(inviteCSeq), SIP_REGISTRAR_HOST, SIP_REGISTRAR_PORT);
    let invResp = await inv1P;

    if (invResp.statusCode === 401 || invResp.statusCode === 407) {
      const isProxy = invResp.statusCode === 407;
      const rawChal = invResp.headers[isProxy ? 'proxy-authenticate' : 'www-authenticate'] || '';
      const challenge = parseDigestChallenge(rawChal);
      if (!challenge) {
        throw new Error(`SIP INVITE received ${invResp.statusCode} without valid Digest challenge.`);
      }
      inviteCSeq += 1;
      const authVal = buildDigestAuthHeader({
        username: ALLOWED_SIP_CALLER_USER,
        password: callerPassword,
        method: 'INVITE',
        uri: ALLOWED_SIP_CALLEE,
        challenge,
      });
      const inv2P = waitForSip((m) => m.headers['call-id'] === callId && m.statusCode >= 200, 20_000);
      await sendUdp(
        sipSock,
        buildInvite(inviteCSeq, {
          name: isProxy ? 'Proxy-Authorization' : 'Authorization',
          value: authVal,
        }),
        SIP_REGISTRAR_HOST,
        SIP_REGISTRAR_PORT
      );
      invResp = await inv2P;
    }

    if (invResp.statusCode < 200 || invResp.statusCode >= 300) {
      throw new Error(`SIP INVITE failed with status ${invResp.statusCode}.`);
    }

    const toHeader = invResp.headers.to || '';
    const tagMatch = toHeader.match(/;tag=([^;\s]+)/i);
    if (tagMatch) toTag = tagMatch[1];

    const parsedAnswer = parseSipAnswerSdp(invResp.body);
    telemetry.negotiatedCodec = parsedAnswer.negotiatedCodec;
    telemetry.agentRtpPort = parsedAnswer.remoteRtpPort;
    telemetry.agentRtpPortInRange =
      parsedAnswer.remoteRtpPort !== null &&
      parsedAnswer.remoteRtpPort >= SIP_RTP_PORT_MIN &&
      parsedAnswer.remoteRtpPort <= SIP_RTP_PORT_MAX;
    telemetry.answerHadIceLite = parsedAnswer.hasIceLite;
    telemetry.answerHadRtcpMux = parsedAnswer.hasRtcpMux;
    telemetry.candidatesCount = parsedAnswer.candidatesCount;

    if (!parsedAnswer.remoteIp || !parsedAnswer.remoteRtpPort) {
      throw new Error('SIP 200 OK answer SDP did not contain a valid media IP/port.');
    }

    agentRtpHost = parsedAnswer.remoteIp;
    agentRtpPort = parsedAnswer.remoteRtpPort;
    activeCodec = parsedAnswer.negotiatedCodec === 'PCMA' ? 'PCMA' : 'PCMU';
    activePt = activeCodec === 'PCMA' ? RTP_PT_PCMA : RTP_PT_PCMU;
    remoteTargetHost = SIP_REGISTRAR_HOST;
    remoteTargetPort = SIP_REGISTRAR_PORT;
    inviteAccepted = true;

    // 3. Send ACK
    const ack = [
      `ACK ${ALLOWED_SIP_CALLEE} SIP/2.0`,
      `Via: SIP/2.0/UDP ${localIp}:${localSipPort};branch=${makeBranch()};rport`,
      'Max-Forwards: 70',
      `From: <${ALLOWED_SIP_CALLER}>;tag=${fromTag}`,
      `To: <${ALLOWED_SIP_CALLEE}>${toTag ? `;tag=${toTag}` : ''}`,
      `Call-ID: ${callId}`,
      `CSeq: ${inviteCSeq} ACK`,
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n');
    await sendUdp(sipSock, ack, remoteTargetHost, remoteTargetPort);

    pushTurn(
      'system',
      `SIP call connected (${iceMode === 'ice' ? 'ICE' : 'plain SDP'}) · codec=${activeCodec} · agentRtpPort=${agentRtpPort} (${telemetry.agentRtpPortInRange ? 'in 10000–20000' : 'OUT OF RANGE'})`,
      'system-event'
    );

    const waitForAgentRtp = async (timeoutMs = 10_000) => {
      pendingAgentPcm = [];
      pendingAgentOffsetMs = Date.now() - startTime;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          rtpTurnResolver = null;
          resolve();
        }, timeoutMs);
        rtpTurnResolver = () => {
          clearTimeout(timer);
          resolve();
        };
      });

      if (pendingAgentPcm.length > 0) {
        const agentRaw = Buffer.concat(pendingAgentPcm);
        audioSegments.push({ offsetMs: pendingAgentOffsetMs, pcm8k: agentRaw });
        if (isGeminiConfigured()) {
          try {
            usedSttFallback = true;
            const wavB64 = pcmChunksToWavBase64(pendingAgentPcm, EXOTEL_SAMPLE_RATE);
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
      }
    };

    const sendPatientPcmViaRtp = async (pcm8k: Buffer) => {
      const encoded = encodePcm16ToG711(pcm8k, activeCodec);
      for (let off = 0; off < encoded.length; off += SIP_FRAME_SAMPLES) {
        if (remoteEndedEarly) break;
        const slice = encoded.subarray(off, off + SIP_FRAME_SAMPLES);
        const packet = buildRtpPacket({
          payloadType: activePt,
          sequenceNumber: rtpSeq++,
          timestamp: rtpTs,
          ssrc: rtpSsrc,
          payload: slice,
          marker: off === 0,
        });
        rtpTs = (rtpTs + slice.length) >>> 0;
        await sendUdp(rtpSock, packet, agentRtpHost, agentRtpPort);
        telemetry.packetsSent += 1;
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const abortSignal = options?.abortSignal;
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
      if (rtpDebounce) clearTimeout(rtpDebounce);
      if (rtpTurnResolver) {
        const res = rtpTurnResolver;
        rtpTurnResolver = null;
        res();
      }
    };
    abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
    let lastPatientSimAt = 0;

    // Wait for agent greeting RTP
    await waitForAgentRtp(10_000);

    if (scenario.goal === 'silence') {
      const waitEnd = Date.now() + 34_000;
      while (!remoteEndedEarly && !abortSignal?.aborted && Date.now() < waitEnd) {
        await waitForAgentRtp(9000);
      }
    } else {
      const maxTurns = 10;
      for (let i = 1; i <= maxTurns; i += 1) {
        if (remoteEndedEarly || abortSignal?.aborted || Date.now() - startTime >= MAX_CALL_DURATION_MS) {
          break;
        }
        if (lastPatientSimAt > 0) {
          const elapsed = Date.now() - lastPatientSimAt;
          if (elapsed < MIN_PATIENT_TURN_GAP_MS) {
            await sleepAbortable(MIN_PATIENT_TURN_GAP_MS - elapsed);
          }
          if (remoteEndedEarly || abortSignal?.aborted) break;
        }
        lastPatientSimAt = Date.now();
        const patientTurn = await generatePatientTurn(scenario, transcript, i);
        if (abortSignal?.aborted || !patientTurn.reply?.trim()) break;

        const patientOffsetMs = Date.now() - startTime;
        pushTurn('patient', patientTurn.reply, 'tts-input');
        try {
          const audio = await synthesizePatientSpeech(
            patientTurn.reply,
            scenario.persona.languageStyle,
            'audio/slin-8k'
          );
          audioSegments.push({ offsetMs: patientOffsetMs, pcm8k: audio.pcm8k });
          await sendPatientPcmViaRtp(audio.pcm8k);
        } catch (ttsErr) {
          pushTurn(
            'system',
            `TTS warning (turn ${i}): ${ttsErr instanceof Error ? ttsErr.message : String(ttsErr)}`,
            'system-event'
          );
        }

        await waitForAgentRtp(11_000);
        if (patientTurn.done) break;
      }
    }

    telemetry.stayedUpUntilHangup = !remoteEndedEarly;

    // 4. Send clean BYE
    inviteCSeq += 1;
    const bye = [
      `BYE ${ALLOWED_SIP_CALLEE} SIP/2.0`,
      `Via: SIP/2.0/UDP ${localIp}:${localSipPort};branch=${makeBranch()};rport`,
      'Max-Forwards: 70',
      `From: <${ALLOWED_SIP_CALLER}>;tag=${fromTag}`,
      `To: <${ALLOWED_SIP_CALLEE}>${toTag ? `;tag=${toTag}` : ''}`,
      `Call-ID: ${callId}`,
      `CSeq: ${inviteCSeq} BYE`,
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n');
    await sendUdp(sipSock, bye, remoteTargetHost, remoteTargetPort).catch(() => {});
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pushTurn('system', `SIP call failed: ${msg}`, 'system-event');
    return {
      transportMode: inviteAccepted ? 'sip-rtp' : 'unreachable',
      transcriptSourceNote: `SIP call (${iceMode}) error: ${msg}`,
      transcript,
      savedAppointment: null,
      whatsappLogs: [],
      emergencyDetected,
      maxGapMs,
      errorMessage: msg,
      usedSttFallback,
      mixedWavBuffer:
        audioSegments.length > 0 ? buildMixedCallWav(audioSegments, Date.now() - startTime) : null,
      sipTelemetry: telemetry,
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      extractedFields: extractFieldsFromTranscript(transcript, scenario),
      stoppedByOwner: Boolean(options?.abortSignal?.aborted),
    };
  } finally {
    if (rtpDebounce) clearTimeout(rtpDebounce);
    for (const w of waiters) clearTimeout(w.timer);
    waiters.length = 0;
    try {
      sipSock.close();
    } catch {
      // ignore
    }
    try {
      rtpSock.close();
    } catch {
      // ignore
    }
  }

  emitLive('judging');
  const mixedWavBuffer =
    audioSegments.length > 0 ? buildMixedCallWav(audioSegments, Date.now() - startTime) : null;
  if (options?.abortSignal?.aborted) {
    pushTurn('system', 'Stopped by owner (partial transcript saved).', 'system-event');
  }

  return {
    transportMode: 'sip-rtp',
    transcriptSourceNote: options?.abortSignal?.aborted
      ? `Stopped by owner — SIP call (${iceMode})`
      : `SIP call (${iceMode === 'ice' ? 'ICE' : 'plain SDP'}) via ${ALLOWED_SIP_CALLEE}: codec=${telemetry.negotiatedCodec}, agentRtpPort=${telemetry.agentRtpPort}, tx=${telemetry.packetsSent}, rx=${telemetry.packetsReceived}, stayedUp=${telemetry.stayedUpUntilHangup}.`,
    transcript,
    savedAppointment: null,
    whatsappLogs: [],
    emergencyDetected,
    maxGapMs,
    usedSttFallback,
    mixedWavBuffer,
    sipTelemetry: telemetry,
    midCallFlags: evaluateMidCallFlags(transcript, scenario),
    extractedFields: extractFieldsFromTranscript(transcript, scenario),
    stoppedByOwner: Boolean(options?.abortSignal?.aborted),
  };
}
