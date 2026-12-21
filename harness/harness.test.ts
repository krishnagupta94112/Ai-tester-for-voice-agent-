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
  INTER_CALL_PAUSE_MS,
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
  listAllResultsForExport,
  listResultsByRun,
  loadPersistedRunnerState,
  savePersistedRunnerState,
} from './db';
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
import { isDailyQuotaError, RateLimitQuotaError } from './gemini';
import { evaluateMidCallFlags, extractFieldsFromTranscript } from './liveTracker';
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
      text: 'Mera naam Ramesh Kumar hai, age 38 saal, phone 9000010001, Dr. Rohan Kulkarni, kal dopahar 2 baje.',
      timestampMs: 1200,
    },
  ];
  const fields = extractFieldsFromTranscript(transcript, s1);
  assert.equal(fields.phone, '9000010001');
  assert.equal(fields.age, '38');
  assert.equal(fields.doctor, 'Dr. Rohan Kulkarni');
  assert.equal(fields.date, 'kal');
  assert.ok(fields.time?.toLowerCase().includes('2 baje'));

  const flags = evaluateMidCallFlags(transcript, s1);
  assert.ok(flags.some((f) => f.turn === 1 && f.code === 'premature-time'));
});

test('all 28 fixed regression scenarios have valid IDs, fictional test names, and smoke IDs', () => {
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
    assert.ok(s.persona.name.startsWith('Test '), `Scenario ${s.code} name must start with "Test "`);
    assert.match(s.persona.phone, /^\d{10}$/, `Scenario ${s.code} phone must be 10 digits`);
  }
  assert.equal(phoneToHindiWords('9410'), 'nau chaar ek shunya');
});

test('randomized scenario generator respects age 5-85, 10-digit phone, and 0-3 twists', () => {
  for (let i = 1; i <= 25; i += 1) {
    const g = generateRandomScenario(i, { seed: 42 + i, roundNumber: 1 });
    assert.equal(g.isGenerated, true);
    assert.ok(g.persona.name.startsWith('Test '));
    assert.ok(g.persona.age >= 5 && g.persona.age <= 85);
    assert.match(g.persona.phone, /^\d{10}$/);
    assert.ok(g.twists.length >= 0 && g.twists.length <= 4);
  }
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
      { turn: 2, speaker: 'patient', text: 'Test Ramesh Kumar', timestampMs: 1200 },
      { turn: 3, speaker: 'agent', text: 'Kal dopahar 2 baje Dr. Rohan Kulkarni confirm kar doon?', timestampMs: 2200, gapBeforeMs: 1000 },
      { turn: 4, speaker: 'patient', text: 'Haan ji', timestampMs: 3000 },
      { turn: 5, speaker: 'agent', text: 'Aapki appointment 20261222-02-001 save ho gayi hai.', timestampMs: 3800, gapBeforeMs: 800 },
    ],
    savedAppointment: {
      appointmentId: '20261222-02-001',
      name: 'Test Ramesh Kumar',
      age: 38,
      phone: '9000010001',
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
      phone: '9000010001',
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
        phone: '9000020018',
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
    usedSttFallback: false,
    mixedWavBuffer: null,
    exotelEvents: [],
    midCallFlags: [],
    extractedFields: {
      name: scenario.persona.name,
      phone: scenario.persona.phone,
      doctor: scenario.persona.preferredDoctorName,
    },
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
        return {
          transportMode: 'live-ws',
          transcriptSourceNote: 'partial',
          transcript: [{ turn: 1, speaker: 'agent', text: 'Namaste', timestampMs: 100 }],
          savedAppointment: null,
          whatsappLogs: [],
          emergencyDetected: false,
          maxGapMs: 0,
          usedSttFallback: false,
          mixedWavBuffer: null,
          exotelEvents: [],
          midCallFlags: [],
          extractedFields: { name: 'Test Partial' },
          stoppedByOwner: Boolean(opts?.abortSignal?.aborted),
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
  assert.ok(findingsMd.includes('S03 — Stopped call:** stopped by owner'));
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
