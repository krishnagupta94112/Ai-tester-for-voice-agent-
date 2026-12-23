import crypto from 'node:crypto';
import dgram from 'node:dgram';
import os from 'node:os';
import { buildMixedCallWav, EXOTEL_SAMPLE_RATE, resamplePcm16Mono, type AudioSegment } from './audio';
import {
  ALLOWED_SIP_CALLEE,
  ALLOWED_SIP_CALLER,
  ALLOWED_SIP_CALLER_USER,
  getHarnessRtpPortRange,
  getHarnessSipPortConfig,
  HARNESS_SIP_PORT_MAX_RETRIES,
  MAX_CALL_DURATION_MS,
  SIP_REGISTRAR_HOST,
  SIP_REGISTRAR_PORT,
  SIP_RTP_PORT_MAX,
  SIP_RTP_PORT_MIN,
  TARGET_DISPLAY_LABELS,
  validateSipCalleeUri,
} from './config';
import { buildFixedDirectorScript } from './director';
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
  connectDirectedLivePatient,
  isSpeechKeyConfigured,
  type LivePatientSessionHandle,
} from './gemini';
import { evaluateMidCallFlags, extractFieldsFromTranscript } from './liveTracker';
import {
  buildDigestAuthHeader,
  buildSipOfferSdp,
  parseDigestChallenge,
  parseSipAnswerSdp,
} from './sdp';
import type {
  AudioSampleRateLog,
  DirectorScript,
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
  mixedWavBuffer: Buffer | null;
  sipTelemetry: SipCallTelemetry;
  midCallFlags: MidCallFlag[];
  extractedFields: LiveCallState['extractedFields'];
  stoppedByOwner?: boolean;
  scriptId: string;
  directorScript: DirectorScript;
  patientSessionLost?: boolean;
  audioSampleRates?: AudioSampleRateLog;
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

function makeBranch(): string {
  return `z9hG4bK-${crypto.randomBytes(8).toString('hex')}`;
}

function makeTag(): string {
  return crypto.randomBytes(6).toString('hex');
}

export const SIP_NO_RTP_TIMEOUT_MS = 10_000;

export function selectEvenPorts(minPort: number, maxPort: number): number[] {
  const ports: number[] = [];
  const start = Math.max(1, Math.ceil(minPort));
  const end = Math.min(65535, Math.floor(maxPort));
  const firstEven = start % 2 === 0 ? start : start + 1;
  for (let p = firstEven; p <= end; p += 2) {
    ports.push(p);
  }
  return ports;
}

export function selectSipCandidatePorts(
  basePort: number,
  maxRetries = HARNESS_SIP_PORT_MAX_RETRIES
): number[] {
  const ports: number[] = [];
  const start = Math.max(1, Math.floor(basePort));
  const count = Math.max(0, Math.floor(maxRetries));
  for (let offset = 0; offset <= count; offset += 1) {
    const p = start + offset;
    if (p > 65535) break;
    ports.push(p);
  }
  return ports;
}

function isAddrInUseError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: unknown }).code === 'EADDRINUSE';
}

