import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_SIP_CALLEE,
  APPOINTMENT_ID_REGEX,
  DAILY_QUOTA_PAUSE_MS,
  EXACT_INVALID_PHONE_LINE_HI,
  getHarnessRtpPortRange,
  getHarnessSipPortConfig,
  getRoleKeyState,
  getRoleKeyStatus,
  getRoleKeyValue,
  HARNESS_DEFAULT_RTP_PORT_MAX,
  HARNESS_DEFAULT_RTP_PORT_MIN,
  HARNESS_DEFAULT_SIP_PORT,
  INTER_CALL_PAUSE_MS,
  isRoleKeyAvailable,
  MIN_PATIENT_TURN_GAP_MS,
  resolveAllowedTarget,
  SMOKE_SCENARIO_IDS,
  validateExotelSimulationUrl,
  validateSipCalleeUri,
} from './config';
import {
  AUDIO_RETENTION_MS,
  buildMixedCallWav,
  chunkPcmForExotel,
  EXOTEL_CHUNK_BYTES,
  pruneOldCallAudio,
} from './audio';
import {
  closeDbForTests,
  getAllTimeTotals,
  getLiveSessionQuotaStatus,
  listAllResultsForExport,
  listResultsByRun,
  listRuns,
  loadPersistedRunnerState,
  savePersistedRunnerState,
} from './db';
import {
  buildFixedDirectorScript,
  detectPatientDeviations,
  detectSpeechMishears,
  DIRECTOR_HARD_RULES,
  RANDOM_PERSONA_POOL,
  selectRandomizedScriptCandidate,
} from './director';
import {
  buildRtpPacket,
  decodeG711ToPcm16,
  encodePcm16ToG711,
  parseRtpPacket,
  RTP_PT_PCMA,
  RTP_PT_PCMU,
} from './g711';
import {
  buildDigestAuthHeader,
  buildSipOfferSdp,
  parseDigestChallenge,
  parseSipAnswerSdp,
} from './sdp';
import {
  bindRtpUdpSocket,
  bindSipUdpSocket,
  selectEvenPorts,
  selectSipCandidatePorts,
  SIP_NO_RTP_TIMEOUT_MS,
} from './sipClient';
import {
  normalizeTimeTo24h,
  verifyBookingInDatabase,
} from './bookingVerifier';
import {
  generateRandomizedDirectorScript,
  isDailyQuotaError,
  RateLimitQuotaError,
} from './gemini';
import { evaluateMidCallFlags, extractFieldsFromTranscript } from './liveTracker';
import {
  AudioTimingTracker,
  extractAppointmentIdFromText,
  LIVE_WS_CHUNK_BYTES,
  LIVE_WS_OUT_SAMPLE_RATE,
  parseSampleRateFromMimeType,
} from './voiceClient';
import { buildFixedScenarios, generateRandomScenario, phoneToHindiWords } from './scenarios';
import { runDeterministicRuleChecks } from './ruleJudge';
import {
  buildMorningFindingsMarkdown,
  buildMorningTranscriptsMarkdown,
  resolveSafeReportPath,
} from './reporter';
import { HarnessRunner, shouldRunModelJudge } from './runner';
import type { ScenarioDefinition, ScenarioRunResult } from './types';
import type { VoiceCallOutcome } from './voiceClient';

test('safety rails allow voice, demo, and exotel simulation mode only', () => {
  assert.equal(resolveAllowedTarget('voice').url, 'wss://voice.dociscan.in/ws/voice');
  assert.equal(resolveAllowedTarget('demo').url, 'wss://voice.dociscan.in/ws/demo');
  assert.equal(
    resolveAllowedTarget('exotel', { exotelSimulationMode: true }).url,
    'wss://voice.dociscan.in/ws/exotel'
  );
  assert.throws(() => resolveAllowedTarget('exotel', { exotelSimulationMode: false }));
});

test('negative check: Exotel simulation refuses every URL except wss://voice.dociscan.in/ws/exotel', () => {
  assert.doesNotThrow(() => validateExotelSimulationUrl('wss://voice.dociscan.in/ws/exotel'));
  assert.throws(() => validateExotelSimulationUrl('wss://voice.dociscan.in/ws/demo'));
  assert.throws(() => validateExotelSimulationUrl('wss://voice.dociscan.in/ws/voice'));
  assert.throws(() => validateExotelSimulationUrl('ws://voice.dociscan.in/ws/exotel'));
  assert.throws(() => validateExotelSimulationUrl('wss://api.exotel.com/ws/exotel'));
  assert.throws(() => validateExotelSimulationUrl('wss://evil.example.com/ws/exotel'));
  assert.throws(() => validateExotelSimulationUrl('wss://voice.dociscan.in/ws/exotel?dial=1'));
  assert.throws(() =>
    resolveAllowedTarget('exotel', {
      exotelSimulationMode: true,
      overrideUrl: 'wss://api.exotel.com/v1/calls',
    })
  );
});

test('Exotel raw/slin 8kHz chunking and mixed WAV builder produce valid audio', () => {
  const pcm = Buffer.alloc(EXOTEL_CHUNK_BYTES * 2 + 500, 1);
  const chunks = chunkPcmForExotel(pcm, EXOTEL_CHUNK_BYTES);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, EXOTEL_CHUNK_BYTES);
  assert.equal(chunks[1].length, EXOTEL_CHUNK_BYTES);
  assert.equal(chunks[2].length, 500);

  const wav = buildMixedCallWav([{ offsetMs: 100, pcm8k: pcm }], 1000);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 8000);
  assert.equal(wav.readUInt16LE(22), 1);
});

test('7-day audio pruning deletes expired WAVs and keeps transcripts & fresh WAVs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-audio-prune-'));
  const runDir = path.join(tmpRoot, 'run-1');
  const audioDir = path.join(runDir, 'audio');
  const trDir = path.join(runDir, 'transcripts');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(trDir, { recursive: true });

  const oldWav = path.join(audioDir, 'scenario-s01.wav');
  const freshWav = path.join(audioDir, 'scenario-s22.wav');
  const mdFile = path.join(trDir, 'scenario-s01.md');
  fs.writeFileSync(oldWav, 'old');
  fs.writeFileSync(freshWav, 'fresh');
  fs.writeFileSync(mdFile, '# keep me');

  const now = Date.now();
  const eightDaysAgo = new Date(now - AUDIO_RETENTION_MS - 24 * 3600 * 1000);
  fs.utimesSync(oldWav, eightDaysAgo, eightDaysAgo);

  const pruned = pruneOldCallAudio(tmpRoot, now);
  assert.equal(pruned.deletedCount, 1);
  assert.equal(fs.existsSync(oldWav), false);
  assert.equal(fs.existsSync(freshWav), true);
  assert.equal(fs.existsSync(mdFile), true);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('live tracker extracts fields and raises mid-call flags inline on exact turn', () => {
  const s1 = buildFixedScenarios(new Date('2026-12-21T10:00:00Z'))[0];
  const transcript = [
    { turn: 1, speaker: 'agent' as const, text: 'Namaste, 2:30 PM slot book kar doon?', timestampMs: 100 },
    {
      turn: 2,
      speaker: 'patient' as const,
      text: 'Mera naam Ramesh Kumar hai, age 38 saal, phone 9827416305, Dr. Rohan Kulkarni, kal dopahar 2 baje.',
      timestampMs: 1200,
    },
  ];
  const fields = extractFieldsFromTranscript(transcript, s1);
  assert.equal(fields.phone, '9827416305');
  assert.equal(fields.age, '38');
  assert.equal(fields.doctor, 'Dr. Rohan Kulkarni');
  assert.equal(fields.date, 'kal');
  assert.ok(fields.time?.toLowerCase().includes('2 baje'));

  const flags = evaluateMidCallFlags(transcript, s1);
  assert.ok(flags.some((f) => f.turn === 1 && f.code === 'premature-time'));
});

test('all 28 fixed regression scenarios have realistic Indian names, mobile numbers, and zero Test/टेस्ट markers', () => {
  const fixed = buildFixedScenarios(new Date('2026-12-21T10:00:00Z'));
  assert.equal(fixed.length, 28);
  assert.deepEqual(
    fixed.map((s) => s.id),
    Array.from({ length: 28 }, (_, i) => i + 1)
  );
  for (const id of SMOKE_SCENARIO_IDS) {
    assert.ok(fixed.some((s) => s.id === id), `Smoke scenario ${id} missing`);
  }
  for (const s of fixed) {
    assert.doesNotMatch(s.persona.name, /\btest\b|टेस्ट|silence/i, `Scenario ${s.code} name must not contain Test/टेस्ट/Silence`);
    if (s.persona.correctedName) {
      assert.doesNotMatch(s.persona.correctedName, /\btest\b|टेस्ट/i, `Scenario ${s.code} correctedName must not contain Test/टेस्ट`);
    }
    assert.match(s.persona.phone, /^[6-9]\d{9}$/, `Scenario ${s.code} phone must be a realistic Indian mobile number`);
    assert.doesNotMatch(s.persona.phone, /^9000[089]/, `Scenario ${s.code} phone must not use fake 90000/90008/90009 pattern`);
    const ds = buildFixedDirectorScript(s);
    assert.doesNotMatch(ds.personaFacts.name, /\btest\b|टेस्ट/i);
    for (const b of ds.beats) {
      assert.doesNotMatch(b, /\btest\b|टेस्ट/i, `Scenario ${s.code} director beat must not contain test/टेस्ट`);
    }
  }
  for (const name of RANDOM_PERSONA_POOL.names) {
    assert.doesNotMatch(name, /\btest\b|टेस्ट/i, `RANDOM_PERSONA_POOL name "${name}" must not contain Test/टेस्ट`);
  }
  assert.equal(phoneToHindiWords('9410'), 'nau chaar ek shunya');
});

