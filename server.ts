import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  ALL_CATEGORIES,
  ALLOWED_TARGETS,
  DEMO_HOSPITAL,
  FREE_TIER_LIMIT_NOTES,
  getRoleKeyStatus,
  HARNESS_MODELS,
  isSipCallerConfigured,
  resolveAllowedTarget,
  SMOKE_SCENARIO_IDS,
} from './harness/config';
import {
  claimInitialPasscode,
  createSessionToken,
  getDb,
  getLiveSessionQuotaStatus,
  getRecurringBugs,
  getRunById,
  getScenarioResultById,
  getTrackedTestRecords,
  hasClaimedPasscode,
  listAllResultsForExport,
  listFailures,
  listResultsByRun,
  listRuns,
  revokeSessionToken,
  verifySessionToken,
  verifyStoredPasscode,
} from './harness/db';
import { isGeminiConfigured } from './harness/gemini';
import { pruneOldCallAudio } from './harness/audio';
import {
  buildMorningFindingsMarkdown,
  buildMorningTranscriptsMarkdown,
  formatTranscriptMarkdown,
  REPORTS_ROOT,
  resolveSafeReportPath,
} from './harness/reporter';
import { harnessRunner } from './harness/runner';
import { buildFixedScenarios, generateRandomScenario } from './harness/scenarios';
import type { RunMode, TargetKey, TestCategory } from './harness/types';

// Initialize SQLite database eagerly on boot and prune call audio older than 7 days
getDb();
pruneOldCallAudio(REPORTS_ROOT);
// Auto-resume continuous testing if it was left ON prior to a crash or restart
harnessRunner.resumeIfWasOn();

const app = express();
const PORT = Number(process.env.PORT || 3000);
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

function getEnvPasscode(): string {
  return process.env.HARNESS_PASSCODE?.trim() || '';
}

function timingSafeMatch(a: string, b: string): boolean {
  const h1 = crypto.createHash('sha256').update(a).digest();
  const h2 = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(h1, h2);
}

function extractBearer(req: Request): string {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearer(req);
  if (!token || !verifySessionToken(token)) {
    res.status(401).json({ error: 'Authentication required. Please unlock the panel with your passcode.' });
    return;
  }
  next();
}

// ---------- Auth Routes ----------

app.get('/api/auth/status', (_req, res) => {
  const envPass = getEnvPasscode();
  const claimed = hasClaimedPasscode();
  res.json({
    passcodeSource: envPass ? 'env' : claimed ? 'claimed' : 'none',
    needsSetup: !envPass && !claimed,
    geminiConfigured: isGeminiConfigured(),
  });
});

app.post('/api/auth/setup', (req, res) => {
  if (getEnvPasscode()) {
    res.status(403).json({ error: 'HARNESS_PASSCODE is configured in the environment. Use login instead.' });
    return;
  }
  if (hasClaimedPasscode()) {
    res.status(403).json({ error: 'Admin passcode has already been claimed.' });
    return;
  }
  const passcode = String(req.body?.passcode || '').trim();
  if (passcode.length < 6) {
    res.status(400).json({ error: 'Passcode must be at least 6 characters.' });
    return;
  }
  const ok = claimInitialPasscode(passcode);
  if (!ok) {
    res.status(409).json({ error: 'Passcode was already set. Please sign in.' });
    return;
  }
  const token = createSessionToken(24);
  res.status(201).json({ token, passcodeSource: 'claimed' });
});

app.post('/api/auth/login', (req, res) => {
  const passcode = String(req.body?.passcode || '').trim();
  if (!passcode) {
    res.status(400).json({ error: 'Enter your passcode.' });
    return;
  }
  const envPass = getEnvPasscode();
  const valid = envPass ? timingSafeMatch(passcode, envPass) : verifyStoredPasscode(passcode);
  if (!valid) {
    res.status(401).json({ error: 'Incorrect passcode.' });
    return;
  }
  const token = createSessionToken(24);
  res.json({ token, passcodeSource: envPass ? 'env' : 'claimed' });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  revokeSessionToken(extractBearer(req));
  res.json({ ok: true });
});

// ---------- Protected Meta & Live State ----------

