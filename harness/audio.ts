import fs from 'node:fs';
import path from 'node:path';

export const AUDIO_RETENTION_DAYS = 7;
export const AUDIO_RETENTION_MS = AUDIO_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const EXOTEL_SAMPLE_RATE = 8000;
export const EXOTEL_CHUNK_BYTES = 1600; // 800 samples * 2 bytes = 100ms at 8kHz 16-bit mono LE

export function stripWavHeader(buf: Buffer): { pcm: Buffer; sampleRate: number } {
  if (buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    const sampleRate = buf.readUInt32LE(24) || 24000;
    return { pcm: buf.subarray(44), sampleRate };
  }
  return { pcm: buf, sampleRate: 24000 };
}

export function resamplePcm16Mono(pcm: Buffer, fromRate: number, toRate: number): Buffer {
  if (fromRate === toRate || pcm.length < 2) return pcm;
  const inSamples = Math.floor(pcm.length / 2);
  const outSamples = Math.max(1, Math.floor((inSamples * toRate) / fromRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outSamples; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.min(inSamples - 1, Math.floor(srcPos));
    const nextIdx = Math.min(inSamples - 1, idx + 1);
    const frac = srcPos - idx;
    const s0 = pcm.readInt16LE(idx * 2);
    const s1 = pcm.readInt16LE(nextIdx * 2);
    const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    out.writeInt16LE(sample, i * 2);
  }
  return out;
}

export function chunkPcmForExotel(pcm8k: Buffer, chunkBytes = EXOTEL_CHUNK_BYTES): Buffer[] {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < pcm8k.length; offset += chunkBytes) {
    const end = Math.min(offset + chunkBytes, pcm8k.length);
    const slice = pcm8k.subarray(offset, end);
    // Pad final partial frame with silence so every frame is aligned to 16-bit samples
    if (slice.length < chunkBytes && slice.length % 2 !== 0) {
      chunks.push(Buffer.concat([slice, Buffer.alloc(1)]));
    } else {
      chunks.push(slice);
    }
  }
  return chunks;
}

export function wrapPcm16MonoAsWav(pcm: Buffer, sampleRate = EXOTEL_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export interface AudioSegment {
  offsetMs: number;
  pcm8k: Buffer;
}

/**
 * Mixes patient + agent PCM segments onto a single 8kHz mono timeline so pauses
 * and dead air are faithfully preserved when listening back in the panel.
 */
export function buildMixedCallWav(segments: AudioSegment[], totalDurationMs: number): Buffer {
  if (segments.length === 0) {
    return wrapPcm16MonoAsWav(Buffer.alloc(0), EXOTEL_SAMPLE_RATE);
  }
  const maxEndMs = segments.reduce((max, seg) => {
    const segDurMs = (seg.pcm8k.length / 2 / EXOTEL_SAMPLE_RATE) * 1000;
    return Math.max(max, seg.offsetMs + segDurMs);
  }, totalDurationMs);
  const cappedMs = Math.min(Math.max(maxEndMs, 500), 4 * 60 * 1000 + 10_000);
  const totalSamples = Math.ceil((cappedMs / 1000) * EXOTEL_SAMPLE_RATE);
  const mixed = new Int32Array(totalSamples);

  for (const seg of segments) {
    const startSample = Math.max(0, Math.floor((seg.offsetMs / 1000) * EXOTEL_SAMPLE_RATE));
    const segSamples = Math.floor(seg.pcm8k.length / 2);
    for (let i = 0; i < segSamples; i += 1) {
      const dst = startSample + i;
      if (dst >= totalSamples) break;
      mixed[dst] += seg.pcm8k.readInt16LE(i * 2);
    }
  }

  const outPcm = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i += 1) {
    const clamped = Math.max(-32768, Math.min(32767, mixed[i]));
    outPcm.writeInt16LE(clamped, i * 2);
  }
  return wrapPcm16MonoAsWav(outPcm, EXOTEL_SAMPLE_RATE);
}

/**
 * Deletes saved call audio files (*.wav) older than 7 days inside reports/
 * while strictly leaving all transcripts and reports untouched.
 */
export function pruneOldCallAudio(reportsRoot: string, nowMs = Date.now()): { deletedCount: number } {
  if (!fs.existsSync(reportsRoot)) return { deletedCount: 0 };
  let deletedCount = 0;
  const entries = fs.readdirSync(reportsRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const audioDir = path.join(reportsRoot, entry.name, 'audio');
    if (!fs.existsSync(audioDir)) continue;
    const files = fs.readdirSync(audioDir, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile() || !file.name.toLowerCase().endsWith('.wav')) continue;
      const fullPath = path.join(audioDir, file.name);
      try {
        const stat = fs.statSync(fullPath);
        if (nowMs - stat.mtimeMs > AUDIO_RETENTION_MS) {
          fs.unlinkSync(fullPath);
          deletedCount += 1;
        }
      } catch {
        // ignore transient unlink error
      }
    }
  }
  return { deletedCount };
}