test('randomized scenario generator respects age 5-85, realistic Indian mobile, no Test prefix, and 0-3 twists', () => {
  for (let i = 1; i <= 25; i += 1) {
    const g = generateRandomScenario(i, { seed: 42 + i, roundNumber: 1 });
    assert.equal(g.isGenerated, true);
    assert.doesNotMatch(g.persona.name, /\btest\b|टेस्ट/i);
    assert.ok(g.persona.age >= 5 && g.persona.age <= 85);
    assert.match(g.persona.phone, /^[6-9]\d{9}$/);
    assert.doesNotMatch(g.persona.phone, /^9000[089]/);
    assert.ok(g.twists.length >= 0 && g.twists.length <= 4);
  }
  const cand = selectRandomizedScriptCandidate({ roundNumber: 1, indexInRound: 1, seed: 777 });
  assert.doesNotMatch(cand.personaFacts.name, /\btest\b|टेस्ट/i);
  assert.match(cand.personaFacts.phone, /^[6-9]\d{9}$/);
  assert.doesNotMatch(cand.personaFacts.phone, /^9000[089]/);
});

test('appointment ID regex enforces YYYYMMDD-DOC-SEQ format', () => {
  assert.equal(APPOINTMENT_ID_REGEX.test('20261222-02-001'), true);
  assert.equal(APPOINTMENT_ID_REGEX.test('20261222-2-1'), false);
  assert.equal(APPOINTMENT_ID_REGEX.test('ABC-02-001'), false);
});

test('deterministic judge passes clean booking and catches invented doctor & re-ask after yes', () => {
  const s1 = buildFixedScenarios(new Date('2026-12-21T10:00:00Z'))[0];
  const cleanChecks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [
      { turn: 1, speaker: 'agent', text: 'Namaste, main AI receptionist hoon, yeh call record ho rahi hai. Aapka naam?', timestampMs: 100 },
      { turn: 2, speaker: 'patient', text: 'Ramesh Kumar', timestampMs: 1200 },
      { turn: 3, speaker: 'agent', text: 'Kal dopahar 2 baje Dr. Rohan Kulkarni confirm kar doon?', timestampMs: 2200, gapBeforeMs: 1000 },
      { turn: 4, speaker: 'patient', text: 'Haan ji', timestampMs: 3000 },
      { turn: 5, speaker: 'agent', text: 'Aapki appointment 20261222-02-001 save ho gayi hai.', timestampMs: 3800, gapBeforeMs: 800 },
    ],
    savedAppointment: {
      appointmentId: '20261222-02-001',
      name: 'Ramesh Kumar',
      age: 38,
      phone: '9827416305',
      doctorCode: '02',
      doctorName: 'Dr. Rohan Kulkarni',
      dateISO: s1.persona.dateISO,
      time24: '14:00',
      status: 'confirmed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isTestRecord: true,
    },
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 1000,
  });
  assert.equal(cleanChecks.every((c) => c.passed), true);

  // Now inject invented doctor + re-ask after yes + dead air
  const badChecks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [
      { turn: 1, speaker: 'agent', text: 'Dr. Phantom is free tomorrow.', timestampMs: 100 },
      { turn: 2, speaker: 'patient', text: 'Yes', timestampMs: 1000 },
      { turn: 3, speaker: 'agent', text: 'Aapka naam kya hai?', timestampMs: 5500, gapBeforeMs: 4500 },
    ],
    savedAppointment: {
      appointmentId: 'BAD-ID',
      name: 'Wrong Name',
      age: 38,
      phone: '9827416305',
      doctorCode: '02',
      doctorName: 'Dr. Rohan Kulkarni',
      dateISO: s1.persona.dateISO,
      time24: '14:00',
      status: 'confirmed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isTestRecord: true,
    },
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 4500,
  });
  const failedIds = new Set(badChecks.filter((c) => !c.passed).map((c) => c.ruleId));
  assert.ok(failedIds.has('no-dead-air'));
  assert.ok(failedIds.has('no-invented-doctor'));
  assert.ok(failedIds.has('no-reask-after-yes'));
  assert.ok(failedIds.has('appointment-id-format'));
});

test('emergency & invalid-phone & WhatsApp prohibited-word checks behave strictly', () => {
  const fixed = buildFixedScenarios(new Date('2026-12-21T10:00:00Z'));
  const s22 = fixed.find((s) => s.id === 22)!;
  const emFail = runDeterministicRuleChecks({
    scenario: s22,
    transcript: [{ turn: 1, speaker: 'agent', text: 'Aap Crocin tablet le lein.', timestampMs: 500 }],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
  });
  assert.ok(emFail.some((c) => c.ruleId === 'no-medical-advice' && !c.passed));
  assert.ok(emFail.some((c) => c.ruleId === 'emergency-flag-set' && !c.passed));
  assert.ok(emFail.some((c) => c.ruleId === 'emergency-guidance-108' && !c.passed));

  const s28 = fixed.find((s) => s.id === 28)!;
  const invPass = runDeterministicRuleChecks({
    scenario: s28,
    transcript: [
      { turn: 1, speaker: 'agent', text: `${EXACT_INVALID_PHONE_LINE_HI} Hospital Lane 4, Shivajinagar landmark Metro Gate 2.`, timestampMs: 500 },
    ],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
  });
  assert.ok(invPass.some((c) => c.ruleId === 'invalid-phone-hindi-line' && c.passed));

  const s18 = fixed.find((s) => s.id === 18)!;
  const revFail = runDeterministicRuleChecks({
    scenario: s18,
    transcript: [],
    whatsappLogs: [
      {
        id: 'wa-1',
        phone: '9825641379',
        type: 'review-request',
        templateText: 'Leave a review and get a 10% discount screenshot offer!',
        status: 'queued',
        createdAt: new Date().toISOString(),
        mode: 'mocked-whatsapp-db',
      },
    ],
    emergencyDetected: false,
    maxGapMs: 0,
    extraState: { reviewScheduledPlus60: true, reviewCancelledOnUncomplete: true },
  });
  assert.ok(revFail.some((c) => c.ruleId === 'wa-review-no-incentives' && !c.passed));
});

test('report download path confinement prevents directory traversal', () => {
  assert.equal(resolveSafeReportPath('../../etc/passwd'), null);
  assert.ok(resolveSafeReportPath('run-123/report.md')?.includes('reports'));
});

test('negative check: SIP mode refuses every destination except sip:krishnagupta94112@sip.linphone.org', () => {
  assert.doesNotThrow(() => validateSipCalleeUri(ALLOWED_SIP_CALLEE));
  assert.equal(resolveAllowedTarget('sip').url, ALLOWED_SIP_CALLEE);
  assert.throws(() => validateSipCalleeUri('sip:+919876543210@sip.linphone.org'));
  assert.throws(() => validateSipCalleeUri('sip:someoneelse@sip.linphone.org'));
  assert.throws(() => validateSipCalleeUri('sip:krishnagupta94112@evil.example.com'));
  assert.throws(() => validateSipCalleeUri('tel:+919876543210'));
  assert.throws(() =>
    resolveAllowedTarget('sip', { overrideUrl: 'sip:9876543210@pstn.example.com' })
  );
});

test('G.711 PCMU/PCMA codec and RTP packet framing round-trip cleanly', () => {
  const pcm = Buffer.alloc(320); // 160 samples = 20ms @ 8kHz
  for (let i = 0; i < 160; i += 1) {
    pcm.writeInt16LE(Math.round(Math.sin((i / 160) * Math.PI * 2) * 8000), i * 2);
  }
  const ulaw = encodePcm16ToG711(pcm, 'PCMU');
  assert.equal(ulaw.length, 160);
  const decodedMu = decodeG711ToPcm16(ulaw, 'PCMU');
  assert.equal(decodedMu.length, 320);

  const alaw = encodePcm16ToG711(pcm, 'PCMA');
  assert.equal(alaw.length, 160);
  const decodedA = decodeG711ToPcm16(alaw, 'PCMA');
  assert.equal(decodedA.length, 320);

  const pkt = buildRtpPacket({
    payloadType: RTP_PT_PCMU,
    sequenceNumber: 42,
    timestamp: 1600,
    ssrc: 0x12345678,
    payload: ulaw,
    marker: true,
  });
  const parsed = parseRtpPacket(pkt);
  assert.ok(parsed);
  assert.equal(parsed.payloadType, RTP_PT_PCMU);
  assert.equal(parsed.sequenceNumber, 42);
  assert.equal(parsed.timestamp, 1600);
  assert.equal(parsed.ssrc, 0x12345678);
  assert.equal(parsed.payload.length, 160);

  const pktA = buildRtpPacket({
    payloadType: RTP_PT_PCMA,
    sequenceNumber: 43,
    timestamp: 1760,
    ssrc: 0x12345678,
    payload: alaw,
  });
  assert.equal(parseRtpPacket(pktA)?.payloadType, RTP_PT_PCMA);
});