app.get('/api/meta', requireAuth, (_req, res) => {
  const targets = (Object.keys(ALLOWED_TARGETS) as TargetKey[]).map((key) => {
    const cfg = ALLOWED_TARGETS[key];
    const configured = key === 'sip' ? isSipCallerConfigured() : Boolean(cfg.url);
    return {
      key,
      label: cfg.label,
      url: cfg.url,
      configured,
      isSimulationOnly: cfg.isSimulationOnly,
      description:
        key === 'sip' && !configured
          ? 'Set SIP_CALLER_PASSWORD in .env for krishnagupta941127@sip.linphone.org to enable live SIP calls.'
          : cfg.description,
    };
  });
  res.json({
    targets,
    categories: ALL_CATEGORIES,
    smokeScenarioIds: SMOKE_SCENARIO_IDS,
    demoHospital: DEMO_HOSPITAL,
    models: HARNESS_MODELS,
    freeTierLimits: FREE_TIER_LIMIT_NOTES,
    geminiConfigured: isGeminiConfigured(),
    roleKeys: getRoleKeyStatus(),
    liveSessionQuota: getLiveSessionQuotaStatus(),
    sipCallerConfigured: isSipCallerConfigured(),
  });
});

app.get('/api/state', requireAuth, (_req, res) => {
  res.json(harnessRunner.getSnapshot());
});

// SSE live stream protected by Bearer auth header
app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  sendEvent('state', harnessRunner.getSnapshot());

  const onState = (snapshot: unknown) => sendEvent('state', snapshot);
  const onLiveCall = (live: unknown) => sendEvent('live-call', live);
  const onResult = (result: unknown) => sendEvent('result', result);
  const onFinished = (summary: unknown) => sendEvent('run-finished', summary);

  harnessRunner.on('state', onState);
  harnessRunner.on('live-call', onLiveCall);
  harnessRunner.on('result', onResult);
  harnessRunner.on('run-finished', onFinished);

  const heartbeat = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 15_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    harnessRunner.off('state', onState);
    harnessRunner.off('live-call', onLiveCall);
    harnessRunner.off('result', onResult);
    harnessRunner.off('run-finished', onFinished);
  });
});

// ---------- Runner Controls ----------

