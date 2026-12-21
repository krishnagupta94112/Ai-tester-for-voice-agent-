import crypto from 'node:crypto';
import type { SipIceMode } from './types';

export interface SipOfferOptions {
  iceMode: SipIceMode;
  localIp: string;
  localRtpPort: number;
  sessionId: string;
  srflxIp?: string;
  srflxPort?: number;
}

/**
 * Generates an SDP offer for G.711 (PCMU/PCMA) SIP audio calls.
 * - "plain": standard SDP without ICE/BUNDLE/rtcp-mux (like Zoiper / BSNL trunks).
 * - "ice": Linphone-style ICE offer with a=ice-ufrag, a=ice-pwd, a=candidate,
 *          a=group:BUNDLE, and a=rtcp-mux to exercise ICE-lite and STUN handling.
 */
export function buildSipOfferSdp(opts: SipOfferOptions): string {
  const lines: string[] = [
    'v=0',
    `o=dociscanqa ${opts.sessionId} 1 IN IP4 ${opts.localIp}`,
    's=DociscanQA',
    `c=IN IP4 ${opts.localIp}`,
    't=0 0',
  ];

  if (opts.iceMode === 'ice') {
    lines.push('a=group:BUNDLE 0');
  }

  lines.push(
    `m=audio ${opts.localRtpPort} RTP/AVP 0 8 101`,
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=rtpmap:101 telephone-event/8000',
    'a=fmtp:101 0-16',
    'a=ptime:20',
    'a=sendrecv'
  );

  if (opts.iceMode === 'ice') {
    const ufrag = crypto.randomBytes(6).toString('hex');
    const pwd = crypto.randomBytes(16).toString('hex');
    lines.push(
      'a=mid:0',
      'a=rtcp-mux',
      `a=ice-ufrag:${ufrag}`,
      `a=ice-pwd:${pwd}`,
      'a=ice-options:trickle',
      `a=candidate:1 1 UDP 2122260223 ${opts.localIp} ${opts.localRtpPort} typ host`
    );
    if (opts.srflxIp && opts.srflxPort) {
      lines.push(
        `a=candidate:2 1 UDP 1686052607 ${opts.srflxIp} ${opts.srflxPort} typ srflx raddr ${opts.localIp} rport ${opts.localRtpPort}`
      );
    }
  }

  return lines.join('\r\n') + '\r\n';
}

export interface ParsedSipAnswerSdp {
  remoteIp: string | null;
  remoteRtpPort: number | null;
  negotiatedCodec: 'PCMU' | 'PCMA' | 'unknown';
  payloadType: number | null;
  hasIceLite: boolean;
  hasIceUfrag: boolean;
  hasRtcpMux: boolean;
  candidatesCount: number;
}

export function parseSipAnswerSdp(sdp: string): ParsedSipAnswerSdp {
  let remoteIp: string | null = null;
  let remoteRtpPort: number | null = null;
  let negotiatedCodec: 'PCMU' | 'PCMA' | 'unknown' = 'unknown';
  let payloadType: number | null = null;
  let hasIceLite = false;
  let hasIceUfrag = false;
  let hasRtcpMux = false;
  let candidatesCount = 0;

  const lines = sdp.split(/\r?\n/);
  const mediaPts: number[] = [];
  const ptCodecMap = new Map<number, 'PCMU' | 'PCMA'>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('c=IN IP4 ')) {
      remoteIp = line.slice('c=IN IP4 '.length).trim();
    } else if (line.startsWith('m=audio ')) {
      const parts = line.split(/\s+/);
      const portNum = Number(parts[1]);
      if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
        remoteRtpPort = portNum;
      }
      for (let i = 3; i < parts.length; i += 1) {
        const pt = Number(parts[i]);
        if (Number.isInteger(pt)) mediaPts.push(pt);
      }
    } else if (line.startsWith('a=rtpmap:')) {
      const m = line.match(/^a=rtpmap:(\d+)\s+(PCMU|PCMA)\/8000/i);
      if (m) {
        ptCodecMap.set(Number(m[1]), m[2].toUpperCase() as 'PCMU' | 'PCMA');
      }
    } else if (/^a=ice-lite$/i.test(line)) {
      hasIceLite = true;
    } else if (/^a=ice-ufrag:/i.test(line)) {
      hasIceUfrag = true;
    } else if (/^a=rtcp-mux$/i.test(line)) {
      hasRtcpMux = true;
    } else if (/^a=candidate:/i.test(line)) {
      candidatesCount += 1;
    }
  }

  for (const pt of mediaPts) {
    if (ptCodecMap.has(pt)) {
      payloadType = pt;
      negotiatedCodec = ptCodecMap.get(pt)!;
      break;
    }
    if (pt === 0) {
      payloadType = 0;
      negotiatedCodec = 'PCMU';
      break;
    }
    if (pt === 8) {
      payloadType = 8;
      negotiatedCodec = 'PCMA';
      break;
    }
  }

  return {
    remoteIp,
    remoteRtpPort,
    negotiatedCodec,
    payloadType,
    hasIceLite,
    hasIceUfrag,
    hasRtcpMux,
    candidatesCount,
  };
}

export interface DigestChallenge {
  realm: string;
  nonce: string;
  qop?: string;
  opaque?: string;
  algorithm?: string;
}

export function parseDigestChallenge(headerValue: string): DigestChallenge | null {
  if (!headerValue || !/^Digest\s+/i.test(headerValue.trim())) return null;
  const body = headerValue.trim().replace(/^Digest\s+/i, '');
  const fields: Record<string, string> = {};
  const regex = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    fields[match[1].toLowerCase()] = match[2] ?? match[3] ?? '';
  }
  if (!fields.realm || !fields.nonce) return null;
  return {
    realm: fields.realm,
    nonce: fields.nonce,
    qop: fields.qop,
    opaque: fields.opaque,
    algorithm: fields.algorithm || 'MD5',
  };
}

function md5(input: string): string {
  return crypto.createHash('md5').update(input).digest('hex');
}

export function buildDigestAuthHeader(params: {
  username: string;
  password: string;
  method: string;
  uri: string;
  challenge: DigestChallenge;
  nc?: string;
  cnonce?: string;
}): string {
  const ha1 = md5(`${params.username}:${params.challenge.realm}:${params.password}`);
  const ha2 = md5(`${params.method}:${params.uri}`);
  const hasAuthQop = params.challenge.qop
    ?.split(',')
    .map((q) => q.trim().toLowerCase())
    .includes('auth');

  let response: string;
  let extra = '';
  if (hasAuthQop) {
    const nc = params.nc || '00000001';
    const cnonce = params.cnonce || crypto.randomBytes(8).toString('hex');
    response = md5(`${ha1}:${params.challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`);
    extra = `, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
  } else {
    response = md5(`${ha1}:${params.challenge.nonce}:${ha2}`);
  }

  const opaquePart = params.challenge.opaque ? `, opaque="${params.challenge.opaque}"` : '';
  return `Digest username="${params.username}", realm="${params.challenge.realm}", nonce="${params.challenge.nonce}", uri="${params.uri}", response="${response}", algorithm=MD5${extra}${opaquePart}`;
}
