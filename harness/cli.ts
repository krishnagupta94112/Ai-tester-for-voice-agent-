import 'dotenv/config';
import { ALL_CATEGORIES } from './config';
import { harnessRunner } from './runner';
import type { RunMode, SipIceMode, TargetKey, TestCategory } from './types';

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  let mode: RunMode = 'continuous';
  let targetKey: TargetKey = 'voice';
  let sipIceMode: SipIceMode = 'ice';
  let categories: TestCategory[] = [...ALL_CATEGORIES];
  let scenarioIds: number[] | undefined;
  let generatedPerRound = 20;

  if (args.includes('--smoke')) {
    mode = 'smoke';
  } else if (args.includes('--all')) {
    mode = 'one-round';
    generatedPerRound = 0;
  } else if (args.includes('--continuous')) {
    mode = 'continuous';
  }

  const scIdx = args.indexOf('--scenarios');
  if (scIdx >= 0 && args[scIdx + 1]) {
    mode = 'scenarios';
    scenarioIds = args[scIdx + 1]
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  }

  const catIdx = args.indexOf('--category');
  if (catIdx >= 0 && args[catIdx + 1]) {
    mode = 'category';
    const raw = args[catIdx + 1].trim().toLowerCase();
    const map: Record<string, TestCategory> = {
      core: 'core-booking',
      'core-booking': 'core-booking',
      whatsapp: 'whatsapp',
      calling: 'calling',
      location: 'both-location',
      'both-location': 'both-location',
    };
    const resolved = map[raw];
    if (!resolved) {
      throw new Error(`Unknown category "${raw}". Use core-booking, whatsapp, calling, or both-location.`);
    }
    categories = [resolved];
    generatedPerRound = 0;
  }

  const tgtIdx = args.indexOf('--target');
  if (tgtIdx >= 0 && args[tgtIdx + 1]) {
    const t = args[tgtIdx + 1].trim() as TargetKey;
    if (!['voice', 'demo', 'exotel', 'sip'].includes(t)) {
      throw new Error(`Invalid target "${t}". Use voice, demo, exotel, or sip.`);
    }
    targetKey = t;
  }

  const genIdx = args.indexOf('--generated');
  if (genIdx >= 0 && args[genIdx + 1]) {
    const g = Number(args[genIdx + 1]);
    if (Number.isFinite(g) && g >= 0) generatedPerRound = Math.min(g, 100);
  }

  const iceIdx = args.indexOf('--ice');
  if (iceIdx >= 0 && args[iceIdx + 1]) {
    const raw = args[iceIdx + 1].trim().toLowerCase();
    if (raw !== 'ice' && raw !== 'plain') {
      throw new Error(`Invalid --ice value "${raw}". Use ice or plain.`);
    }
    sipIceMode = raw;
  }

  return { mode, targetKey, sipIceMode, categories, scenarioIds, generatedPerRound };
}

async function main() {
  const opts = parseArgs(process.argv);
  console.log(
    `[dociscan-qa] Starting mode=${opts.mode} target=${opts.targetKey} categories=${opts.categories.join(',')} generated=${opts.generatedPerRound}`
  );

  harnessRunner.on('result', (res) => {
    console.log(
      `  [${res.status}] ${res.scenarioCode} (${res.transportMode}) — ${res.scenarioTitle} | bugs=${res.bugs.length}`
    );
  });

  process.on('SIGINT', () => {
    console.log('\n[dociscan-qa] Stop requested — finishing current scenario...');
    harnessRunner.requestStop();
  });

  harnessRunner.start(opts);
  const summary = await harnessRunner.waitForIdle();
  if (summary) {
    console.log(
      `[dociscan-qa] Finished ${summary.runId}: status=${summary.status} passed=${summary.passed} failed=${summary.failed} errored=${summary.errored} report=${summary.reportDir}`
    );
  }
}

main().catch((err) => {
  console.error('[dociscan-qa] Fatal error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