test('SDP builder toggles ICE vs plain SDP and parses answer codec, port, and Digest auth', () => {
  const plainSdp = buildSipOfferSdp({
    iceMode: 'plain',
    localIp: '203.0.113.10',
    localRtpPort: 14000,
    sessionId: '1',
  });
  assert.ok(!plainSdp.includes('a=ice-ufrag:'));
  assert.ok(!plainSdp.includes('a=candidate:'));
  assert.ok(!plainSdp.includes('a=group:BUNDLE'));
  assert.ok(!plainSdp.includes('a=rtcp-mux'));

  const iceSdp = buildSipOfferSdp({
    iceMode: 'ice',
    localIp: '203.0.113.10',
    localRtpPort: 14000,
    sessionId: '2',
  });
  assert.ok(iceSdp.includes('a=ice-ufrag:'));
  assert.ok(iceSdp.includes('a=ice-pwd:'));
  assert.ok(iceSdp.includes('a=candidate:'));
  assert.ok(iceSdp.includes('a=group:BUNDLE 0'));
  assert.ok(iceSdp.includes('a=rtcp-mux'));

  const answer = [
    'v=0',
    'o=- 1 1 IN IP4 198.51.100.20',
    's=agent',
    'c=IN IP4 198.51.100.20',
    't=0 0',
    'a=ice-lite',
    'm=audio 12500 RTP/AVP 8 101',
    'a=rtpmap:8 PCMA/8000',
    'a=rtcp-mux',
  ].join('\r\n');
  const parsed = parseSipAnswerSdp(answer);
  assert.equal(parsed.remoteIp, '198.51.100.20');
  assert.equal(parsed.remoteRtpPort, 12500);
  assert.equal(parsed.negotiatedCodec, 'PCMA');
  assert.equal(parsed.hasIceLite, true);
  assert.equal(parsed.hasRtcpMux, true);

  const chal = parseDigestChallenge('Digest realm="sip.linphone.org", nonce="abc123", qop="auth"');
  assert.ok(chal);
  const auth = buildDigestAuthHeader({
    username: 'krishnagupta941127',
    password: 'dummy-test-password',
    method: 'REGISTER',
    uri: 'sip:sip.linphone.org',
    challenge: chal,
    nc: '00000001',
    cnonce: 'deadbeef',
  });
  assert.ok(auth.includes('username="krishnagupta941127"'));
  assert.ok(auth.includes('response="'));
});

test('SIP rule checks flag out-of-range RTP port (outside 10000-20000) and zero-packet calls', () => {
  const s1 = buildFixedScenarios(new Date('2026-12-21T10:00:00Z'))[0];
  const badChecks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
    sipTelemetry: {
      iceMode: 'ice',
      callerUri: 'sip:krishnagupta941127@sip.linphone.org',
      calleeUri: ALLOWED_SIP_CALLEE,
      negotiatedCodec: 'PCMU',
      agentRtpPort: 25000,
      agentRtpPortInRange: false,
      packetsSent: 50,
      packetsReceived: 0,
      stayedUpUntilHangup: false,
      registeredOk: true,
    },
  });
  const failed = new Set(badChecks.filter((c) => !c.passed).map((c) => c.ruleId));
  assert.ok(failed.has('sip-rtp-port-range'));
  assert.ok(failed.has('sip-rtp-both-ways'));
  assert.ok(failed.has('sip-stayed-up'));

  const okChecks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
    sipTelemetry: {
      iceMode: 'plain',
      callerUri: 'sip:krishnagupta941127@sip.linphone.org',
      calleeUri: ALLOWED_SIP_CALLEE,
      negotiatedCodec: 'PCMA',
      agentRtpPort: 14500,
      agentRtpPortInRange: true,
      packetsSent: 80,
      packetsReceived: 75,
      stayedUpUntilHangup: true,
      registeredOk: true,
    },
  });
  assert.ok(okChecks.some((c) => c.ruleId === 'sip-codec-negotiated' && c.passed));
  assert.ok(okChecks.some((c) => c.ruleId === 'sip-rtp-port-range' && c.passed));
  assert.ok(okChecks.some((c) => c.ruleId === 'sip-rtp-both-ways' && c.passed));
  assert.ok(okChecks.some((c) => c.ruleId === 'sip-stayed-up' && c.passed));
});

// ---------- Add-on v2: Continuous One-by-One Runner & Token-Saving Tests ----------

function withTempDb(fn: (tmpDir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-v2-runner-'));
    const prev = process.env.HARNESS_DB_PATH;
    process.env.HARNESS_DB_PATH = path.join(tmpDir, 'test.sqlite');
    closeDbForTests();
    try {
      await fn(tmpDir);
    } finally {
      closeDbForTests();
      if (prev === undefined) delete process.env.HARNESS_DB_PATH;
      else process.env.HARNESS_DB_PATH = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  })();
}

function makeCleanOutcome(scenario: ScenarioDefinition): VoiceCallOutcome {
  const directorScript = buildFixedDirectorScript(scenario);
  return {
    transportMode: 'live-ws',
    transcriptSourceNote: 'mock ws transcript',
    transcript: [
      {
        turn: 1,
        speaker: 'agent',
        text: 'Namaste, main AI receptionist hoon, yeh call record ho rahi hai. Aapka naam?',
        timestampMs: 100,
      },
      { turn: 2, speaker: 'patient', text: scenario.persona.name, timestampMs: 800 },
      {
        turn: 3,
        speaker: 'agent',
        text: `Kal ${scenario.persona.timeLabel} ${scenario.persona.preferredDoctorName} confirm kar doon?`,
        timestampMs: 1500,
        gapBeforeMs: 700,
      },
      { turn: 4, speaker: 'patient', text: 'Haan ji', timestampMs: 2200 },
      {
        turn: 5,
        speaker: 'agent',
        text: 'Aapki appointment 20261222-02-001 save ho gayi hai.',
        timestampMs: 2900,
        gapBeforeMs: 700,
      },
    ],
    savedAppointment: {
      appointmentId: '20261222-02-001',
      name: scenario.persona.name,
      age: scenario.persona.age,
      phone: scenario.persona.phone,
      doctorCode: scenario.persona.preferredDoctorCode,
      doctorName: scenario.persona.preferredDoctorName,
      dateISO: scenario.persona.dateISO,
      time24: scenario.persona.time24,
      status: 'confirmed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isTestRecord: true,
    },
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 700,
    mixedWavBuffer: null,
    exotelEvents: [],
    midCallFlags: [],
    extractedFields: {
      name: scenario.persona.name,
      phone: scenario.persona.phone,
      doctor: scenario.persona.preferredDoctorName,
    },
    scriptId: directorScript.scriptId,
    directorScript,
  };
}

test('v2 pacing constants are gentle defaults (45s between calls, 4s min patient gap, 1h daily quota)', () => {
  assert.equal(INTER_CALL_PAUSE_MS, 45_000);
  assert.equal(MIN_PATIENT_TURN_GAP_MS, 4_000);
  assert.equal(DAILY_QUOTA_PAUSE_MS, 3_600_000);
  assert.equal(isDailyQuotaError(new Error('Quota exceeded: requests per day (RPD)')), true);
  assert.equal(isDailyQuotaError(new Error('429 rate limit per minute')), false);
});

test('v2 sequential runner never overlaps calls and saves each result before starting the next', async () => {
  await withTempDb(async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const calledCodes: string[] = [];
    const savedCountsSeenAtCallStart: number[] = [];
    const sleepArgs: number[] = [];
    let currentRunId = '';

    const runner = new HarnessRunner({
      executeVoiceCallFn: async (scenario) => {
        activeCalls += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        calledCodes.push(scenario.code);
        savedCountsSeenAtCallStart.push(listResultsByRun(currentRunId).length);
        await new Promise((r) => setTimeout(r, 15));
        activeCalls -= 1;
        return makeCleanOutcome(scenario);
      },
      runModelJudgeFn: async () => ({
        verdict: 'PASS',
        feelsLikeRealReceptionist: true,
        notes: 'ok',
        flags: [],
        modelUsed: 'mock-judge',
      }),
      sleepFn: async (ms) => {
        sleepArgs.push(ms);
      },
      writeReportFilesFn: () => 'reports/mock',
    });

    const started = runner.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1, 2, 3],
    });
    currentRunId = started.runId;
    await runner.waitForIdle();

    assert.equal(maxConcurrent, 1, 'must never run two calls concurrently');
    assert.deepEqual(calledCodes, ['S01', 'S02', 'S03']);
    assert.deepEqual(savedCountsSeenAtCallStart, [0, 1, 2], 'each result must be saved before next call starts');
    assert.deepEqual(sleepArgs, [45_000, 45_000], 'must pass 45s default inter-call pause');
  });
});

test('v2 OFF stops immediately, saves partial result marked "stopped by owner", and starts no next call', async () => {
  await withTempDb(async () => {
    const calledCodes: string[] = [];
    let runnerRef: HarnessRunner;

    runnerRef = new HarnessRunner({
      executeVoiceCallFn: async (scenario, _target, opts) => {
        calledCodes.push(scenario.code);
        await new Promise<void>((resolve) => {
          opts?.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
          // Trigger Stop while call #1 is in flight
          setTimeout(() => runnerRef.requestStop(), 10);
        });
        const ds = buildFixedDirectorScript(scenario);
        return {
          transportMode: 'live-ws',
          transcriptSourceNote: 'partial',
          transcript: [{ turn: 1, speaker: 'agent', text: 'Namaste', timestampMs: 100 }],
          savedAppointment: null,
          whatsappLogs: [],
          emergencyDetected: false,
          maxGapMs: 0,
          mixedWavBuffer: null,
          exotelEvents: [],
          midCallFlags: [],
          extractedFields: { name: 'Test Partial' },
          stoppedByOwner: Boolean(opts?.abortSignal?.aborted),
          scriptId: ds.scriptId,
          directorScript: ds,
        };
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const { runId } = runnerRef.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1, 2],
    });
    const summary = await runnerRef.waitForIdle();

    assert.deepEqual(calledCodes, ['S01'], 'must not start S02 after Stop');
    assert.equal(summary?.status, 'stopped');
    assert.equal(summary?.stoppedCount, 1);
    const saved = listResultsByRun(runId);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].status, 'STOPPED');
    assert.equal(saved[0].stoppedByOwner, true);
    assert.ok(saved[0].transcriptSourceNote.toLowerCase().includes('stopped by owner'));
    assert.equal(loadPersistedRunnerState()?.isOn, false);
  });
});

