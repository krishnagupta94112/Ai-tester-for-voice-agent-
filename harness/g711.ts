/**
 * Pure TypeScript ITU-T G.711 (PCMU / PCMA) encoder/decoder and RTP packet helpers.
 * Sample rate: 8000 Hz, 16-bit signed linear mono PCM, 20ms frame = 160 bytes G.711.
 */

export const SIP_SAMPLE_RATE = 8000;
export const SIP_FRAME_SAMPLES = 160; // 20ms @ 8kHz
export const RTP_PT_PCMU = 0;
export const RTP_PT_PCMA = 8;

const MULAW_BIAS = 0x84;
const MULAW_MAX = 0x7fff;

function linearToMuLawSample(sample: number): number {
  let pcm = Math.max(-MULAW_MAX, Math.min(MULAW_MAX, sample));
  let sign = 0;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }
  pcm = Math.min(MULAW_MAX, pcm + MULAW_BIAS);

  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; expMask >>= 1) {
    exponent -= 1;
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function muLawToLinearSample(ulawByte: number): number {
  const u = (~ulawByte) & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  return sign ? -sample : sample;
}

function linearToALawSample(sample: number): number {
  let pcm = Math.max(-32768, Math.min(32767, sample));
  let sign = 0;
  if (pcm < 0) {
    pcm = -pcm - 1;
    sign = 0x80;
  }
  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; expMask >>= 1) {
    exponent -= 1;
  }
  const mantissa = exponent === 0 ? (pcm >> 4) & 0x0f : (pcm >> (exponent + 3)) & 0x0f;
  const alaw = sign | (exponent << 4) | mantissa;
  return (alaw ^ 0xd5) & 0xff;
}

function aLawToLinearSample(alawByte: number): number {
  const a = (alawByte ^ 0x55) & 0xff;
  const sign = a & 0x80;
  const exponent = (a >> 4) & 0x07;
  const mantissa = a & 0x0f;
  let sample = (mantissa << 4) + 8;
  if (exponent !== 0) {
    sample = (sample + 0x100) << (exponent - 1);
  }
  return sign ? sample : -sample;
}

export function encodePcm16ToG711(pcm16: Buffer, codec: 'PCMU' | 'PCMA'): Buffer {
  const sampleCount = Math.floor(pcm16.length / 2);
  const out = Buffer.allocUnsafe(sampleCount);
  const fn = codec === 'PCMA' ? linearToALawSample : linearToMuLawSample;
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = fn(pcm16.readInt16LE(i * 2));
  }
  return out;
}

export function decodeG711ToPcm16(encoded: Buffer, codec: 'PCMU' | 'PCMA'): Buffer {
  const out = Buffer.allocUnsafe(encoded.length * 2);
  const fn = codec === 'PCMA' ? aLawToLinearSample : muLawToLinearSample;
  for (let i = 0; i < encoded.length; i += 1) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, fn(encoded[i]))), i * 2);
  }
  return out;
}

export function buildRtpPacket(params: {
  payloadType: number;
  sequenceNumber: number;
  timestamp: number;
  ssrc: number;
  payload: Buffer;
  marker?: boolean;
}): Buffer {
  const header = Buffer.allocUnsafe(12);
  header[0] = 0x80; // V=2, P=0, X=0, CC=0
  header[1] = (params.marker ? 0x80 : 0x00) | (params.payloadType & 0x7f);
  header.writeUInt16BE(params.sequenceNumber & 0xffff, 2);
  header.writeUInt32BE(params.timestamp >>> 0, 4);
  header.writeUInt32BE(params.ssrc >>> 0, 8);
  return Buffer.concat([header, params.payload]);
}

export interface ParsedRtpPacket {
  payloadType: number;
  sequenceNumber: number;
  timestamp: number;
  ssrc: number;
  payload: Buffer;
}

export function parseRtpPacket(packet: Buffer): ParsedRtpPacket | null {
  if (packet.length < 12) return null;
  const version = (packet[0] >> 6) & 0x03;
  if (version !== 2) return null;
  const hasPadding = ((packet[0] >> 5) & 0x01) === 1;
  const hasExtension = ((packet[0] >> 4) & 0x01) === 1;
  const csrcCount = packet[0] & 0x0f;
  const payloadType = packet[1] & 0x7f;
  const sequenceNumber = packet.readUInt16BE(2);
  const timestamp = packet.readUInt32BE(4);
  const ssrc = packet.readUInt32BE(8);

  let offset = 12 + csrcCount * 4;
  if (offset > packet.length) return null;
  if (hasExtension) {
    if (offset + 4 > packet.length) return null;
    const extLenWords = packet.readUInt16BE(offset + 2);
    offset += 4 + extLenWords * 4;
    if (offset > packet.length) return null;
  }
  let end = packet.length;
  if (hasPadding && end > offset) {
    const padLen = packet[end - 1];
    if (padLen > 0 && end - padLen >= offset) {
      end -= padLen;
    }
  }
  return {
    payloadType,
    sequenceNumber,
    timestamp,
    ssrc,
    payload: packet.subarray(offset, end),
  };
}