app.post('/api/runner/start', requireAuth, (req, res) => {
  try {
    const modeRaw = String(req.body?.mode || 'one-round');
    const validModes: RunMode[] = ['continuous', 'one-round', 'smoke', 'scenarios', 'category'];
    if (!validModes.includes(modeRaw as RunMode)) {
      res.status(400).json({ error: `Invalid mode "${modeRaw}".` });
      return;
    }
    const targetKey = String(req.body?.targetKey || 'voice') as TargetKey;
    const sipIceMode = req.body?.sipIceMode === 'plain' ? 'plain' : 'ice';
    resolveAllowedTarget(targetKey, { exotelSimulationMode: true });

    const categoriesInput = Array.isArray(req.body?.categories)
      ? req.body.categories.filter((c: unknown): c is TestCategory =>
          ALL_CATEGORIES.includes(c as TestCategory)
        )
      : [...ALL_CATEGORIES];

    const generatedPerRound = Number.isFinite(Number(req.body?.generatedPerRound))
      ? Math.max(0, Math.min(Number(req.body.generatedPerRound), 100))
      : 20;

    const scenarioIds = Array.isArray(req.body?.scenarioIds)
      ? req.body.scenarioIds.map(Number).filter((n: number) => Number.isFinite(n) && n > 0)
      : undefined;

    const { runId, snapshot } = harnessRunner.start({
      mode: modeRaw as RunMode,
      targetKey,
      sipIceMode,
      categories: categoriesInput.length > 0 ? categoriesInput : [...ALL_CATEGORIES],
      generatedPerRound,
      scenarioIds,
    });
    res.status(202).json({ runId, state: snapshot });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/runner/stop', requireAuth, (_req, res) => {
  const snapshot = harnessRunner.requestStop();
  res.json({ state: snapshot });
});

app.get('/api/test-data', requireAuth, (_req, res) => {
  const records = getTrackedTestRecords();
  res.json({ count: records.length, records });
});

app.post('/api/test-data/clean', requireAuth, async (_req, res) => {
  try {
    const result = await harnessRunner.cleanTestData();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------- Scenarios, Runs, Failures, Bugs, Transcripts ----------

app.get('/api/scenarios', requireAuth, (req, res) => {
  const previewCount = Math.min(Math.max(Number(req.query.previewGenerated || 5), 0), 25);
  const seed = Number(req.query.seed || Date.now());
  const fixed = buildFixedScenarios();
  const generated = Array.from({ length: previewCount }, (_, i) =>
    generateRandomScenario(i + 1, { seed: seed + i * 313, roundNumber: 1 })
  );
  res.json({ fixed, generated });
});

app.get('/api/runs', requireAuth, (_req, res) => {
  res.json({ runs: listRuns(60) });
});

app.get('/api/runs/:runId', requireAuth, (req, res) => {
  const run = getRunById(String(req.params.runId));
  if (!run) {
    res.status(404).json({ error: 'Run not found.' });
    return;
  }
  const results = listResultsByRun(run.runId);
  res.json({ run, results });
});

app.get('/api/runs/:runId/report', requireAuth, (req, res) => {
  const run = getRunById(String(req.params.runId));
  if (!run || !run.reportDir) {
    res.status(404).json({ error: 'Report not available for this run.' });
    return;
  }
  const fmt = req.query.format === 'json' ? 'report.json' : 'report.md';
  const relDir = path.basename(run.reportDir);
  const safePath = resolveSafeReportPath(path.join(relDir, fmt));
  if (!safePath || !fs.existsSync(safePath)) {
    res.status(404).json({ error: 'Report file not found.' });
    return;
  }
  res.setHeader(
    'Content-Type',
    fmt.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${run.runId}-${fmt}"`);
  fs.createReadStream(safePath).pipe(res);
});

app.get('/api/failures', requireAuth, (req, res) => {
  const category = req.query.category ? String(req.query.category) : undefined;
  const severity = req.query.severity ? String(req.query.severity) : undefined;
  const runId = req.query.runId ? String(req.query.runId) : undefined;
  res.json({ failures: listFailures({ category, severity, runId, limit: 300 }) });
});

app.get('/api/bugs/recurring', requireAuth, (_req, res) => {
  res.json({ bugs: getRecurringBugs() });
});

app.get('/api/export/transcripts', requireAuth, (req, res) => {
  const runId = req.query.runId ? String(req.query.runId).trim() : '';
  if (runId && !getRunById(runId)) {
    res.status(404).json({ error: 'Run not found.' });
    return;
  }
  const results = listAllResultsForExport(runId || undefined);
  const scopeLabel = runId || 'All runs';
  const filename = runId ? `${runId}-transcripts.md` : 'dociscan-all-transcripts.md';
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buildMorningTranscriptsMarkdown(results, scopeLabel));
});

app.get('/api/export/findings', requireAuth, (req, res) => {
  const runId = req.query.runId ? String(req.query.runId).trim() : '';
  if (runId && !getRunById(runId)) {
    res.status(404).json({ error: 'Run not found.' });
    return;
  }
  const results = listAllResultsForExport(runId || undefined);
  const scopeLabel = runId || 'All runs';
  const filename = runId ? `${runId}-findings.md` : 'dociscan-all-findings.md';
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buildMorningFindingsMarkdown(results, scopeLabel));
});

app.get('/api/results/:resultId', requireAuth, (req, res) => {
  const id = Number(req.params.resultId);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid result ID.' });
    return;
  }
  const result = getScenarioResultById(id);
  if (!result) {
    res.status(404).json({ error: 'Scenario result not found.' });
    return;
  }
  if (req.query.format === 'md') {
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.runId}-${result.scenarioCode}.md"`
    );
    res.send(formatTranscriptMarkdown(result));
    return;
  }
  res.json({ result });
});

app.get('/api/results/:resultId/audio', requireAuth, (req, res) => {
  const id = Number(req.params.resultId);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid result ID.' });
    return;
  }
  const result = getScenarioResultById(id);
  if (!result || !result.audioRelativePath) {
    res.status(404).json({ error: 'Call audio not available (missing or expired after 7 days).' });
    return;
  }
  const safePath = resolveSafeReportPath(result.audioRelativePath);
  if (!safePath || !fs.existsSync(safePath)) {
    res.status(404).json({ error: 'Call audio file expired or not found.' });
    return;
  }
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(safePath).pipe(res);
});

// Unknown API routes return clean JSON 404
app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

// Global error handler
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[server] Error:', err.message);
  res.status(500).json({ error: 'Internal server error.' });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve('dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[dociscan-qa] Server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[dociscan-qa] Failed to start server:', err);
  process.exit(1);
});