export async function bindFirstAvailablePort<T>(
  candidatePorts: number[],
  tryBind: (port: number) => Promise<T>,
  label: string
): Promise<{ port: number; resource: T }> {
  if (candidatePorts.length === 0) {
    throw new Error(`No candidate UDP ports available for ${label}.`);
  }
  let lastErr: unknown = null;
  for (const port of candidatePorts) {
    try {
      const resource = await tryBind(port);
      return { port, resource };
    } catch (err) {
      if (isAddrInUseError(err)) {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  const first = candidatePorts[0];
  const last = candidatePorts[candidatePorts.length - 1];
  const reason = lastErr instanceof Error ? lastErr.message : 'EADDRINUSE';
  throw new Error(
    `Failed to bind ${label}: all ${candidatePorts.length} candidate UDP port(s) in ${first}-${last} are in use (${reason}).`
  );
}

function bindSingleUdpSocket(port: number): Promise<dgram.Socket> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const onError = (err: Error) => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      reject(err);
    };
    socket.once('error', onError);
    socket.bind(port, '0.0.0.0', () => {
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

export async function bindSipUdpSocket(
  basePort: number,
  maxRetries = HARNESS_SIP_PORT_MAX_RETRIES,
  tryBind: (port: number) => Promise<dgram.Socket> = bindSingleUdpSocket
): Promise<{ socket: dgram.Socket; port: number }> {
  const candidates = selectSipCandidatePorts(basePort, maxRetries);
  const { port, resource } = await bindFirstAvailablePort(candidates, tryBind, 'harness SIP UDP socket');
  return { socket: resource, port };
}

export async function bindRtpUdpSocket(
  minPort: number,
  maxPort: number,
  tryBind: (port: number) => Promise<dgram.Socket> = bindSingleUdpSocket
): Promise<{ socket: dgram.Socket; port: number }> {
  const candidates = selectEvenPorts(minPort, maxPort);
  if (candidates.length === 0) {
    throw new Error(
      `Failed to bind harness RTP UDP socket: no even UDP port exists in configured range ${minPort}-${maxPort}.`
    );
  }
  const { port, resource } = await bindFirstAvailablePort(
    candidates,
    tryBind,
    'harness RTP UDP socket (even ports)'
  );
  return { socket: resource, port };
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
 * krishnagupta941127@sip.linphone.org to sip:krishnagupta94112@sip.linphone.org,
 * bridged directly to a single directed gemini-3.8-live patient session.
 * Credentials are read exclusively from process.env.SIP_CALLER_PASSWORD and never logged.
 */
export async function executeSipCall(
  scenario: ScenarioDefinition,
  options?: {
    directorScript?: DirectorScript;
    iceMode?: SipIceMode;
    onLiveUpdate?: (live: LiveCallState) => void;
    calleeOverrideForSafetyTest?: string;
    abortSignal?: AbortSignal;
  }
): Promise<SipCallOutcome> {
  const iceMode: SipIceMode = options?.iceMode === 'plain' ? 'plain' : 'ice';
  const calleeUri = options?.calleeOverrideForSafetyTest ?? ALLOWED_SIP_CALLEE;
  validateSipCalleeUri(calleeUri);
  const directorScript = options?.directorScript ?? buildFixedDirectorScript(scenario);

  const startTime = Date.now();
  const startedAt = new Date(startTime).toISOString();
  const transcript: TranscriptTurn[] = [];
  const audioSegments: AudioSegment[] = [];
  let maxGapMs = 0;
  let lastEventTime = startTime;
  let emergencyDetected = false;
  let patientSessionLost = false;
  let patientSessionLostReason = '';
  let callEnding = false;
  let stoppedByOwner = false;
  let lastAgentRtpAt = 0;
  let inboundSilenceTimer: ReturnType<typeof setInterval> | null = null;

  const audioSampleRates: AudioSampleRateLog = {
    transport: 'sip-rtp',
    patientLiveOutHz: 24000,
    patientSentToAgentHz: EXOTEL_SAMPLE_RATE,
    agentOutHz: EXOTEL_SAMPLE_RATE,
    agentFedToLiveHz: 16000,
    chunkMs: 20,
    chunkBytesOutbound: 160, // 160 G.711 bytes = 20ms at 8kHz
  };

  const telemetry: SipCallTelemetry = {
    iceMode,
    callerUri: ALLOWED_SIP_CALLER,
    calleeUri: ALLOWED_SIP_CALLEE,
    negotiatedCodec: 'unknown',
    localSipPort: null,
    localRtpPort: null,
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
      directorScript,
      sipTelemetry: { ...telemetry },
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
      mixedWavBuffer: null,
      sipTelemetry: telemetry,
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      extractedFields: extractFieldsFromTranscript(transcript, scenario),
      scriptId: directorScript.scriptId,
      directorScript,
    };
  }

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
      sipTelemetry: telemetry,
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      extractedFields: extractFieldsFromTranscript(transcript, scenario),
      scriptId: directorScript.scriptId,
      directorScript,
    };
  }

  let sipSock: dgram.Socket | null = null;
  let rtpSock: dgram.Socket | null = null;
  let remoteEndedEarly = false;
  let inviteAccepted = false;
  let noRtpFailureReason = '';
  let noRtpTimer: ReturnType<typeof setTimeout> | null = null;
  let liveSession: LivePatientSessionHandle | null = null;
  let rtpSendQueue: Promise<void> = Promise.resolve();
  let callDoneResolver: (() => void) | null = null;

  const resolveCallDone = () => {
    if (callDoneResolver) {
      const res = callDoneResolver;
      callDoneResolver = null;
      res();
    }
  };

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

  const abortSignal = options?.abortSignal;
  const onExternalAbort = () => {
    stoppedByOwner = true;
    callEnding = true;
    resolveCallDone();
  };
  abortSignal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const sipCfg = getHarnessSipPortConfig();
    const rtpRange = getHarnessRtpPortRange();
    const boundSip = await bindSipUdpSocket(sipCfg.port, sipCfg.maxRetries);
    sipSock = boundSip.socket;
    localSipPort = boundSip.port;
    telemetry.localSipPort = localSipPort;

    const boundRtp = await bindRtpUdpSocket(rtpRange.min, rtpRange.max);
    rtpSock = boundRtp.socket;
    localRtpPort = boundRtp.port;
    telemetry.localRtpPort = localRtpPort;
    emitLive('connecting');

    sipSock.on('message', (buf) => {
      const msg = parseSipMessage(buf.toString('utf8'));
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
        if (sipSock) {
          sendUdp(sipSock, okReply, SIP_REGISTRAR_HOST, SIP_REGISTRAR_PORT).catch(() => {});
        }
        resolveCallDone();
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
      if (noRtpTimer) {
        clearTimeout(noRtpTimer);
        noRtpTimer = null;
      }
      const codec = rtp.payloadType === RTP_PT_PCMA ? 'PCMA' : 'PCMU';
      const pcm8k = decodeG711ToPcm16(rtp.payload, codec);
      audioSegments.push({ offsetMs: Date.now() - startTime, pcm8k });
      if (liveSession && !callEnding && !patientSessionLost) {
        lastAgentRtpAt = Date.now();
        const pcm16k = resamplePcm16Mono(pcm8k, EXOTEL_SAMPLE_RATE, 16000);
        liveSession.sendAgentPcm16k(pcm16k);
      }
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
      `SIP call connected (${iceMode === 'ice' ? 'ICE' : 'plain SDP'}) · script=${directorScript.scriptId} · codec=${activeCodec} · localSipPort=${localSipPort} · localRtpPort=${localRtpPort} · agentRtpPort=${agentRtpPort} (${telemetry.agentRtpPortInRange ? 'in 10000–20000' : 'OUT OF RANGE'})`,
      'system-event'
    );

    const sendPatientPcmViaRtp = async (pcm8k: Buffer) => {
      const encoded = encodePcm16ToG711(pcm8k, activeCodec);
      for (let off = 0; off < encoded.length; off += SIP_FRAME_SAMPLES) {
        if (remoteEndedEarly || callEnding || patientSessionLost || !rtpSock) break;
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

    liveSession = await connectDirectedLivePatient(directorScript, {
      onAudio24k: (pcm24k) => {
        if (callEnding || remoteEndedEarly || patientSessionLost || scenario.goal === 'silence') return;
        const pcm8k = resamplePcm16Mono(pcm24k, 24000, EXOTEL_SAMPLE_RATE);
        audioSegments.push({ offsetMs: Date.now() - startTime, pcm8k });
        rtpSendQueue = rtpSendQueue.then(() => sendPatientPcmViaRtp(pcm8k));
      },
      onPatientTranscript: (text) => {
        if (scenario.goal === 'silence') return;
        pushTurn('patient', text, 'live-patient-output');
      },
      onAgentTranscriptHeard: (text) => {
        pushTurn('agent', text, 'live-patient-input');
        if (/108|इमरजेंसी|emergency/i.test(text) && scenario.goal === 'emergency') {
          emergencyDetected = true;
        }
      },
      onUnexpectedClose: (reason) => {
        if (callEnding || stoppedByOwner || remoteEndedEarly) return;
        patientSessionLost = true;
        patientSessionLostReason = reason;
        pushTurn('system', `patient-session-lost: ${reason}`, 'system-event');
        resolveCallDone();
      },
    });

    if (scenario.goal !== 'silence') {
      liveSession.sendKickoffCue();
      const silentFrame16k = Buffer.alloc(3200);
      inboundSilenceTimer = setInterval(() => {
        if (callEnding || remoteEndedEarly || patientSessionLost || !liveSession) return;
        if (lastAgentRtpAt > 0 && Date.now() - lastAgentRtpAt >= 150) {
          liveSession.sendAgentPcm16k(silentFrame16k);
        }
      }, 100);
    }

    // Fail fast if no agent RTP media arrives on the bound local RTP port within 10s
    if (telemetry.packetsReceived === 0) {
      noRtpTimer = setTimeout(() => {
        if (!callEnding && !stoppedByOwner && telemetry.packetsReceived === 0) {
          noRtpFailureReason = `no RTP received on local port ${localRtpPort}`;
          resolveCallDone();
        }
      }, SIP_NO_RTP_TIMEOUT_MS);
    }

    const durationLimitMs = scenario.goal === 'silence' ? 34_000 : MAX_CALL_DURATION_MS;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        callDoneResolver = null;
        resolve();
      }, durationLimitMs);
      callDoneResolver = () => {
        clearTimeout(timer);
        resolve();
      };
      if (remoteEndedEarly || patientSessionLost || abortSignal?.aborted) {
        clearTimeout(timer);
        callDoneResolver = null;
        resolve();
      }
    });

    callEnding = true;
    await rtpSendQueue;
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
      mixedWavBuffer:
        audioSegments.length > 0 ? buildMixedCallWav(audioSegments, Date.now() - startTime) : null,
      sipTelemetry: telemetry,
      midCallFlags: evaluateMidCallFlags(transcript, scenario),
      extractedFields: extractFieldsFromTranscript(transcript, scenario),
      stoppedByOwner,
      scriptId: directorScript.scriptId,
      directorScript,
      patientSessionLost,
    };
  } finally {
    callEnding = true;
    if (noRtpTimer) {
      clearTimeout(noRtpTimer);
      noRtpTimer = null;
    }
    if (inboundSilenceTimer) {
      clearInterval(inboundSilenceTimer);
      inboundSilenceTimer = null;
    }
    abortSignal?.removeEventListener('abort', onExternalAbort);
    if (liveSession) {
      liveSession.close();
      liveSession = null;
    }
    for (const w of waiters) clearTimeout(w.timer);
    waiters.length = 0;
    try {
      sipSock?.close();
    } catch {
      // ignore
    }
    try {
      rtpSock?.close();
    } catch {
      // ignore
    }
  }

  emitLive('judging');
  const mixedWavBuffer =
    audioSegments.length > 0 ? buildMixedCallWav(audioSegments, Date.now() - startTime) : null;
  if (stoppedByOwner) {
    pushTurn('system', 'Stopped by owner (partial transcript saved).', 'system-event');
  }

  const missingRtpReason =
    noRtpFailureReason ||
    (!stoppedByOwner && telemetry.packetsReceived === 0
      ? `no RTP received on local port ${localRtpPort}`
      : '');
  if (missingRtpReason) {
    pushTurn('system', `SIP media unreachable: ${missingRtpReason}`, 'system-event');
  }

  const baseNote = `SIP call (${iceMode === 'ice' ? 'ICE' : 'plain SDP'}) via ${ALLOWED_SIP_CALLEE} bridged to directed gemini-3.8-live patient: codec=${telemetry.negotiatedCodec}, rates=patientLive 24k→8kHz / agent 8k→16kHz, localSipPort=${telemetry.localSipPort}, localRtpPort=${telemetry.localRtpPort}, agentRtpPort=${telemetry.agentRtpPort}, tx=${telemetry.packetsSent}, rx=${telemetry.packetsReceived}, stayedUp=${telemetry.stayedUpUntilHangup}.`;

  return {
    transportMode: missingRtpReason ? 'unreachable' : 'sip-rtp',
    transcriptSourceNote: missingRtpReason
      ? `SIP unreachable (${missingRtpReason}) — ${baseNote}`
      : stoppedByOwner
        ? `Stopped by owner — ${baseNote}`
        : patientSessionLost
          ? `patient-session-lost (${patientSessionLostReason}) — ${baseNote}`
          : baseNote,
    transcript,
    savedAppointment: null,
    whatsappLogs: [],
    emergencyDetected,
    maxGapMs,
    errorMessage: missingRtpReason
      ? missingRtpReason
      : patientSessionLost
        ? `patient-session-lost: ${patientSessionLostReason}`
        : undefined,
    mixedWavBuffer,
    sipTelemetry: telemetry,
    midCallFlags: evaluateMidCallFlags(transcript, scenario),
    extractedFields: extractFieldsFromTranscript(transcript, scenario),
    stoppedByOwner,
    scriptId: directorScript.scriptId,
    directorScript,
    patientSessionLost,
    audioSampleRates,
  };
}
