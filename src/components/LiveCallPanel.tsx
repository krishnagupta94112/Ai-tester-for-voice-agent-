import React, { useEffect, useState } from 'react';
import { AlertTriangle, Radio } from 'lucide-react';
import { CATEGORY_LABELS, formatDuration, type LiveCallState } from '../types';

interface LiveCallPanelProps {
  liveCall: LiveCallState | null;
}

const FIELD_ROWS: Array<{ key: keyof LiveCallState['extractedFields']; label: string }> = [
  { key: 'name', label: 'Name' },
  { key: 'age', label: 'Age' },
  { key: 'phone', label: 'Phone' },
  { key: 'doctor', label: 'Doctor' },
  { key: 'date', label: 'Date' },
  { key: 'time', label: 'Time' },
];

export function LiveCallPanel({ liveCall }: LiveCallPanelProps) {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!liveCall) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [liveCall]);

  if (!liveCall) {
    return (
      <section className="bg-white border border-slate-200 rounded-xl p-5 flex items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Live Call View</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            No call active. When a test runs, turns stream here live alongside extracted fields and
            mid-call judge flags.
          </p>
        </div>
        <span className="text-xs font-mono text-slate-400 whitespace-nowrap">Idle</span>
      </section>
    );
  }

  // Keep ticking elapsed timer smoothly between SSE updates
  const elapsedMs = Math.max(liveCall.elapsedMs, Date.now() - new Date(liveCall.startedAt).getTime());
  void tick;

  const flagsByTurn = new Map<number, LiveCallState['midCallFlags']>();
  for (const flag of liveCall.midCallFlags) {
    const arr = flagsByTurn.get(flag.turn) || [];
    arr.push(flag);
    flagsByTurn.set(flag.turn, arr);
  }

  return (
    <section
      className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      aria-label="Live call view"
    >
      <div className="px-6 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Radio className="w-4 h-4 text-blue-600 animate-pulse shrink-0" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900 truncate">
              Live Call · {liveCall.scenarioCode} — {liveCall.scenarioTitle}
            </h3>
            <p className="text-xs text-slate-500">
              {liveCall.targetLabel} · {CATEGORY_LABELS[liveCall.category]} · Phase: {liveCall.phase}
            </p>
          </div>
        </div>
        <div className="text-xs font-mono tabular-nums text-slate-700 whitespace-nowrap">
          {formatDuration(elapsedMs)} · {liveCall.midCallFlags.length} flag
          {liveCall.midCallFlags.length === 1 ? '' : 's'}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-100">
        {/* Live turn-by-turn transcript */}
        <div className="lg:col-span-8 max-h-80 overflow-y-auto divide-y divide-slate-100">
          {liveCall.transcript.length === 0 ? (
            <div className="px-6 py-8 text-xs text-slate-500">
              Connecting to <span className="font-mono">{liveCall.targetUrl}</span>…
            </div>
          ) : (
            liveCall.transcript.map((turn) => {
              const turnFlags = flagsByTurn.get(turn.turn) || [];
              return (
                <div
                  key={turn.turn}
                  className={`px-6 py-3 text-sm ${turnFlags.length > 0 ? 'bg-red-50/50' : ''}`}
                >
                  <div className="flex gap-4">
                    <div className="w-20 shrink-0 text-xs font-mono text-slate-500 tabular-nums">
                      Turn {turn.turn}
                      <div className="text-[11px] capitalize text-slate-400">{turn.speaker}</div>
                    </div>
                    <div className="min-w-0 flex-1 text-slate-800 leading-relaxed">
                      {turn.text}
                      {turn.gapBeforeMs !== undefined && turn.gapBeforeMs > 0 && (
                        <span className="ml-2 text-[11px] font-mono text-slate-400 tabular-nums">
                          (+{turn.gapBeforeMs}ms)
                        </span>
                      )}
                      {turnFlags.map((f, idx) => (
                        <div
                          key={idx}
                          className="mt-1.5 flex items-start gap-1.5 text-xs text-red-800 font-medium"
                        >
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>
                            {f.severity}: {f.message}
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

        {/* Agent state strip */}
        <aside className="lg:col-span-4 p-5 bg-slate-50/60 space-y-4">
          <div>
            <h4 className="text-xs font-semibold text-slate-900">Agent State Strip</h4>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Fields captured from caller turns so far.
            </p>
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
            {FIELD_ROWS.map((row) => {
              const val = liveCall.extractedFields[row.key];
              return (
                <div key={row.key}>
                  <dt className="text-slate-500">{row.label}</dt>
                  <dd
                    className={`font-mono mt-0.5 truncate ${
                      val ? 'text-slate-900 font-medium' : 'text-slate-400'
                    }`}
                  >
                    {val || '—'}
                  </dd>
                </div>
              );
            })}
          </dl>
          {liveCall.directorScript && (
            <div className="border-t border-slate-200 pt-3 space-y-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-semibold text-slate-900">Director Script</h4>
                <span className="font-mono text-slate-500 truncate">
                  {liveCall.directorScript.scriptId}
                </span>
              </div>
              <div className="text-slate-600 space-y-0.5">
                <div>
                  <span className="text-slate-500">Persona:</span>{' '}
                  {liveCall.directorScript.personaFacts.name},{' '}
                  {liveCall.directorScript.personaFacts.age} ·{' '}
                  <span className="font-mono">{liveCall.directorScript.personaFacts.phone}</span>
                </div>
                <div>
                  <span className="text-slate-500">Target:</span>{' '}
                  {liveCall.directorScript.personaFacts.departmentOrDoctor} ·{' '}
                  {liveCall.directorScript.personaFacts.dateLabel}{' '}
                  {liveCall.directorScript.personaFacts.timeLabel}
                </div>
              </div>
              <ol className="list-decimal list-inside space-y-1 text-slate-600 leading-snug">
                {liveCall.directorScript.beats.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ol>
            </div>
          )}
          {liveCall.sipTelemetry && (
            <div className="border-t border-slate-200 pt-3 space-y-2 text-[11px]">
              <h4 className="font-semibold text-slate-900">SIP Telemetry</h4>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
                <div>
                  <dt className="text-slate-500">Local SIP port</dt>
                  <dd className="font-mono text-slate-900 tabular-nums">
                    {liveCall.sipTelemetry.localSipPort ?? '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Local RTP port</dt>
                  <dd className="font-mono text-slate-900 tabular-nums">
                    {liveCall.sipTelemetry.localRtpPort ?? '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Agent RTP port</dt>
                  <dd className="font-mono text-slate-900 tabular-nums">
                    {liveCall.sipTelemetry.agentRtpPort ?? '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">RTP tx / rx</dt>
                  <dd className="font-mono text-slate-900 tabular-nums">
                    {liveCall.sipTelemetry.packetsSent} / {liveCall.sipTelemetry.packetsReceived}
                  </dd>
                </div>
              </dl>
            </div>
          )}
          {liveCall.targetKey === 'exotel' && (
            <p className="text-[11px] text-slate-500 border-t border-slate-200 pt-3">
              Exotel simulation: proves the <span className="font-mono">/ws/exotel</span> handler
              path with zero credits. Does not prove the real phone-number → Exotel leg.
            </p>
          )}
        </aside>
      </div>
    </section>
  );
}
