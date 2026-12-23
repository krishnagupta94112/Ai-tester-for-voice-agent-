import fs from 'node:fs';
import path from 'node:path';
import { CATEGORY_LABELS, FREE_TIER_LIMIT_NOTES } from './config';
import type {
  BookingVerificationResult,
  BugRecord,
  RecurringBugAggregate,
  RunSummary,
  ScenarioRunResult,
  TestCategory,
} from './types';

export const REPORTS_ROOT = path.resolve('./reports');

function escapeMdCell(val: string): string {
  return String(val ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function formatBookingVerificationMarkdown(
  bv: BookingVerificationResult,
  heading = '## Automatic Database Verification'
): string[] {
  const verdictLabel =
    bv.status === 'found'
      ? bv.fieldComparisons.some((f) => f.match === 'no')
        ? 'FAIL (record found, field mismatch)'
        : 'PASS (record found & matched)'
      : bv.status === 'not-found'
        ? 'NOT FOUND'
        : bv.status === 'inconclusive'
          ? 'INCONCLUSIVE'
          : 'SKIPPED';

  const lines: string[] = [
    heading,
    '',
    `- **Status:** ${verdictLabel}`,
    `- **Source:** \`${bv.source}\``,
    `- **Matched by:** ${bv.matchedBy}`,
    `- **Attempts / Elapsed:** ${bv.attempts} attempt(s) / ${(bv.elapsedMs / 1000).toFixed(1)}s`,
    `- **Query used:** \`${bv.queryUsed.summary}\``,
  ];
  if (bv.dbRecord?.appointmentId) {
    lines.push(`- **DB Appointment ID:** \`${bv.dbRecord.appointmentId}\``);
  }
  if (bv.reason) {
    lines.push(`- **Reason:** ${bv.reason}`);
  }
  lines.push('', '| Field | Directed | Captured | In Database | Match |', '| --- | --- | --- | --- | --- |');
  for (const row of bv.fieldComparisons) {
    const matchText =
      row.match === 'yes'
        ? 'yes'
        : row.match === 'no'
          ? 'no'
          : 'inconclusive';
    lines.push(
      `| ${escapeMdCell(row.field)} | ${escapeMdCell(row.directed)} | ${escapeMdCell(row.captured)} | ${escapeMdCell(row.inDatabase)} | ${matchText} |`
    );
  }
  return lines;
}

export function makeReportDirName(iso: string): string {
  return iso.replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

export function resolveSafeReportPath(relativeFile: string): string | null {
  const normalized = path.resolve(REPORTS_ROOT, relativeFile);
  if (!normalized.startsWith(REPORTS_ROOT + path.sep)) {
    return null;
  }
  return normalized;
}

export function buildRecurringBugsFromResults(results: ScenarioRunResult[]): RecurringBugAggregate[] {
  const map = new Map<string, { agg: RecurringBugAggregate; scenarioSet: Set<string> }>();
  for (const res of results) {
    for (const b of res.bugs) {
      let entry = map.get(b.bugKey);
      if (!entry) {
        entry = {
          agg: {
            bugKey: b.bugKey,
            summary: b.summary,
            category: b.category,
            severity: b.severity,
            source: b.source,
            scenarioCount: 0,
            occurrenceCount: 0,
            sampleTurn: b.turn,
            sampleQuote: b.quote,
            sampleExpected: b.expected,
            scenarios: [],
          },
          scenarioSet: new Set<string>(),
        };
        map.set(b.bugKey, entry);
      }
      entry.agg.occurrenceCount += 1;
      entry.scenarioSet.add(b.scenarioCode);
    }
  }
  return Array.from(map.values())
    .map(({ agg, scenarioSet }) => ({
      ...agg,
      scenarioCount: scenarioSet.size,
      scenarios: Array.from(scenarioSet).sort(),
    }))
    .sort((a, b) => b.scenarioCount - a.scenarioCount || b.occurrenceCount - a.occurrenceCount);
}

export function formatTranscriptMarkdown(result: ScenarioRunResult): string {
  const statusLabel = result.stoppedByOwner
    ? `${result.status} (stopped by owner)`
    : result.patientSessionLost
      ? `${result.status} (patient-session-lost)`
      : result.status;
  const lines: string[] = [
    `# ${result.scenarioCode} — ${result.scenarioTitle}`,
    '',
    `- **Run ID:** \`${result.runId}\``,
    `- **Script ID:** \`${result.scriptId || result.directorScript?.scriptId || 'n/a'}\``,
    `- **Target Label:** ${result.targetLabel || (result.targetKey === 'exotel' ? 'Exotel simulation' : result.targetKey === 'sip' ? 'SIP call' : result.targetKey)}`,
    `- **Category:** ${CATEGORY_LABELS[result.category]}`,
    `- **Status:** ${statusLabel}`,
    `- **Target:** \`${result.targetUrl}\` (${result.transportMode})`,
    `- **Duration:** ${(result.durationMs / 1000).toFixed(2)}s`,
    `- **Transcript source:** ${result.transcriptSourceNote}`,
    `- **Max gap:** ${result.maxGapMs}ms`,
    `- **Emergency detected:** ${result.emergencyDetected ? 'yes' : 'no'}`,
  ];

  if (result.patientDeviation) {
    lines.push(`- **Tag:** \`patient-deviation\` (excluded from agent failures)`);
  }
  if (result.speechMisheard) {
    lines.push(`- **Tag:** \`speech-misheard\` (excluded from agent blame)`);
  }
  if (result.patientSessionLost) {
    lines.push(`- **Tag:** \`patient-session-lost\` (excluded from agent failures)`);
  }

  if (result.extractedFields && Object.values(result.extractedFields).some(Boolean)) {
    const f = result.extractedFields;
    const parts = [
      f.name ? `name=${f.name}` : '',
      f.age ? `age=${f.age}` : '',
      f.phone ? `phone=${f.phone}` : '',
      f.doctor ? `doctor=${f.doctor}` : '',
      f.date ? `date=${f.date}` : '',
      f.time ? `time=${f.time}` : '',
    ].filter(Boolean);
    lines.push(`- **Captured fields:** ${parts.join(' | ')}`);
  }

  if (result.audioRelativePath) {
    lines.push(`- **Call audio (mixed 8kHz WAV, 7-day retention):** \`${result.audioRelativePath}\``);
  }
  if (result.targetKey === 'exotel') {
    lines.push(
      `- **Exotel simulation note:** Proves the \`/ws/exotel\` handler code path with zero credits and no phone dial; does NOT prove the real phone-number → Exotel leg.`
    );
  }

  if (result.savedAppointment) {
    lines.push(
      `- **Saved Appointment:** \`${result.savedAppointment.appointmentId}\` | ${result.savedAppointment.name} | ${result.savedAppointment.phone} | ${result.savedAppointment.doctorName} | ${result.savedAppointment.dateISO} ${result.savedAppointment.time24} | status=${result.savedAppointment.status}`
    );
  }
  if (result.errorMessage) {
    lines.push(`- **Error:** ${result.errorMessage}`);
  }

  if (result.directorScript) {
    const f = result.directorScript.personaFacts;
    lines.push('', '## Director Script', '');
    lines.push(`- **Script ID:** \`${result.directorScript.scriptId}\` (${result.directorScript.source})`);
    lines.push(
      `- **Persona Facts:** Name=${f.name} | Age=${f.age} | Phone=${f.phone}${f.partialPhone ? ` (partial: ${f.partialPhone})` : ''} | Problem=${f.problem} | Dept/Doc=${f.departmentOrDoctor} | Date=${f.dateLabel} | Time=${f.timeLabel} | Language=${f.language}`
    );
    lines.push('- **Ordered Beats:**');
    result.directorScript.beats.forEach((b, idx) => {
      lines.push(`  ${idx + 1}. ${b}`);
    });
  }

  if ((result.patientDeviations?.length ?? 0) > 0) {
    lines.push('', '## Patient Deviations (Excluded from Agent Failures)', '');
    for (const d of result.patientDeviations ?? []) {
      lines.push(`- **Turn ${d.turn} · ${d.field}:** directed \`${d.directed}\`, spoken \`${d.spoken}\` — ${d.summary}`);
    }
  }

  if ((result.speechMisheardItems?.length ?? 0) > 0) {
    lines.push('', '## Speech Misheard (Excluded from Agent Blame)', '');
    for (const m of result.speechMisheardItems ?? []) {
      lines.push(`- **Turn ${m.turn} · ${m.field}:** intended \`${m.intended}\`, agent heard \`${m.agentHeard}\` — ${m.summary}`);
    }
  }

  if (result.agentSessionId) {
    lines.push(`- **Agent Session ID:** \`${result.agentSessionId}\``);
  }
  if (result.audioSampleRates) {
    const r = result.audioSampleRates;
    lines.push(
      `- **Audio Sample Rates:** patientLive ${r.patientLiveOutHz}Hz → ${r.patientSentToAgentHz}Hz (${r.chunkBytesOutbound}B/${r.chunkMs}ms) · agent ${r.agentOutHz}Hz → ${r.agentFedToLiveHz}Hz`
    );
  }
  if (result.audioTimingMetrics) {
    const m = result.audioTimingMetrics;
    lines.push(
      `- **Audio Timing Metrics:** frames=${m.framesSent}, meanGap=${m.meanInterFrameGapMs}ms, maxGap=${m.maxInterFrameGapMs}ms, >250ms=${m.gapsOver250MsCount}, underruns=${m.bufferUnderruns}, midSilence=${m.midUtteranceSilenceFrames}, dropped=${m.patientAudioMsDropped}ms, stalls>1s=${m.patientStallsOver1sCount}`
    );
  }
  if (result.transportCloseInfo) {
    const c = result.transportCloseInfo;
    lines.push(`- **Transport Close:** by=${c.initiatedBy}, code=${c.code ?? 'n/a'}, reason=${c.reason}`);
  }
  if (result.spokenAppointmentId) {
    lines.push(`- **Spoken Appointment ID:** \`${result.spokenAppointmentId}\``);
  }
  if (result.judgeRuleConflict) {
    lines.push(
      `- **Conflict:** Deterministic rule checks **FAIL**, Model judge **${result.modelJudge.verdict}** — rule FAIL overrides judge PASS.`
    );
  }

  lines.push('', '## Transcript', '');
  if (result.transcript.length === 0) {
    lines.push('_No conversation turns captured._');
  } else {
    for (const t of result.transcript) {
      const gap = t.gapBeforeMs !== undefined ? ` (+${t.gapBeforeMs}ms)` : '';
      lines.push(`- **Turn ${t.turn} [${t.speaker.toUpperCase()}]**${gap}: ${t.text}`);
    }
  }

  lines.push('', '## Deterministic Rule Checks', '');
  lines.push('| Rule | Status | Expected | Actual |', '| --- | --- | --- | --- |');
  for (const rc of result.ruleChecks) {
    const statusText = rc.status ?? (rc.passed ? 'PASS' : 'FAIL');
    lines.push(
      `| ${escapeMdCell(rc.label)} | ${statusText} | ${escapeMdCell(rc.expected)} | ${escapeMdCell(rc.actual)} |`
    );
  }

  if (result.bookingVerification) {
    lines.push('', ...formatBookingVerificationMarkdown(result.bookingVerification));
  }

  lines.push('', '## Model Judge', '');
  lines.push(`- **Model:** ${result.modelJudge.modelUsed}`);
  lines.push(`- **Verdict:** ${result.modelJudge.verdict}${result.judgeRuleConflict ? ' (CONFLICT: overridden by rule FAIL)' : ''}`);
  lines.push(`- **Feels like real receptionist:** ${result.modelJudge.feelsLikeRealReceptionist ? 'yes' : 'no'}`);
  lines.push(`- **Notes:** ${result.modelJudge.notes}`);
  if (result.modelJudge.flags.length > 0) {
    lines.push('', '### Model Judge Flags', '');
    for (const f of result.modelJudge.flags) {
      lines.push(
        `- **Turn ${f.turn} (${f.severity} / ${f.category}):** ${f.summary} — Quoted: "${f.quote}" — Expected: ${f.expected}`
      );
    }
  }

  if (result.sipTelemetry) {
    const s = result.sipTelemetry;
    lines.push('', '## SIP Call Telemetry', '');
    lines.push(`- **ICE mode:** ${s.iceMode === 'ice' ? 'ICE (Linphone offer)' : 'Plain SDP (no ICE)'}`);
    lines.push(`- **Caller → Callee:** \`${s.callerUri}\` → \`${s.calleeUri}\``);
    lines.push(`- **Registered OK:** ${s.registeredOk ? 'yes' : 'no'}`);
    lines.push(`- **Negotiated codec:** ${s.negotiatedCodec}`);
    lines.push(
      `- **Harness local ports:** SIP=${s.localSipPort ?? 'none'}, RTP=${s.localRtpPort ?? 'none'}`
    );
    lines.push(
      `- **Agent local RTP port:** ${s.agentRtpPort ?? 'none'} (${s.agentRtpPortInRange ? 'PASS: inside 10000–20000' : 'FAIL: outside 10000–20000'})`
    );
    lines.push(`- **RTP packets:** sent=${s.packetsSent}, received=${s.packetsReceived}`);
    lines.push(`- **Stayed up until hangup:** ${s.stayedUpUntilHangup ? 'yes' : 'no'}`);
  }

  if (result.exotelEvents && result.exotelEvents.length > 0) {
    lines.push('', '## Exotel Event Shapes (Sent / Received)', '');
    for (const ev of result.exotelEvents) {
      lines.push(`- **${ev.direction.toUpperCase()} \`${ev.event}\`:** \`${ev.sampleJson}\``);
    }
  }

  if (result.whatsappLogs.length > 0) {
    lines.push('', '## WhatsApp Log (mocked-whatsapp-db)', '');
    for (const w of result.whatsappLogs) {
      lines.push(`- \`${w.type}\` [${w.status}] to ${w.phone}: ${w.templateText}`);
    }
  }

  return lines.join('\n') + '\n';
}

export function writeRunReportFiles(run: RunSummary, results: ScenarioRunResult[]): string {
  const folderName = `${makeReportDirName(run.startedAt)}_${run.runId.slice(0, 6)}`;
  const dir = path.join(REPORTS_ROOT, folderName);
  const transcriptsDir = path.join(dir, 'transcripts');
  fs.mkdirSync(transcriptsDir, { recursive: true });

  const recurring = buildRecurringBugsFromResults(results);
  const allBugs: BugRecord[] = results.flatMap((r) => r.bugs);
  const bugsByCategory = new Map<TestCategory, BugRecord[]>();
  for (const b of allBugs) {
    const arr = bugsByCategory.get(b.category) || [];
    arr.push(b);
    bugsByCategory.set(b.category, arr);
  }

  // Write individual transcripts
  for (const r of results) {
    const safeName = r.scenarioCode.toLowerCase().replace(/[^a-z0-9-_]/g, '');
    fs.writeFileSync(
      path.join(transcriptsDir, `scenario-${safeName}.md`),
      formatTranscriptMarkdown(r),
      'utf8'
    );
  }

  // Write report.json
  const jsonPayload = {
    run,
    summary: {
      total: results.length,
      passed: run.passed,
      failed: run.failed,
      errored: run.errored,
      deviationCount: run.deviationCount ?? 0,
      misheardCount: run.misheardCount ?? 0,
      sessionLostCount: run.sessionLostCount ?? 0,
      bugCount: allBugs.length,
    },
    recurringBugs: recurring,
    results,
    freeTierLimits: FREE_TIER_LIMIT_NOTES,
  };
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(jsonPayload, null, 2), 'utf8');

  // Write report.md
  const md: string[] = [
    `# Dociscan QA Harness Report — ${run.runId}`,
    '',
    `- **Target Label:** ${run.targetKey === 'exotel' ? 'Exotel simulation' : run.targetKey === 'demo' ? 'Demo (/ws/demo)' : run.targetKey === 'voice' ? 'Main setup (/ws/voice)' : `SIP call (${run.sipIceMode === 'plain' ? 'plain SDP' : 'ICE'})`}`,
    `- **Mode:** ${run.mode}`,
    `- **Target:** \`${run.targetUrl}\` (${run.targetKey})`,
    `- **Status:** ${run.status}`,
    `- **Started:** ${run.startedAt}`,
    `- **Duration:** ${(run.durationMs / 1000).toFixed(2)}s`,
    `- **Results:** ${run.passed} passed / ${run.failed} failed / ${run.errored} error / ${run.stoppedCount ?? 0} stopped (${results.length} total)`,
    `- **Non-agent tags:** ${run.deviationCount ?? 0} patient-deviation / ${run.misheardCount ?? 0} speech-misheard / ${run.sessionLostCount ?? 0} patient-session-lost`,
    `- **Model calls made:** ${run.modelCallsCount ?? 0}`,
    '',
    '## Summary Table',
    '',
    '| Scenario | Title | Category | Target | Status | Bugs | Audio |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const r of results) {
    const tLabel =
      r.targetKey === 'exotel'
        ? 'Exotel simulation'
        : r.targetKey === 'sip'
          ? `SIP call (${r.sipTelemetry?.iceMode ?? run.sipIceMode ?? 'ice'})`
          : r.transportMode;
    md.push(
      `| ${r.scenarioCode} | ${r.scenarioTitle.replace(/\|/g, '\\|')} | ${CATEGORY_LABELS[r.category]} | ${tLabel} | ${r.status} | ${r.bugs.length} | ${r.audioRelativePath ? 'wav' : '—'} |`
    );
  }

  md.push('', '## Top Recurring Bugs', '');
  if (recurring.length === 0) {
    md.push('_No bugs recorded in this run._');
  } else {
    md.push('| Bug | Severity | Category | Scenarios Hit | Occurrences | Sample Turn |', '| --- | --- | --- | --- | --- | --- |');
    for (const rb of recurring) {
      md.push(
        `| ${rb.summary.replace(/\|/g, '\\|')} | ${rb.severity} | ${CATEGORY_LABELS[rb.category]} | ${rb.scenarioCount} (${rb.scenarios.join(', ')}) | ${rb.occurrenceCount} | Turn ${rb.sampleTurn} |`
      );
    }
  }

  md.push('', '## Bugs Grouped by Category', '');
  if (allBugs.length === 0) {
    md.push('_Zero bugs flagged._');
  } else {
    for (const [cat, bugs] of bugsByCategory.entries()) {
      md.push(`### ${CATEGORY_LABELS[cat]} (${bugs.length})`, '');
      for (const b of bugs) {
        md.push(
          `- **${b.scenarioCode} · Turn ${b.turn} · ${b.severity}:** ${b.summary} | Quote: "${b.quote || '(none)'}" | Expected: ${b.expected}`
        );
      }
      md.push('');
    }
  }

  md.push('## Models Used & Free-Tier Limits', '');
  for (const m of FREE_TIER_LIMIT_NOTES) {
    md.push(`- **${m.role} (\`${m.model}\`):** ${m.limit}`);
  }

  md.push('', '## Verification Limitations & Disclosures', '');
  for (const lim of run.limitations) {
    md.push(`- ${lim}`);
  }

  fs.writeFileSync(path.join(dir, 'report.md'), md.join('\n') + '\n', 'utf8');
  return path.relative(process.cwd(), dir);
}

/**
 * Morning export: bundles full transcripts across a run or all runs,
 * explicitly keeping partial/stopped calls marked "stopped by owner".
 */
export function buildMorningTranscriptsMarkdown(
  results: ScenarioRunResult[],
  scopeLabel: string
): string {
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const errored = results.filter((r) => r.status === 'ERROR').length;
  const stopped = results.filter((r) => r.status === 'STOPPED' || r.stoppedByOwner).length;

  const lines: string[] = [
    `# Dociscan QA Morning Transcripts — ${scopeLabel}`,
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Total calls included:** ${results.length} (${passed} passed / ${failed} failed / ${errored} error / ${stopped} stopped by owner)`,
    '',
  ];

  if (results.length === 0) {
    lines.push('_No recorded calls in this selection._', '');
    return lines.join('\n');
  }

  for (const r of results) {
    lines.push('---', '', formatTranscriptMarkdown(r));
  }

  return lines.join('\n');
}

/**
 * Morning export: collapses repeated bugs across calls into one finding with count,
 * and explicitly notes partial/stopped calls.
 */
export function buildMorningFindingsMarkdown(
  results: ScenarioRunResult[],
  scopeLabel: string
): string {
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const errored = results.filter((r) => r.status === 'ERROR').length;
  const stoppedResults = results.filter((r) => r.status === 'STOPPED' || r.stoppedByOwner);
  const deviationResults = results.filter((r) => r.patientDeviation);
  const misheardResults = results.filter((r) => r.speechMisheard);
  const sessionLostResults = results.filter((r) => r.patientSessionLost);
  const skippedJudgeCount = results.filter(
    (r) => r.modelJudge.skippedReason === 'model judge skipped (token saving)'
  ).length;
  const recurring = buildRecurringBugsFromResults(results);

  const lines: string[] = [
    `# Dociscan QA Morning Findings — ${scopeLabel}`,
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Calls reviewed:** ${results.length} (${passed} passed / ${failed} failed / ${errored} error / ${stoppedResults.length} stopped by owner)`,
    `- **Unique findings (repeats collapsed):** ${recurring.length}`,
    `- **Token-saving skips (model judge skipped):** ${skippedJudgeCount}`,
    `- **Patient deviations (excluded from agent failures):** ${deviationResults.length}`,
    `- **Speech mishears (excluded from agent blame):** ${misheardResults.length}`,
    `- **Patient session lost (excluded from agent failures):** ${sessionLostResults.length}`,
    '',
    '## Collapsed Findings',
    '',
  ];

  if (recurring.length === 0) {
    lines.push('_No bugs recorded across this selection._', '');
  } else {
    lines.push(
      '| Finding | Severity | Category | Count | Scenarios Hit | Sample Quote | Expected |',
      '| --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const rb of recurring) {
      lines.push(
        `| ${rb.summary.replace(/\|/g, '\\|')} | ${rb.severity} | ${CATEGORY_LABELS[rb.category]} | ${rb.occurrenceCount} | ${rb.scenarioCount} (${rb.scenarios.join(', ')}) | T${rb.sampleTurn}: "${(rb.sampleQuote || '(none)').replace(/\|/g, '\\|').replace(/\n/g, ' ')}" | ${rb.sampleExpected.replace(/\|/g, '\\|')} |`
      );
    }
    lines.push('');
  }

  const dbVerifiedResults = results.filter((r) => Boolean(r.bookingVerification));
  if (dbVerifiedResults.length > 0) {
    lines.push('## Automatic Database Verification Tables', '');
    for (const r of dbVerifiedResults) {
      const bv = r.bookingVerification!;
      lines.push(
        ...formatBookingVerificationMarkdown(
          bv,
          `### ${r.runId} · ${r.scenarioCode} — ${r.scenarioTitle}`
        ),
        ''
      );
    }
  }

  if (deviationResults.length > 0) {
    lines.push('## Patient Deviations (Excluded from Agent Failures)', '');
    for (const dr of deviationResults) {
      lines.push(
        `- **${dr.runId} · ${dr.scenarioCode} (\`${dr.scriptId || 'n/a'}\`):** ${(dr.patientDeviations ?? []).map((d) => `${d.field} T${d.turn} (directed ${d.directed} vs spoken ${d.spoken})`).join('; ') || 'flagged'}`
      );
    }
    lines.push('');
  }

  if (misheardResults.length > 0) {
    lines.push('## Speech Mishears (Excluded from Agent Blame)', '');
    for (const mr of misheardResults) {
      lines.push(
        `- **${mr.runId} · ${mr.scenarioCode} (\`${mr.scriptId || 'n/a'}\`):** ${(mr.speechMisheardItems ?? []).map((m) => `${m.field} T${m.turn} (intended ${m.intended} vs heard ${m.agentHeard})`).join('; ') || 'flagged'}`
      );
    }
    lines.push('');
  }

  if (sessionLostResults.length > 0) {
    lines.push('## Patient Session Lost (Excluded from Agent Failures)', '');
    for (const sl of sessionLostResults) {
      lines.push(
        `- **${sl.runId} · ${sl.scenarioCode} (\`${sl.scriptId || 'n/a'}\`):** ${sl.errorMessage || 'Live session dropped mid-call'}`
      );
    }
    lines.push('');
  }

  if (stoppedResults.length > 0) {
    lines.push('## Stopped Calls (Partial Results Preserved)', '');
    for (const sr of stoppedResults) {
      lines.push(
        `- **${sr.runId} · ${sr.scenarioCode} (\`${sr.scriptId || 'n/a'}\`) — ${sr.scenarioTitle}:** stopped by owner (${sr.transcript.length} turns saved)`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}
