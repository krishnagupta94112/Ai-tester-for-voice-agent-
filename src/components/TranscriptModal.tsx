import React, { useEffect, useState } from 'react';
import { X, Download, CheckCircle2, XCircle, Volume2, AlertTriangle, HelpCircle } from 'lucide-react';
import { downloadAuthenticatedFile, fetchCallAudioObjectUrl } from '../api';
import { CATEGORY_LABELS, formatDuration, type ScenarioRunResult } from '../types';

interface TranscriptModalProps {
  result: ScenarioRunResult | null;
  loading: boolean;
  onClose: () => void;
}

export function TranscriptModal({ result, loading, onClose }: TranscriptModalProps) {
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioError, setAudioError] = useState('');
  const [audioLoading, setAudioLoading] = useState(false);

  useEffect(() => {
    setAudioUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setAudioError('');
    setAudioLoading(false);
  }, [result?.id]);

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  if (!result && !loading) return null;

  async function handleLoadAudio() {
    if (!result) return;
    setAudioLoading(true);
    setAudioError('');
    try {
      const objUrl = await fetchCallAudioObjectUrl(result.id);
      setAudioUrl(objUrl);
    } catch (err) {
      setAudioError(err instanceof Error ? err.message : 'Unable to load call audio.');
    } finally {
      setAudioLoading(false);
    }
  }

  const inlineFlagsByTurn = new Map<number, Array<{ severity: string; summary: string }>>();
  if (result) {
    for (const f of result.modelJudge.flags) {
      const arr = inlineFlagsByTurn.get(f.turn) || [];
      arr.push({ severity: f.severity, summary: f.summary });
      inlineFlagsByTurn.set(f.turn, arr);
    }
    for (const mf of result.midCallFlags || []) {
      const arr = inlineFlagsByTurn.get(mf.turn) || [];
      if (!arr.some((x) => x.summary === mf.message)) {
        arr.push({ severity: mf.severity, summary: mf.message });
      }
      inlineFlagsByTurn.set(mf.turn, arr);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label="Scenario transcript inspector"
    >
      <div className="w-full max-w-3xl bg-white h-full overflow-y-auto border-l border-slate-200 flex flex-col">
        <div className="sticky top-0 bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between gap-4 z-10">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900 truncate">
              {loading
                ? 'Loading transcript…'
                : `${result!.scenarioCode} — ${result!.scenarioTitle}`}
            </h2>
            {result && (
              <p className="text-xs text-slate-500 mt-0.5 truncate">
                {result.targetKey === 'exotel'
                  ? 'Exotel simulation'
                  : result.targetKey === 'sip'
                    ? `SIP call (${result.sipTelemetry?.iceMode ?? 'ice'})`
                    : `/ws/${result.targetKey}`}{' '}
                · {CATEGORY_LABELS[result.category]} · {result.status} ·{' '}
                {formatDuration(result.durationMs)}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {result && (
              <button
                type="button"
                onClick={() =>
                  downloadAuthenticatedFile(
                    `/api/results/${result.id}?format=md`,
                    `${result.runId}-${result.scenarioCode}.md`
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Download .md
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close transcript"
              className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {loading && (
          <div className="p-8 text-sm text-slate-500">Fetching full transcript and judge output…</div>
        )}

        {!loading && result && (
          <div className="p-6 space-y-6">
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 text-xs text-slate-600 space-y-1.5">
              <div>
                <span className="font-medium text-slate-800">Target:</span>{' '}
                <span className="font-mono">{result.targetUrl}</span>
                {result.targetKey === 'exotel' && (
                  <span className="ml-2 font-medium text-slate-800">
                    (Exotel simulation — handler path only; does not prove real phone-number →
                    Exotel leg)
                  </span>
                )}
              </div>
              <div>
                <span className="font-medium text-slate-800">Transcript source:</span>{' '}
                {result.transcriptSourceNote}
              </div>
              {result.savedAppointment && (
                <div>
                  <span className="font-medium text-slate-800">Saved Appointment:</span>{' '}
                  <span className="font-mono">
                    {result.savedAppointment.appointmentId} · {result.savedAppointment.name} ·{' '}
                    {result.savedAppointment.phone} · {result.savedAppointment.doctorName} ·{' '}
                    {result.savedAppointment.dateISO} {result.savedAppointment.time24} · status=
                    {result.savedAppointment.status}
                  </span>
                </div>
              )}
              {result.scriptId && (
                <div>
                  <span className="font-medium text-slate-800">Script ID:</span>{' '}
                  <span className="font-mono">{result.scriptId}</span>
                </div>
              )}
              {result.stoppedByOwner && (
                <div className="text-amber-800 font-medium">
                  Stopped by owner — partial transcript and captured fields preserved.
                </div>
              )}
              {result.patientSessionLost && (
                <div className="text-amber-800 font-medium">
                  patient-session-lost — Live patient session dropped unexpectedly mid-call (excluded from agent failures).
                </div>
              )}
              {result.patientDeviation && (
                <div className="text-amber-800 font-medium">
                  patient-deviation — Live patient spoke a fact differing from the director script (excluded from agent failures).
                </div>
              )}
              {result.speechMisheard && (
                <div className="text-slate-700 font-medium">
                  speech-misheard — Agent heard a near-match drift from intended director fact (excluded from agent blame).
                </div>
              )}
              {result.extractedFields && Object.values(result.extractedFields).some(Boolean) && (
                <div>
                  <span className="font-medium text-slate-800">Captured fields:</span>{' '}
                  <span className="font-mono">
                    {[
                      result.extractedFields.name ? `name=${result.extractedFields.name}` : '',
                      result.extractedFields.age ? `age=${result.extractedFields.age}` : '',
                      result.extractedFields.phone ? `phone=${result.extractedFields.phone}` : '',
                      result.extractedFields.doctor ? `doctor=${result.extractedFields.doctor}` : '',
                      result.extractedFields.date ? `date=${result.extractedFields.date}` : '',
                      result.extractedFields.time ? `time=${result.extractedFields.time}` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
              )}
              {result.errorMessage && (
                <div className="text-red-700 font-medium">Error: {result.errorMessage}</div>
              )}
            </div>

            {result.directorScript && (
              <section className="border border-slate-200 rounded-lg p-4 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-semibold text-slate-900">
                    Director Script ({result.directorScript.source})
                  </h3>
                  <span className="font-mono text-[11px] text-slate-500">
                    {result.directorScript.scriptId}
                  </span>
                </div>
                <div className="text-slate-600">
                  {result.directorScript.personaFacts.name}, {result.directorScript.personaFacts.age}{' '}
                  · <span className="font-mono">{result.directorScript.personaFacts.phone}</span> ·{' '}
                  {result.directorScript.personaFacts.departmentOrDoctor} ·{' '}
                  {result.directorScript.personaFacts.dateLabel}{' '}
                  {result.directorScript.personaFacts.timeLabel}
                </div>
                <ol className="list-decimal list-inside space-y-1 text-slate-700 leading-snug">
                  {result.directorScript.beats.map((b, i) => (
                    <li key={i}>{b}</li>
                  ))}
                </ol>
              </section>
            )}

            {(result.patientDeviations?.length ?? 0) > 0 && (
              <section className="border border-amber-200 bg-amber-50/50 rounded-lg p-4 space-y-1.5 text-xs">
                <h3 className="font-semibold text-amber-900">
                  Patient Deviations (Excluded from Agent Failures)
                </h3>
                {result.patientDeviations?.map((d, i) => (
                  <div key={i} className="text-amber-900">
                    Turn {d.turn} · {d.field}: directed{' '}
                    <span className="font-mono">{d.directed}</span>, spoken{' '}
                    <span className="font-mono">{d.spoken}</span>
                  </div>
                ))}
              </section>
            )}

            {(result.speechMisheardItems?.length ?? 0) > 0 && (
              <section className="border border-slate-200 bg-slate-50 rounded-lg p-4 space-y-1.5 text-xs">
                <h3 className="font-semibold text-slate-900">
                  Speech Misheard (Excluded from Agent Blame)
                </h3>
                {result.speechMisheardItems?.map((m, i) => (
                  <div key={i} className="text-slate-700">
                    Turn {m.turn} · {m.field}: intended{' '}
                    <span className="font-mono">{m.intended}</span>, heard{' '}
                    <span className="font-mono">{m.agentHeard}</span>
                  </div>
                ))}
              </section>
            )}

            {/* Call Audio Player (mixed 8kHz WAV, 7-day retention) */}
            {result.audioRelativePath && (
              <section className="border border-slate-200 rounded-lg p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-900">
                      Call Audio Recording (mixed 8kHz WAV)
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Patient and agent audio on one timeline so pauses and dead air are audible.
                      Auto-deleted after 7 days.
                    </p>
                  </div>
                  {!audioUrl && (
                    <button
                      type="button"
                      disabled={audioLoading}
                      onClick={handleLoadAudio}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      {audioLoading ? 'Loading audio…' : 'Play call audio'}
                    </button>
                  )}
                </div>
                {audioError && <p className="text-xs text-red-700">{audioError}</p>}
                {audioUrl && (
                  <audio
                    controls
                    autoPlay
                    src={audioUrl}
                    className="w-full h-9"
                    aria-label={`Audio playback for ${result.scenarioCode}`}
                  />
                )}
              </section>
            )}

            {/* Transcript with inline judge flags */}
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-slate-900">Conversation Transcript</h3>
              <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                {result.transcript.length === 0 ? (
                  <div className="p-4 text-xs text-slate-500">No turns recorded.</div>
                ) : (
                  result.transcript.map((turn) => {
                    const turnFlags = inlineFlagsByTurn.get(turn.turn) || [];
                    return (
                      <div
                        key={turn.turn}
                        className={`px-4 py-3 text-sm ${turnFlags.length > 0 ? 'bg-red-50/50' : ''}`}
                      >
                        <div className="flex gap-4">
                          <div className="w-20 shrink-0 text-xs font-mono text-slate-500 tabular-nums">
                            Turn {turn.turn}
                            <div className="text-[11px] capitalize text-slate-400">
                              {turn.speaker}
                            </div>
                          </div>
                          <div className="min-w-0 flex-1 text-slate-800 leading-relaxed">
                            {turn.text}
                            {turn.gapBeforeMs !== undefined && turn.gapBeforeMs > 0 && (
                              <span className="ml-2 text-[11px] font-mono text-slate-400 tabular-nums">
                                (+{turn.gapBeforeMs}ms)
                              </span>
                            )}
                            {turnFlags.map((fl, idx) => (
                              <div
                                key={idx}
                                className="mt-1.5 flex items-start gap-1.5 text-xs text-red-800 font-medium"
                              >
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span>
                                  {fl.severity}: {fl.summary}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Rule Checks */}
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-slate-900">
                Deterministic Rule Checks (
                {result.ruleChecks.filter((r) => r.passed && r.status !== 'INCONCLUSIVE').length}/
                {result.ruleChecks.length} passed
                {result.ruleChecks.some((r) => r.status === 'INCONCLUSIVE')
                  ? ` · ${result.ruleChecks.filter((r) => r.status === 'INCONCLUSIVE').length} inconclusive`
                  : ''}
                )
              </h3>
              {result.ruleChecks.length === 0 ? (
                <p className="text-xs text-slate-500">Rule checks skipped due to transport error.</p>
              ) : (
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                  {result.ruleChecks.map((rc) => {
                    const isInc = rc.status === 'INCONCLUSIVE';
                    return (
                      <div key={rc.ruleId} className="px-4 py-2.5 flex items-start gap-3 text-xs">
                        {isInc ? (
                          <HelpCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                        ) : rc.passed ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-slate-900">
                            {rc.label}
                            {isInc && (
                              <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
                                INCONCLUSIVE
                              </span>
                            )}
                          </div>
                          <div className="text-slate-500 mt-0.5">
                            Expected: {rc.expected} · Actual: {rc.actual}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Automatic Database Verification */}
            {result.bookingVerification && (() => {
              const bv = result.bookingVerification;
              const hasMismatch = bv.fieldComparisons.some((f) => f.match === 'no');
              const isPass = bv.status === 'found' && !hasMismatch;
              const isInconclusive = bv.status === 'inconclusive' || bv.status === 'skipped';
              const statusLabel = isPass
                ? 'PASS'
                : isInconclusive
                  ? 'INCONCLUSIVE'
                  : bv.status === 'found'
                    ? 'FAIL (mismatch)'
                    : 'NOT FOUND';
              const statusTone = isPass
                ? 'text-emerald-700'
                : isInconclusive
                  ? 'text-amber-700'
                  : 'text-red-700';
              return (
                <section className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-slate-900">
                      Automatic Database Verification
                    </h3>
                    <span className={`text-xs font-semibold ${statusTone}`}>{statusLabel}</span>
                  </div>
                  <div className="border border-slate-200 rounded-lg overflow-hidden text-xs">
                    <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 space-y-1 text-slate-600">
                      <div>
                        <span className="font-medium text-slate-800">Query:</span>{' '}
                        <span className="font-mono text-[11px] break-all">{bv.queryUsed.summary}</span>
                      </div>
                      <div>
                        <span className="font-medium text-slate-800">Source:</span>{' '}
                        <span className="font-mono">{bv.source}</span> · matched by{' '}
                        <span className="font-mono">{bv.matchedBy}</span> · {bv.attempts} attempt(s) /{' '}
                        {(bv.elapsedMs / 1000).toFixed(1)}s
                        {bv.dbRecord?.appointmentId && (
                          <>
                            {' '}· DB ID:{' '}
                            <span className="font-mono font-medium text-slate-900">
                              {bv.dbRecord.appointmentId}
                            </span>
                          </>
                        )}
                      </div>
                      {bv.reason && (
                        <div className={isInconclusive ? 'text-amber-800 font-medium' : 'text-red-700 font-medium'}>
                          {bv.reason}
                        </div>
                      )}
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead className="bg-white border-b border-slate-200 text-[11px] text-slate-500 uppercase tracking-wide">
                          <tr>
                            <th className="px-3 py-2 font-medium">Field</th>
                            <th className="px-3 py-2 font-medium">Directed</th>
                            <th className="px-3 py-2 font-medium">Captured</th>
                            <th className="px-3 py-2 font-medium">In Database</th>
                            <th className="px-3 py-2 font-medium">Match</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {bv.fieldComparisons.map((row) => (
                            <tr key={row.field} className={row.match === 'no' ? 'bg-red-50/40' : ''}>
                              <td className="px-3 py-2 font-medium text-slate-800 whitespace-nowrap">
                                {row.field}
                              </td>
                              <td className="px-3 py-2 font-mono text-[11px] text-slate-700">
                                {row.directed}
                              </td>
                              <td className="px-3 py-2 font-mono text-[11px] text-slate-700">
                                {row.captured}
                              </td>
                              <td className="px-3 py-2 font-mono text-[11px] text-slate-900">
                                {row.inDatabase}
                              </td>
                              <td className="px-3 py-2 font-semibold whitespace-nowrap">
                                {row.match === 'yes' ? (
                                  <span className="text-emerald-700">yes</span>
                                ) : row.match === 'no' ? (
                                  <span className="text-red-700">no</span>
                                ) : (
                                  <span className="text-amber-700">inconclusive</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </section>
              );
            })()}

            {/* Model Judge */}
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-slate-900">
                Model Judge ({result.modelJudge.modelUsed})
              </h3>
              {(result.judgeRuleConflict ||
                (result.ruleChecks.some((r) => !r.passed) && result.modelJudge.verdict === 'PASS')) && (
                <div className="border border-amber-300 bg-amber-50 text-amber-900 rounded-lg px-3.5 py-2.5 text-xs">
                  <span className="font-semibold">Rule vs Judge conflict:</span> Deterministic rule checks{' '}
                  <span className="font-semibold text-red-700">FAIL</span> while model judge returned{' '}
                  <span className="font-semibold text-emerald-700">{result.modelJudge.verdict}</span>.
                  Final scenario status is forced to <span className="font-semibold text-red-700">FAIL</span>.
                </div>
              )}
              <div className="border border-slate-200 rounded-lg p-4 text-xs space-y-2">
                <div>
                  Verdict:{' '}
                  <span
                    className={
                      result.modelJudge.verdict === 'PASS'
                        ? 'font-semibold text-emerald-700'
                        : 'font-semibold text-red-700'
                    }
                  >
                    {result.modelJudge.verdict}
                  </span>{' '}
                  · Feels real: {result.modelJudge.feelsLikeRealReceptionist ? 'yes' : 'no'}
                </div>
                {(result.agentSessionId || result.audioSampleRates) && (
                  <div className="font-mono text-[11px] text-slate-500">
                    {result.agentSessionId ? `Agent session: ${result.agentSessionId}` : ''}
                    {result.agentSessionId && result.audioSampleRates ? ' · ' : ''}
                    {result.audioSampleRates
                      ? `Rates: patient ${result.audioSampleRates.patientLiveOutHz}→${result.audioSampleRates.patientSentToAgentHz}Hz (${result.audioSampleRates.chunkBytesOutbound}B/${result.audioSampleRates.chunkMs}ms), agent ${result.audioSampleRates.agentOutHz}→${result.audioSampleRates.agentFedToLiveHz}Hz`
                      : ''}
                  </div>
                )}
                {result.audioTimingMetrics && (
                  <div className="font-mono text-[11px] text-slate-600">
                    Timing: {result.audioTimingMetrics.framesSent} frames · mean{' '}
                    {result.audioTimingMetrics.meanInterFrameGapMs}ms · max{' '}
                    <span
                      className={
                        result.audioTimingMetrics.maxInterFrameGapMs > 250
                          ? 'text-red-700 font-semibold'
                          : 'text-emerald-700 font-semibold'
                      }
                    >
                      {result.audioTimingMetrics.maxInterFrameGapMs}ms
                    </span>{' '}
                    · &gt;250ms: {result.audioTimingMetrics.gapsOver250MsCount} · underruns:{' '}
                    {result.audioTimingMetrics.bufferUnderruns} · midSilence:{' '}
                    {result.audioTimingMetrics.midUtteranceSilenceFrames} · dropped:{' '}
                    {result.audioTimingMetrics.patientAudioMsDropped}ms · stalls&gt;1s:{' '}
                    {result.audioTimingMetrics.patientStallsOver1sCount}
                  </div>
                )}
                {(result.transportCloseInfo || result.spokenAppointmentId) && (
                  <div className="font-mono text-[11px] text-slate-500">
                    {result.transportCloseInfo
                      ? `Close: ${result.transportCloseInfo.initiatedBy} (${result.transportCloseInfo.code ?? 'n/a'}: ${result.transportCloseInfo.reason})`
                      : ''}
                    {result.transportCloseInfo && result.spokenAppointmentId ? ' · ' : ''}
                    {result.spokenAppointmentId ? `Spoken ID: ${result.spokenAppointmentId}` : ''}
                  </div>
                )}
                {result.agentCapturedDetails && (
                  <div className="font-mono text-[11px] text-slate-600 break-all">
                    Agent state: {JSON.stringify(result.agentCapturedDetails)}
                  </div>
                )}
                <p className="text-slate-600">{result.modelJudge.notes}</p>
                {result.modelJudge.skippedReason &&
                  result.modelJudge.skippedReason !== result.modelJudge.notes && (
                    <p className="text-slate-500 font-mono text-[11px]">
                      Skip reason: {result.modelJudge.skippedReason}
                    </p>
                  )}
              </div>
            </section>

            {/* SIP Call Telemetry */}
            {result.sipTelemetry && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-900">SIP Call Telemetry</h3>
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-xs">
                  <div className="px-4 py-2 flex justify-between gap-4">
                    <span className="text-slate-500">ICE mode</span>
                    <span className="font-mono text-slate-900">
                      {result.sipTelemetry.iceMode === 'ice' ? 'ICE (Linphone offer)' : 'Plain SDP'}
                    </span>
                  </div>
                  <div className="px-4 py-2 flex justify-between gap-4">
                    <span className="text-slate-500">Negotiated codec</span>
                    <span className="font-mono text-slate-900">
                      {result.sipTelemetry.negotiatedCodec}
                    </span>
                  </div>
                  <div className="px-4 py-2 flex justify-between gap-4">
                    <span className="text-slate-500">Harness local SIP port</span>
                    <span className="font-mono tabular-nums text-slate-900">
                      {result.sipTelemetry.localSipPort ?? 'none'}
                    </span>
                  </div>
                  <div className="px-4 py-2 flex justify-between gap-4">
                    <span className="text-slate-500">Harness local RTP port</span>
                    <span className="font-mono tabular-nums text-slate-900">
                      {result.sipTelemetry.localRtpPort ?? 'none'}
                    </span>
                  </div>
                  <div className="px-4 py-2 flex justify-between gap-4">
                    <span className="text-slate-500">Agent local RTP port (10000–20000)</span>
                    <span
                      className={`font-mono font-medium ${
                        result.sipTelemetry.agentRtpPortInRange
                          ? 'text-emerald-700'
                          : 'text-red-700'
                      }`}
                    >
                      {result.sipTelemetry.agentRtpPort ?? 'none'} (
                      {result.sipTelemetry.agentRtpPortInRange ? 'PASS' : 'FAIL'})
                    </span>
                  </div>
                  <div className="px-4 py-2 flex justify-between gap-4">
                    <span className="text-slate-500">RTP packets (sent / received)</span>
                    <span className="font-mono tabular-nums text-slate-900">
                      {result.sipTelemetry.packetsSent} / {result.sipTelemetry.packetsReceived}
                    </span>
                  </div>
                  <div className="px-4 py-2 flex justify-between gap-4">
                    <span className="text-slate-500">Stayed up until hangup</span>
                    <span
                      className={`font-medium ${
                        result.sipTelemetry.stayedUpUntilHangup
                          ? 'text-emerald-700'
                          : 'text-red-700'
                      }`}
                    >
                      {result.sipTelemetry.stayedUpUntilHangup ? 'yes' : 'no'}
                    </span>
                  </div>
                </div>
              </section>
            )}

            {/* Exotel Event Shapes */}
            {result.exotelEvents && result.exotelEvents.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  Exotel Event Shapes (Sent / Received)
                </h3>
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                  {result.exotelEvents.map((ev, idx) => (
                    <div key={idx} className="px-4 py-2.5 text-xs space-y-0.5">
                      <div className="font-mono font-medium text-slate-800">
                        {ev.direction.toUpperCase()} {ev.event}
                      </div>
                      <pre className="font-mono text-[11px] text-slate-600 whitespace-pre-wrap break-all">
                        {ev.sampleJson}
                      </pre>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* WhatsApp Trace */}
            {result.whatsappLogs.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  WhatsApp Log (mocked-whatsapp-db)
                </h3>
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                  {result.whatsappLogs.map((w) => (
                    <div key={w.id} className="px-4 py-2.5 text-xs">
                      <div className="font-mono text-slate-500">
                        {w.type} · {w.status} · {w.phone}
                      </div>
                      <div className="text-slate-800 mt-0.5">{w.templateText}</div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