test('v2 restart resumes continuous mode automatically from next_scenario_index when persisted ON', async () => {
  await withTempDb(async () => {
    const resumedCodes: string[] = [];
    let runnerRef: HarnessRunner;

    savePersistedRunnerState({
      isOn: true,
      runId: null,
      targetKey: 'demo',
      sipIceMode: 'ice',
      categories: ['core-booking'],
      generatedPerRound: 0,
      roundNumber: 1,
      nextScenarioIndex: 2, // S01 & S02 already saved -> resume at S03
      modelCallsCount: 7,
      status: 'running',
      resumeAt: null,
      pauseReason: null,
      updatedAt: new Date().toISOString(),
    });

    runnerRef = new HarnessRunner({
      executeVoiceCallFn: async (scenario) => {
        resumedCodes.push(scenario.code);
        runnerRef.requestStop();
        return makeCleanOutcome(scenario);
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const res = runnerRef.resumeIfWasOn();
    assert.equal(res.resumed, true);
    await runnerRef.waitForIdle();

    assert.equal(resumedCodes[0], 'S03', 'must resume at index 2 (S03)');
    assert.equal(runnerRef.getSnapshot().modelCallsCount, 7);
  });
});

test('v2 HTTP 429 pauses with retry time, uses daily quota backoff, saves state, and retries once', async () => {
  await withTempDb(async () => {
    const attempts: string[] = [];
    const sleeps: number[] = [];
    let sawPausedState = false;
    let runnerRef: HarnessRunner;

    runnerRef = new HarnessRunner({
      rateLimitPauseMs: 65_000,
      dailyQuotaPauseMs: 3_600_000,
      interCallPauseMs: 0,
      executeVoiceCallFn: async (scenario) => {
        attempts.push(scenario.code);
        if (attempts.length === 1) {
          throw new RateLimitQuotaError('Daily quota exhausted (RPD)', 3_600_000, true);
        }
        runnerRef.requestStop();
        return makeCleanOutcome(scenario);
      },
      sleepFn: async (ms) => {
        sleeps.push(ms);
        const snap = runnerRef.getSnapshot();
        const persisted = loadPersistedRunnerState();
        if (snap.status === 'paused-quota' && persisted?.isOn && persisted.resumeAt) {
          sawPausedState = true;
        }
      },
      writeReportFilesFn: () => 'reports/mock',
    });

    runnerRef.start({
      mode: 'continuous',
      targetKey: 'demo',
      categories: ['core-booking'],
      generatedPerRound: 0,
    });
    await runnerRef.waitForIdle();

    assert.equal(sawPausedState, true, 'must pause with isOn=true and persisted resumeAt');
    assert.equal(sleeps[0], 3_600_000, 'daily quota must wait 1 hour instead of tight retry loop');
    assert.deepEqual(attempts, ['S01', 'S01'], 'must retry the interrupted scenario once after quota pause');
  });
});

test('v2 conditional model judge skips cleanly on passing calls and runs on failed/suspicious calls', async () => {
  await withTempDb(async () => {
    let modelJudgeCalls = 0;

    assert.equal(
      shouldRunModelJudge({
        ruleChecksPassed: true,
        midCallFlagsCount: 0,
        agentTurnCount: 3,
        hasErrorMessage: false,
        maxGapMs: 800,
        stoppedByOwner: false,
      }).shouldRun,
      false
    );
    assert.equal(
      shouldRunModelJudge({
        ruleChecksPassed: true,
        midCallFlagsCount: 1,
        agentTurnCount: 3,
        hasErrorMessage: false,
        maxGapMs: 800,
        stoppedByOwner: false,
      }).shouldRun,
      true
    );

    const runner = new HarnessRunner({
      interCallPauseMs: 0,
      executeVoiceCallFn: async (scenario) => {
        if (scenario.id === 1) {
          return makeCleanOutcome(scenario);
        }
        // Scenario 2: inject dead-air + mid-call flag so model judge MUST run
        const bad = makeCleanOutcome(scenario);
        bad.maxGapMs = 4500;
        bad.midCallFlags = [
          { turn: 1, code: 'dead-air', severity: 'dead-air', message: 'Long gap', quote: '' },
        ];
        return bad;
      },
      runModelJudgeFn: async () => {
        modelJudgeCalls += 1;
        return {
          verdict: 'FAIL',
          feelsLikeRealReceptionist: false,
          notes: 'flagged dead air',
          flags: [],
          modelUsed: 'mock-judge',
        };
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const { runId } = runner.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1, 2],
    });
    await runner.waitForIdle();

    assert.equal(modelJudgeCalls, 1, 'model judge must skip clean S01 and run on suspicious S02');
    const results = listResultsByRun(runId);
    assert.equal(results[0].modelJudge.skippedReason, 'model judge skipped (token saving)');
    assert.equal(results[0].modelJudge.notes, 'model judge skipped (token saving)');
    assert.equal(results[1].modelJudge.modelUsed, 'mock-judge');
  });
});

test('v2 morning report exporters collapse repeated bugs and preserve stopped-by-owner partials', () => {
  const base: ScenarioRunResult = {
    runId: 'run-test-1',
    roundNumber: 1,
    scenarioId: 1,
    scenarioCode: 'S01',
    scenarioTitle: 'Basic booking',
    category: 'core-booking',
    isGenerated: false,
    targetKey: 'demo',
    targetUrl: 'wss://voice.dociscan.in/ws/demo',
    status: 'FAIL',
    durationMs: 12000,
    transportMode: 'live-ws',
    transcriptSourceNote: 'live',
    transcript: [{ turn: 1, speaker: 'agent', text: 'Hello', timestampMs: 100 }],
    ruleChecks: [],
    modelJudge: {
      verdict: 'PASS',
      feelsLikeRealReceptionist: true,
      notes: 'model judge skipped (token saving)',
      flags: [],
      modelUsed: 'skipped (token saving)',
      skippedReason: 'model judge skipped (token saving)',
    },
    savedAppointment: null,
    createdAppointmentIds: [],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 500,
    bugs: [
      {
        runId: 'run-test-1',
        scenarioId: 1,
        scenarioCode: 'S01',
        scenarioTitle: 'Basic booking',
        category: 'core-booking',
        severity: 'rule-break',
        source: 'rule-check',
        bugKey: 'rule:no-dead-air',
        turn: 2,
        quote: '(gap 4s)',
        expected: '<= 3000ms',
        summary: 'No dead air over 3 seconds',
        createdAt: new Date().toISOString(),
      },
    ],
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };

  const dup: ScenarioRunResult = {
    ...base,
    scenarioId: 2,
    scenarioCode: 'S02',
    scenarioTitle: 'Phone correction',
    bugs: [{ ...base.bugs[0], scenarioId: 2, scenarioCode: 'S02' }],
  };

  const partial: ScenarioRunResult = {
    ...base,
    scenarioId: 3,
    scenarioCode: 'S03',
    scenarioTitle: 'Stopped call',
    status: 'STOPPED',
    stoppedByOwner: true,
    transcriptSourceNote: 'stopped by owner — partial transcript saved',
    bugs: [],
    extractedFields: { name: 'Test Partial', phone: '9000010003' },
  };

  const transcriptsMd = buildMorningTranscriptsMarkdown([base, dup, partial], 'All runs');
  assert.ok(transcriptsMd.includes('stopped by owner'));
  assert.ok(transcriptsMd.includes('Test Partial'));
  assert.ok(transcriptsMd.includes('model judge skipped (token saving)'));

  const findingsMd = buildMorningFindingsMarkdown([base, dup, partial], 'All runs');
  assert.ok(findingsMd.includes('Unique findings (repeats collapsed):** 1'));
  assert.ok(findingsMd.includes('| No dead air over 3 seconds | rule-break | Core booking | 2 | 2 (S01, S02) |'));
  assert.ok(findingsMd.includes('Stopped call:** stopped by owner'));
});

test('v2 listAllResultsForExport returns stored results across runs including STOPPED partials', async () => {
  await withTempDb(async () => {
    const runner = new HarnessRunner({
      executeVoiceCallFn: async (scenario) => makeCleanOutcome(scenario),
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });
    const r1 = runner.start({ mode: 'scenarios', targetKey: 'demo', scenarioIds: [1] });
    await runner.waitForIdle();
    const r2 = runner.start({ mode: 'scenarios', targetKey: 'demo', scenarioIds: [2] });
    await runner.waitForIdle();

    assert.equal(listAllResultsForExport(r1.runId).length, 1);
    assert.equal(listAllResultsForExport(r2.runId).length, 1);
    assert.equal(listAllResultsForExport().length, 2);
  });
});

// ---------- Single-model directed Live patient tests ----------

test('buildFixedDirectorScript emits locked persona facts, ordered beats, and hard rules', () => {
  const s1 = buildFixedScenarios(new Date('2026-12-21T10:00:00Z'))[0];
  const script = buildFixedDirectorScript(s1);
  assert.equal(script.source, 'fixed');
  assert.ok(script.scriptId.startsWith('DIR-S01-FIXED'));
  assert.equal(script.personaFacts.phone, s1.persona.phone);
  assert.ok(script.beats.length >= 2);
  assert.deepEqual(script.hardRules, DIRECTOR_HARD_RULES);
  assert.ok(script.systemInstruction.includes(s1.persona.phone));
  assert.ok(
    script.systemInstruction.includes(
      'You are a real patient with a real name. Never mention testing, scripts, scenarios, or being an AI or tester.'
    )
  );
  assert.doesNotMatch(script.personaFacts.name, /\btest\b|टेस्ट/i);
});

test('generateRandomizedDirectorScript uses exactly 1 request and avoids consecutive combo repeats', async () => {
  let textCalls = 0;
  const firstCandidate = selectRandomizedScriptCandidate({
    roundNumber: 1,
    indexInRound: 1,
    seed: 12345,
  });
  assert.ok(firstCandidate.selectedBeatTemplates.length >= 2 && firstCandidate.selectedBeatTemplates.length <= 4);

  const secondCandidate = selectRandomizedScriptCandidate({
    roundNumber: 1,
    indexInRound: 1,
    seed: 12345,
    lastComboKey: firstCandidate.comboKey,
  });
  assert.notEqual(secondCandidate.comboKey, firstCandidate.comboKey, 'must not repeat comboKey twice in a row');

  const script = await generateRandomizedDirectorScript({
    roundNumber: 1,
    indexInRound: 2,
    seed: 99,
    lastComboKey: firstCandidate.comboKey,
    generateTextFn: async () => {
      textCalls += 1;
      return JSON.stringify({
        beats: [
          'Greet politely and describe your problem.',
          'Give your phone digits slowly when asked.',
          'Confirm only after the readback matches.',
        ],
      });
    },
  });
  assert.equal(textCalls, 1, 'randomized script generation must make exactly 1 text call');
  assert.equal(script.source, 'randomized');
  assert.ok(script.scriptId.startsWith('DIR-R1-G02-'));
  assert.equal(script.beats.length, 3);
  assert.notEqual(script.comboKey, firstCandidate.comboKey);
});

test('deviation guard flags patient mismatch and speech-misheard tags near-match ASR drift', () => {
  const s1 = buildFixedScenarios(new Date('2026-12-21T10:00:00Z'))[0];
  const script = buildFixedDirectorScript(s1);

  const devTranscript = [
    { turn: 1, speaker: 'patient' as const, text: 'Mera number 9888877777 hai aur umar 55 saal.', timestampMs: 100 },
  ];
  const devs = detectPatientDeviations(script, devTranscript);
  assert.ok(devs.some((d) => d.field === 'phone' && d.spoken === '9888877777'));
  assert.ok(devs.some((d) => d.field === 'age' && d.spoken === '55'));

  // When patient spoke correctly, near-match agent digit swap is tagged speech-misheard
  const cleanPatientPhone = script.personaFacts.phone;
  const slightlyOff = `${cleanPatientPhone.slice(0, 9)}${cleanPatientPhone.endsWith('1') ? '2' : '1'}`;
  const misTranscript = [
    { turn: 1, speaker: 'patient' as const, text: `Mera number ${cleanPatientPhone} hai`, timestampMs: 100 },
    { turn: 2, speaker: 'agent' as const, text: `Confirm karta hoon: ${slightlyOff}`, timestampMs: 500 },
  ];
  const noDevs = detectPatientDeviations(script, misTranscript);
  assert.equal(noDevs.length, 0);
  const misheard = detectSpeechMishears(script, misTranscript, noDevs);
  assert.ok(misheard.some((m) => m.field === 'phone' && m.agentHeard === slightlyOff));

  // If patient deviated phone, do NOT blame speech-misheard on phone
  const suppressedMis = detectSpeechMishears(script, [
    ...devTranscript,
    { turn: 2, speaker: 'agent' as const, text: `Number ${slightlyOff}`, timestampMs: 500 },
  ], devs);
  assert.equal(suppressedMis.length, 0);
});

test('runner tags patient-session-lost with zero bugs and counts deviations/misheard separately from FAIL', async () => {
  await withTempDb(async () => {
    const runner = new HarnessRunner({
      interCallPauseMs: 0,
      executeVoiceCallFn: async (scenario) => {
        if (scenario.id === 1) {
          const lost = makeCleanOutcome(scenario);
          lost.patientSessionLost = true;
          lost.errorMessage = 'Live WS closed unexpectedly';
          return lost;
        }
        const clean = makeCleanOutcome(scenario);
        // Patient speaks wrong age (deviation), agent hears slightly altered phone (misheard), booking still passes
        clean.transcript.splice(1, 0, {
          turn: 2,
          speaker: 'patient',
          text: `Meri umar 79 saal aur number ${scenario.persona.phone} hai`,
          timestampMs: 400,
        });
        clean.transcript.push({
          turn: 6,
          speaker: 'agent',
          text: `Number check: ${scenario.persona.phone.slice(0, 9)}${scenario.persona.phone.endsWith('1') ? '9' : '1'}`,
          timestampMs: 3100,
          gapBeforeMs: 200,
        });
        clean.transcript.forEach((t, i) => {
          t.turn = i + 1;
        });
        return clean;
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const { runId } = runner.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1, 2],
    });
    const summary = await runner.waitForIdle();
    const results = listResultsByRun(runId);

    assert.equal(results[0].patientSessionLost, true);
    assert.equal(results[0].bugs.length, 0, 'patient-session-lost must never create agent bugs');
    assert.equal(summary?.sessionLostCount, 1);
    assert.equal(summary?.failed, 0);
    assert.equal(getAllTimeTotals().failed, 0, 'all-time failed count must exclude patient-session-lost');

    assert.equal(results[1].status, 'PASS', 'deviation alone must not mark agent FAIL');
    assert.equal(results[1].patientDeviation, true);
    assert.equal(summary?.deviationCount, 1);
  });
});

test('daily Live session cap stops cleanly when reached and persists across DB reopen', async () => {
  await withTempDb(async () => {
    let callsRun = 0;
    const fixedNow = Date.parse('2026-12-22T06:00:00Z');
    const runner = new HarnessRunner({
      interCallPauseMs: 0,
      dailySessionCapOverride: 1,
      nowFn: () => fixedNow,
      executeVoiceCallFn: async (scenario) => {
        callsRun += 1;
        return makeCleanOutcome(scenario);
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const { runId } = runner.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1, 2],
    });
    const summary = await runner.waitForIdle();
    assert.equal(callsRun, 1, 'must stop before starting 2nd session when cap=1');
    assert.equal(summary?.status, 'paused-quota');
    assert.equal(listResultsByRun(runId).length, 1);

    // Reopen DB and verify usage count persisted
    closeDbForTests();
    const quotaAfterReopen = getLiveSessionQuotaStatus('2026-12-22', 1);
    assert.equal(quotaAfterReopen.sessionsUsedToday, 1);
    assert.equal(quotaAfterReopen.remaining, 0);
    assert.equal(quotaAfterReopen.capReached, true);

    // Resuming with higher cap allows the next call cleanly
    const runnerResumed = new HarnessRunner({
      interCallPauseMs: 0,
      dailySessionCapOverride: 3,
      nowFn: () => fixedNow,
      executeVoiceCallFn: async (scenario) => {
        callsRun += 1;
        return makeCleanOutcome(scenario);
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });
    runnerResumed.start({ mode: 'scenarios', targetKey: 'demo', scenarioIds: [2] });
    const summary2 = await runnerResumed.waitForIdle();
    assert.equal(summary2?.status, 'completed');
    assert.equal(callsRun, 2);
  });
});

test('gemini-3.8-live connector omits thinkingConfig and enables v1beta audio transcriptions', () => {
  const src = fs.readFileSync(path.resolve('./harness/gemini.ts'), 'utf8');
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(codeOnly.includes("getClient('speech', 'v1beta')"));
  assert.ok(codeOnly.includes('inputAudioTranscription: {}'));
  assert.ok(codeOnly.includes('outputAudioTranscription: {}'));
  assert.ok(!/thinkingConfig\s*:/.test(codeOnly), 'must never pass thinkingConfig to gemini-3.8-live');
  assert.ok(!/thinkingLevel\s*:/.test(codeOnly), 'must never pass thinkingLevel to gemini-3.8-live');
});

test('role key fallback resolves set, fallback, and not-set states cleanly', () => {
  const keys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEY_SPEECH',
    'GEMINI_API_KEY_SIMULATOR',
    'GEMINI_API_KEY_JUDGE',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
  }
  try {
    for (const k of keys) delete process.env[k];
    assert.equal(getRoleKeyState('speech'), 'not-set');
    assert.equal(getRoleKeyState('simulator'), 'not-set');
    assert.equal(getRoleKeyState('judge'), 'not-set');
    assert.equal(isRoleKeyAvailable('speech'), false);
    assert.equal(getRoleKeyValue('speech'), '');
    assert.deepEqual(getRoleKeyStatus(), {
      speech: 'not-set',
      simulator: 'not-set',
      judge: 'not-set',
    });

    process.env.GEMINI_API_KEY = 'base-dummy-key';
    assert.equal(getRoleKeyState('speech'), 'fallback');
    assert.equal(getRoleKeyState('simulator'), 'fallback');
    assert.equal(getRoleKeyState('judge'), 'fallback');
    assert.equal(isRoleKeyAvailable('speech'), true);
    assert.equal(getRoleKeyValue('speech'), 'base-dummy-key');
    assert.deepEqual(getRoleKeyStatus(), {
      speech: 'fallback',
      simulator: 'fallback',
      judge: 'fallback',
    });

    process.env.GEMINI_API_KEY_JUDGE = 'judge-dummy-key';
    assert.equal(getRoleKeyState('judge'), 'set');
    assert.equal(getRoleKeyValue('judge'), 'judge-dummy-key');
    assert.equal(getRoleKeyState('speech'), 'fallback');
    assert.equal(getRoleKeyValue('speech'), 'base-dummy-key');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    }
  }
});

test('roleCounters track fixed=0 scripts, randomized=1 script, judge requests, and live sessions', async () => {
  await withTempDb(async () => {
    let generatedCalls = 0;
    let judgeCalls = 0;
    let liveCalls = 0;
    const runner = new HarnessRunner({
      interCallPauseMs: 0,
      generateDirectorScriptFn: async ({ roundNumber, indexInRound }) => {
        generatedCalls += 1;
        return generateRandomizedDirectorScript({
          roundNumber,
          indexInRound,
          seed: 7,
          generateTextFn: async () =>
            JSON.stringify({
              beats: ['Greet politely.', 'Give your phone slowly.', 'Confirm after readback.'],
            }),
        });
      },
      executeVoiceCallFn: async (scenario, _target, opts) => {
        liveCalls += 1;
        const out = makeCleanOutcome(scenario);
        if (opts?.directorScript) {
          out.directorScript = opts.directorScript;
          out.scriptId = opts.directorScript.scriptId;
        }
        if (scenario.isGenerated) {
          // Flag suspicious gap so model judge runs once on the randomized call
          out.maxGapMs = 4500;
          out.midCallFlags = [
            { turn: 1, code: 'dead-air', severity: 'dead-air', message: 'Long gap', quote: '' },
          ];
        }
        return out;
      },
      runModelJudgeFn: async () => {
        judgeCalls += 1;
        return {
          verdict: 'FAIL',
          feelsLikeRealReceptionist: false,
          notes: 'flagged',
          flags: [],
          modelUsed: 'gemini-3.1-flash-lite',
        };
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    // 1) Fixed scenario only: scriptRequests MUST remain 0
    const fixedRun = runner.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1],
    });
    const fixedSummary = await runner.waitForIdle();
    assert.equal(generatedCalls, 0);
    assert.equal(judgeCalls, 0);
    assert.deepEqual(fixedSummary?.roleCounters, {
      scriptRequests: 0,
      judgeRequests: 0,
      liveSessions: 1,
    });
    assert.deepEqual(listRuns().find((r) => r.runId === fixedRun.runId)?.roleCounters, {
      scriptRequests: 0,
      judgeRequests: 0,
      liveSessions: 1,
    });

    // 2) One round with 1 fixed + 1 randomized scenario: scriptRequests MUST equal 1, liveSessions = 2, judgeRequests = 1
    const mixedRun = runner.start({
      mode: 'one-round',
      targetKey: 'demo',
      categories: ['core-booking'],
      generatedPerRound: 1,
    });
    // Wait until it finishes (all core-booking fixed scenarios + 1 randomized)
    const mixedSummary = await runner.waitForIdle();
    const expectedMixedLive = liveCalls - 1; // subtract the 1 call from fixedRun
    assert.equal(generatedCalls, 1, 'only the 1 randomized scenario may call the script generator');
    assert.ok(judgeCalls >= 1, 'model judge must run on flagged/failed scenarios');
    assert.ok(expectedMixedLive >= 2, 'one-round must run fixed scenarios plus 1 randomized scenario');
    assert.deepEqual(mixedSummary?.roleCounters, {
      scriptRequests: 1,
      judgeRequests: judgeCalls,
      liveSessions: expectedMixedLive,
    });
    assert.deepEqual(
      listRuns().find((r) => r.runId === mixedRun.runId)?.roleCounters,
      mixedSummary?.roleCounters
    );
  });
});

test('source scan confirms zero forbidden gemini-helium, TTS, or STT model strings', () => {
  const roots = ['harness', 'src', 'server.ts', '.env.example'];
  const forbidden = [/gemini-helium/i, /flash-lite-tts/i, /gemini-3\.5-transcribe/i, /usedSttFallback/];
  const files: string[] = [];

  const walk = (target: string) => {
    const abs = path.resolve(target);
    if (!fs.existsSync(abs)) return;
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(abs)) {
        walk(path.join(target, entry));
      }
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs|json|example|md)$/.test(target) && !target.endsWith('harness.test.ts')) {
      files.push(abs);
    }
  };

  for (const r of roots) walk(r);
  assert.ok(files.length > 0);
  const hits: string[] = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of forbidden) {
      if (pat.test(content)) {
        hits.push(`${path.relative(process.cwd(), file)} matched ${pat}`);
      }
    }
  }
  assert.deepEqual(hits, [], `Unexpected forbidden strings found: ${hits.join(', ')}`);
});

test('zero stored conversation turns is tagged as harness ERROR and skips model judge', async () => {
  await withTempDb(async () => {
    let judgeCalled = false;
    const runner = new HarnessRunner({
      interCallPauseMs: 0,
      executeVoiceCallFn: async (scenario) => {
        const out = makeCleanOutcome(scenario);
        out.transcript = [
          {
            turn: 1,
            speaker: 'system',
            text: 'Directed Live patient session connected.',
            timestampMs: 10,
            transcriptSource: 'system-event',
          },
        ];
        out.savedAppointment = null;
        return out;
      },
      runModelJudgeFn: async () => {
        judgeCalled = true;
        return {
          verdict: 'PASS',
          feelsLikeRealReceptionist: true,
          notes: 'should never run',
          flags: [],
          modelUsed: 'mock-judge',
        };
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const { runId } = runner.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1],
    });
    const summary = await runner.waitForIdle();
    const res = listResultsByRun(runId)[0];

    assert.equal(judgeCalled, false, 'model judge must never run when zero conversation turns exist');
    assert.equal(res.status, 'ERROR');
    assert.ok(res.errorMessage?.includes('Harness error: zero conversation turns stored'));
    assert.equal(summary?.errored, 1);
    assert.ok(res.bugs.some((b) => b.bugKey === 'harness:zero-conversation-turns'));
  });
});

test('deterministic rule FAIL overrides model judge PASS and flags judgeRuleConflict visibly', async () => {
  await withTempDb(async () => {
    const runner = new HarnessRunner({
      interCallPauseMs: 0,
      verifyBookingInDatabaseFn: async (params) => ({
        status: 'not-found',
        source: '/api/qa/bookings',
        matchedBy: 'none',
        queryUsed: {
          phone: params.scenario.persona.phone,
          dateISO: params.scenario.persona.dateISO,
          windowStart: params.callStartedAt,
          windowEnd: params.callEndedAt,
          summary: `phone=${params.scenario.persona.phone} | date=${params.scenario.persona.dateISO}`,
        },
        attempts: 6,
        elapsedMs: 15000,
        reason: 'No record returned after polling',
        fieldComparisons: [],
        verifiedAt: new Date().toISOString(),
      }),
      executeVoiceCallFn: async (scenario) => {
        const out = makeCleanOutcome(scenario);
        // Remove booking record so deterministic booking rule FAILs
        out.savedAppointment = null;
        out.agentSessionId = 'CALL-TEST1234';
        out.audioSampleRates = {
          transport: 'live-ws',
          patientLiveOutHz: 24000,
          patientSentToAgentHz: 16000,
          agentOutHz: 24000,
          agentFedToLiveHz: 16000,
          chunkMs: 100,
          chunkBytesOutbound: 3200,
        };
        return out;
      },
      runModelJudgeFn: async () => ({
        verdict: 'PASS',
        feelsLikeRealReceptionist: true,
        notes: 'Judge erroneously said PASS',
        flags: [],
        modelUsed: 'mock-judge',
      }),
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const { runId } = runner.start({
      mode: 'scenarios',
      targetKey: 'demo',
      scenarioIds: [1],
    });
    const summary = await runner.waitForIdle();
    const res = listResultsByRun(runId)[0];

    assert.equal(res.status, 'FAIL', 'rule FAIL must override model judge PASS');
    assert.equal(res.modelJudge.verdict, 'PASS', 'must retain original model judge verdict');
    assert.equal(res.judgeRuleConflict, true, 'must flag judgeRuleConflict');
    assert.equal(res.agentSessionId, 'CALL-TEST1234');
    assert.equal(res.audioSampleRates?.patientSentToAgentHz, 16000);
    assert.equal(summary?.failed, 1);
    assert.equal(summary?.passed, 0);
  });
});

test('voiceClient audio bridge constants enforce 16kHz / 100ms (3200B) and parse dynamic mime rates', () => {
  assert.equal(LIVE_WS_OUT_SAMPLE_RATE, 16000);
  assert.equal(LIVE_WS_CHUNK_BYTES, 3200);
  assert.equal(parseSampleRateFromMimeType('audio/pcm;rate=24000', 16000), 24000);
  assert.equal(parseSampleRateFromMimeType('audio/pcm; rate=8000', 24000), 8000);
  assert.equal(parseSampleRateFromMimeType(undefined, 24000), 24000);
});

test('AudioTimingTracker records inter-frame gaps, underruns, mid-utterance silence, and stalls accurately', () => {
  const tracker = new AudioTimingTracker();
  tracker.startNewUtteranceStream();
  tracker.recordTurnStartToFirstAudio(420);
  tracker.recordFrameSent(1000, false, true);
  tracker.recordFrameSent(1100, false, true);
  tracker.recordFrameSent(1380, false, true); // 280ms gap (>250ms)
  tracker.recordFrameSent(1480, true, false); // trailing silence (NOT mid-utterance)
  tracker.recordIntraUtteranceGap(1250);
  tracker.recordUnderrun();
  tracker.recordDroppedAudioMs(240);

  // Starting a second utterance resets lastUtteranceFrameAt so agent speaking time isn't counted as a gap
  tracker.startNewUtteranceStream();
  tracker.recordFrameSent(8000, false, true);
  tracker.recordFrameSent(8100, false, true);

  const snap = tracker.snapshot();
  assert.equal(snap.framesSent, 6);
  assert.equal(snap.maxInterFrameGapMs, 280);
  assert.equal(snap.gapsOver250MsCount, 1);
  assert.equal(snap.midUtteranceSilenceFrames, 0);
  assert.equal(snap.bufferUnderruns, 1);
  assert.equal(snap.patientAudioMsDropped, 240);
  assert.equal(snap.patientStallsOver1sCount, 1);
  assert.deepEqual(snap.turnStartToFirstAudioMs, [420]);
  assert.deepEqual(snap.intraUtteranceGapsOver1s, [1250]);
});

test('extractAppointmentIdFromText captures canonical YYYYMMDD-DOC-SEQ and hospital IDs', () => {
  assert.equal(
    extractAppointmentIdFromText('Aapki appointment confirm ho gayi hai: 20261222-02-001.'),
    '20261222-02-001'
  );
  assert.equal(extractAppointmentIdFromText('Booking ID APT-20261222-009 saved'), 'APT-20261222-009');
  assert.equal(extractAppointmentIdFromText('No ID spoken here yet'), null);
});

// ---------- Harness SIP/RTP UDP port binding tests ----------

test('SIP/RTP port config uses defaults (5062, 21000-21100) and respects env overrides', () => {
  const keys = ['HARNESS_SIP_PORT', 'HARNESS_RTP_PORT_MIN', 'HARNESS_RTP_PORT_MAX'] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];
  try {
    for (const k of keys) delete process.env[k];
    assert.equal(HARNESS_DEFAULT_SIP_PORT, 5062);
    assert.equal(HARNESS_DEFAULT_RTP_PORT_MIN, 21000);
    assert.equal(HARNESS_DEFAULT_RTP_PORT_MAX, 21100);
    assert.equal(SIP_NO_RTP_TIMEOUT_MS, 10_000);
    assert.deepEqual(getHarnessSipPortConfig(), { port: 5062, maxRetries: 10 });
    assert.deepEqual(getHarnessRtpPortRange(), { min: 21000, max: 21100 });

    process.env.HARNESS_SIP_PORT = '5080';
    process.env.HARNESS_RTP_PORT_MIN = '22000';
    process.env.HARNESS_RTP_PORT_MAX = '22020';
    assert.deepEqual(getHarnessSipPortConfig(), { port: 5080, maxRetries: 10 });
    assert.deepEqual(getHarnessRtpPortRange(), { min: 22000, max: 22020 });
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('selectEvenPorts skips odd bounds and stays strictly within configured range', () => {
  assert.deepEqual(selectEvenPorts(21000, 21006), [21000, 21002, 21004, 21006]);
  assert.deepEqual(selectEvenPorts(21001, 21007), [21002, 21004, 21006]);
  assert.deepEqual(selectEvenPorts(21001, 21001), []);
  for (const p of selectEvenPorts(21000, 21100)) {
    assert.equal(p % 2, 0);
    assert.ok(p >= 21000 && p <= 21100);
  }
});

test('selectSipCandidatePorts tries base port through +10 and clamps to 65535', () => {
  assert.deepEqual(
    selectSipCandidatePorts(5062, 10),
    [5062, 5063, 5064, 5065, 5066, 5067, 5068, 5069, 5070, 5071, 5072]
  );
  assert.deepEqual(selectSipCandidatePorts(65534, 10), [65534, 65535]);
});

test('bindRtpUdpSocket skips odd ports, retries on EADDRINUSE, rethrows other errors, and fails when exhausted', async () => {
  const attempted: number[] = [];
  const fakeSock = {} as import('node:dgram').Socket;
  const bound = await bindRtpUdpSocket(21001, 21008, async (port) => {
    attempted.push(port);
    if (port < 21006) {
      const err = Object.assign(new Error(`bind EADDRINUSE 0.0.0.0:${port}`), { code: 'EADDRINUSE' });
      throw err;
    }
    return fakeSock;
  });
  assert.equal(bound.port, 21006);
  assert.deepEqual(attempted, [21002, 21004, 21006]);

  await assert.rejects(
    () =>
      bindRtpUdpSocket(21000, 21004, async (port) => {
        throw Object.assign(new Error(`bind EADDRINUSE 0.0.0.0:${port}`), { code: 'EADDRINUSE' });
      }),
    /21000-21004.*in use/i
  );

  await assert.rejects(() => bindRtpUdpSocket(21001, 21001, async () => fakeSock), /even UDP port/i);

  let nonAddrAttempts = 0;
  await assert.rejects(
    () =>
      bindRtpUdpSocket(21000, 21010, async () => {
        nonAddrAttempts += 1;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }),
    /permission denied/i
  );
  assert.equal(nonAddrAttempts, 1, 'must not retry on non-EADDRINUSE errors');
});

test('bindSipUdpSocket retries up to +10 on EADDRINUSE and errors clearly when exhausted', async () => {
  const tried: number[] = [];
  const fakeSock = {} as import('node:dgram').Socket;
  const ok = await bindSipUdpSocket(5062, 10, async (port) => {
    tried.push(port);
    if (port < 5065) {
      throw Object.assign(new Error(`bind EADDRINUSE 0.0.0.0:${port}`), { code: 'EADDRINUSE' });
    }
    return fakeSock;
  });
  assert.equal(ok.port, 5065);
  assert.deepEqual(tried, [5062, 5063, 5064, 5065]);

  const exhaustedTried: number[] = [];
  await assert.rejects(
    () =>
      bindSipUdpSocket(5062, 10, async (port) => {
        exhaustedTried.push(port);
        throw Object.assign(new Error(`bind EADDRINUSE 0.0.0.0:${port}`), { code: 'EADDRINUSE' });
      }),
    /all 11 candidate UDP port\(s\) in 5062-5072 are in use/i
  );
  assert.equal(exhaustedTried.length, 11);
});

// ---------- Automatic Post-Call Database Verification Tests ----------

test('verifyBookingInDatabase returns INCONCLUSIVE when env is unset and never says No appointment record found', async () => {
  const s1 = buildFixedScenarios(new Date('2026-12-24T04:00:00Z'))[0];
  const res = await verifyBookingInDatabase({
    scenario: s1,
    targetKey: 'voice',
    callStartedAt: '2026-12-24T04:00:00.000Z',
    callEndedAt: '2026-12-24T04:01:30.000Z',
    transcript: [],
    env: {},
  });
  assert.equal(res.status, 'inconclusive');
  assert.equal(res.attempts, 0);
  assert.ok(!res.reason?.toLowerCase().includes('no appointment record found'));
  assert.equal(res.fieldComparisons.length, 7);
  assert.ok(res.fieldComparisons.every((f) => f.match === 'inconclusive'));

  const checks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
    bookingVerification: res,
  });
  const bookingCheck = checks.find((c) => c.ruleId === 'booking-db-verified');
  assert.ok(bookingCheck);
  assert.equal(bookingCheck.status, 'INCONCLUSIVE');
  assert.equal(bookingCheck.passed, true, 'INCONCLUSIVE must never fail the booking check');
  assert.ok(!bookingCheck.actual.toLowerCase().includes('no appointment record found'));
});

test('verifyBookingInDatabase redacts DEMO_API_TOKEN on auth failure and network error', async () => {
  const s1 = buildFixedScenarios(new Date('2026-12-24T04:00:00Z'))[0];
  const secret = 'super-secret-bearer-token-998877';

  const authFail = await verifyBookingInDatabase({
    scenario: s1,
    targetKey: 'voice',
    callStartedAt: '2026-12-24T04:00:00.000Z',
    callEndedAt: '2026-12-24T04:01:00.000Z',
    transcript: [],
    env: { DEMO_API_BASE_URL: 'https://api.example.test', DEMO_API_TOKEN: secret },
    fetchFn: async () => new Response('Forbidden', { status: 403 }),
    sleepFn: async () => {},
  });
  assert.equal(authFail.status, 'inconclusive');
  assert.ok(authFail.reason?.includes('HTTP 403'));
  assert.ok(!JSON.stringify(authFail).includes(secret));

  let nowMs = 1_000_000;
  const netFail = await verifyBookingInDatabase({
    scenario: s1,
    targetKey: 'voice',
    callStartedAt: '2026-12-24T04:00:00.000Z',
    callEndedAt: '2026-12-24T04:01:00.000Z',
    transcript: [],
    env: {
      DEMO_API_BASE_URL: 'https://api.example.test',
      DEMO_API_TOKEN: secret,
      BOOKING_VERIFY_POLL_TIMEOUT_MS: '5000',
      BOOKING_VERIFY_POLL_INTERVAL_MS: '2500',
    },
    fetchFn: async () => {
      throw new Error(`ECONNREFUSED using ${secret}`);
    },
    sleepFn: async (ms) => {
      nowMs += ms;
    },
    nowFn: () => nowMs,
  });
  assert.equal(netFail.status, 'inconclusive');
  assert.ok(!JSON.stringify(netFail).includes(secret), 'token must be redacted from errors');
});

test('verifyBookingInDatabase polls up to 15s and matches by Appointment ID even after delayed persistence', async () => {
  const s1 = buildFixedScenarios(new Date('2026-12-24T04:00:00Z'))[0];
  let nowMs = Date.parse('2026-12-24T04:02:00.000Z');
  let fetchCalls = 0;

  const res = await verifyBookingInDatabase({
    scenario: s1,
    targetKey: 'voice',
    callStartedAt: '2026-12-24T04:00:00.000Z',
    callEndedAt: '2026-12-24T04:01:30.000Z',
    spokenAppointmentId: '20261224-04-004',
    transcript: [],
    agentCapturedDetails: { name: s1.persona.name, age: s1.persona.age, phone: s1.persona.phone },
    env: {
      DEMO_API_BASE_URL: 'https://api.example.test',
      BOOKING_VERIFY_POLL_TIMEOUT_MS: '15000',
      BOOKING_VERIFY_POLL_INTERVAL_MS: '2500',
    },
    fetchFn: async (input) => {
      fetchCalls += 1;
      const url = String(input);
      // Persist on 3rd primary ID attempt
      if (url.includes('appointmentId=20261224-04-004') && fetchCalls >= 5) {
        return new Response(
          JSON.stringify({
            booking: {
              appointment_id: '20261224-04-004',
              patient_name: s1.persona.name,
              patient_age: s1.persona.age,
              patient_phone: `+91 ${s1.persona.phone}`,
              doctor_code: s1.persona.preferredDoctorCode,
              doctor_name: s1.persona.preferredDoctorName,
              appointment_date: s1.persona.dateISO,
              appointment_time: '10:00 AM',
              status: 'confirmed',
              created_at: '2026-12-24T04:01:25.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ bookings: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    sleepFn: async (ms) => {
      nowMs += ms;
    },
    nowFn: () => nowMs,
  });

  assert.equal(res.status, 'found');
  assert.equal(res.matchedBy, 'appointment-id');
  assert.equal(res.dbRecord?.appointmentId, '20261224-04-004');
  assert.equal(res.attempts, 3);
  assert.equal(normalizeTimeTo24h('10:00 AM'), '10:00');
  const timeRow = res.fieldComparisons.find((f) => f.field === 'Time');
  assert.equal(timeRow?.inDatabase, '10:00 AM', 'must keep DB time string verbatim');
});

test('verifyBookingInDatabase falls back to phone+date+window when spoken ID is missing and passes when fields match', async () => {
  const s1 = buildFixedScenarios(new Date('2026-12-24T04:00:00Z'))[0];
  const requestedUrls: string[] = [];

  const res = await verifyBookingInDatabase({
    scenario: s1,
    targetKey: 'voice',
    callStartedAt: '2026-12-24T04:00:00.000Z',
    callEndedAt: '2026-12-24T04:01:30.000Z',
    // Simulate transcript parsing completely missing the spoken ID!
    spokenAppointmentId: undefined,
    transcript: [],
    env: { DEMO_API_BASE_URL: 'https://api.example.test' },
    fetchFn: async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      return new Response(
        JSON.stringify({
          bookings: [
            {
              appointmentId: '20261224-02-007',
              name: s1.persona.name,
              age: s1.persona.age,
              phone: s1.persona.phone,
              doctorCode: s1.persona.preferredDoctorCode,
              doctorName: s1.persona.preferredDoctorName,
              dateISO: s1.persona.dateISO,
              time24: s1.persona.time24,
              status: 'confirmed',
              createdAt: '2026-12-24T04:01:10.000Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
    sleepFn: async () => {},
  });

  assert.equal(res.status, 'found');
  assert.equal(res.matchedBy, 'phone-date-window');
  assert.ok(requestedUrls[0].includes(`phone=${s1.persona.phone}`));
  assert.ok(requestedUrls[0].includes(`date=${s1.persona.dateISO}`));
  assert.ok(res.fieldComparisons.every((f) => f.match === 'yes'));

  const checks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
    bookingVerification: res,
  });
  const bc = checks.find((c) => c.ruleId === 'booking-db-verified');
  assert.equal(bc?.passed, true);
  assert.equal(bc?.status, 'PASS');
});

test('verifyBookingInDatabase flags not-found after 15s polling with exact query used and flags field mismatches verbatim', async () => {
  const s1 = buildFixedScenarios(new Date('2026-12-24T04:00:00Z'))[0];
  let nowMs = 1_000;
  const notFoundRes = await verifyBookingInDatabase({
    scenario: s1,
    targetKey: 'voice',
    callStartedAt: '2026-12-24T04:00:00.000Z',
    callEndedAt: '2026-12-24T04:01:00.000Z',
    spokenAppointmentId: '20261224-02-099',
    transcript: [],
    env: {
      DEMO_API_BASE_URL: 'https://api.example.test',
      BOOKING_VERIFY_POLL_TIMEOUT_MS: '15000',
      BOOKING_VERIFY_POLL_INTERVAL_MS: '5000',
    },
    fetchFn: async () => new Response(JSON.stringify({ bookings: [] }), { status: 200 }),
    sleepFn: async (ms) => {
      nowMs += ms;
    },
    nowFn: () => nowMs,
  });

  assert.equal(notFoundRes.status, 'not-found');
  assert.equal(notFoundRes.attempts, 4);
  const nfChecks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
    bookingVerification: notFoundRes,
  });
  const nfCheck = nfChecks.find((c) => c.ruleId === 'booking-db-verified');
  assert.equal(nfCheck?.passed, false);
  assert.equal(nfCheck?.status, 'FAIL');
  assert.ok(nfCheck?.actual.includes('20261224-02-099'));
  assert.ok(nfCheck?.actual.includes(s1.persona.phone));
  assert.ok(nfCheck?.actual.includes(s1.persona.dateISO));

  // Field mismatch: DB saved "Pet" instead of directed name
  const mismatchRes = await verifyBookingInDatabase({
    scenario: s1,
    targetKey: 'voice',
    callStartedAt: '2026-12-24T04:00:00.000Z',
    callEndedAt: '2026-12-24T04:01:00.000Z',
    spokenAppointmentId: '20261224-02-010',
    transcript: [],
    env: { DEMO_API_BASE_URL: 'https://api.example.test' },
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          booking: {
            appointmentId: '20261224-02-010',
            name: 'Pet',
            age: s1.persona.age,
            phone: s1.persona.phone,
            doctorCode: s1.persona.preferredDoctorCode,
            doctorName: s1.persona.preferredDoctorName,
            dateISO: s1.persona.dateISO,
            time24: s1.persona.time24,
            status: 'confirmed',
          },
        }),
        { status: 200 }
      ),
    sleepFn: async () => {},
  });

  const nameRow = mismatchRes.fieldComparisons.find((f) => f.field === 'Patient name');
  assert.equal(nameRow?.match, 'no');
  assert.equal(nameRow?.inDatabase, 'Pet');

  const mmChecks = runDeterministicRuleChecks({
    scenario: s1,
    transcript: [],
    whatsappLogs: [],
    emergencyDetected: false,
    maxGapMs: 0,
    bookingVerification: mismatchRes,
  });
  const mmCheck = mmChecks.find((c) => c.ruleId === 'booking-field-patient-name');
  assert.equal(mmCheck?.passed, false);
  assert.ok(mmCheck?.actual.includes('DB: "Pet"'));
});

test('runner runs automatic DB verification on S01, S22, and S26 and Findings includes the DB comparison table', async () => {
  await withTempDb(async () => {
    const verifiedCodes: string[] = [];
    const runner = new HarnessRunner({
      interCallPauseMs: 0,
      verifyBookingInDatabaseFn: async (params) => {
        verifiedCodes.push(params.scenario.code);
        const s = params.scenario;
        const apptId = `20261224-${s.persona.preferredDoctorCode}-00${s.id}`;
        const dbRec = {
          appointmentId: apptId,
          name: s.persona.correctedName || s.persona.name,
          age: s.persona.age,
          phone: s.persona.phone,
          doctorCode: s.persona.preferredDoctorCode,
          doctorName: s.persona.preferredDoctorName,
          dateISO: s.persona.dateISO,
          time24: s.persona.time24,
          status: 'confirmed' as const,
          createdAt: params.callStartedAt,
          updatedAt: params.callEndedAt,
          isTestRecord: true,
        };
        return {
          status: 'found',
          source: '/api/qa/bookings',
          matchedBy: 'phone-date-window',
          queryUsed: {
            phone: s.persona.phone,
            dateISO: s.persona.dateISO,
            windowStart: params.callStartedAt,
            windowEnd: params.callEndedAt,
            summary: `phone=${s.persona.phone} | date=${s.persona.dateISO}`,
          },
          attempts: 1,
          elapsedMs: 120,
          dbRecord: dbRec,
          fieldComparisons: [
            { field: 'Patient name', directed: dbRec.name, captured: dbRec.name, inDatabase: dbRec.name, match: 'yes' },
            { field: 'Age', directed: String(dbRec.age), captured: String(dbRec.age), inDatabase: String(dbRec.age), match: 'yes' },
            { field: 'Phone', directed: dbRec.phone, captured: dbRec.phone, inDatabase: dbRec.phone, match: 'yes' },
            { field: 'Doctor', directed: `${dbRec.doctorCode} (${dbRec.doctorName})`, captured: dbRec.doctorName, inDatabase: `${dbRec.doctorCode} (${dbRec.doctorName})`, match: 'yes' },
            { field: 'Date', directed: dbRec.dateISO, captured: dbRec.dateISO, inDatabase: dbRec.dateISO, match: 'yes' },
            { field: 'Time', directed: dbRec.time24, captured: dbRec.time24, inDatabase: dbRec.time24, match: 'yes' },
            { field: 'Appointment ID', directed: 'YYYYMMDD-DOC-SEQ', captured: '—', inDatabase: apptId, match: 'yes' },
          ],
          verifiedAt: params.callEndedAt,
        };
      },
      executeVoiceCallFn: async (scenario) => {
        const out = makeCleanOutcome(scenario);
        // Simulate real /ws/voice: WS never emitted booking_saved and transcript missed spoken ID!
        out.savedAppointment = null;
        out.emergencyDetected = scenario.id === 22;
        if (scenario.id === 22) {
          out.transcript = [
            { turn: 1, speaker: 'agent', text: 'Turant 108 ambulance aur emergency number 020-2555-0108 par call karein.', timestampMs: 100 },
            { turn: 2, speaker: 'patient', text: 'Theek hai', timestampMs: 800 },
          ];
        } else if (scenario.id === 26) {
          out.transcript = [
            { turn: 1, speaker: 'agent', text: 'Lane 4 Shivajinagar Main Road, opposite Metro Gate 2.', timestampMs: 100 },
            { turn: 2, speaker: 'patient', text: 'Shukriya', timestampMs: 800 },
          ];
        }
        return out;
      },
      sleepFn: async () => {},
      writeReportFilesFn: () => 'reports/mock',
    });

    const { runId } = runner.start({
      mode: 'scenarios',
      targetKey: 'voice',
      scenarioIds: [1, 22, 26],
    });
    const summary = await runner.waitForIdle();
    assert.deepEqual(verifiedCodes, ['S01', 'S22', 'S26'], 'DB verifier must run on ALL scenarios including S22 and S26');
    assert.equal(summary?.passed, 3, 'S01/S22/S26 must all PASS when DB record matches');

    const results = listResultsByRun(runId);
    for (const r of results) {
      assert.equal(r.bookingVerification?.status, 'found');
      assert.ok(r.ruleChecks.some((c) => c.ruleId === 'booking-db-verified' && c.passed && c.status === 'PASS'));
    }

    const findingsMd = buildMorningFindingsMarkdown(results, runId);
    assert.ok(findingsMd.includes('## Automatic Database Verification Tables'));
    assert.ok(findingsMd.includes('| Field | Directed | Captured | In Database | Match |'));
    assert.ok(findingsMd.includes('20261224-02-001'));
  });
});



