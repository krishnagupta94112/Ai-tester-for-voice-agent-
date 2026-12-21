import type {
  AppMeta,
  FailureItem,
  RecurringBug,
  RunMode,
  RunnerStateSnapshot,
  RunSummary,
  ScenarioCard,
  ScenarioRunResult,
  SipIceMode,
  TargetKey,
  TestCategory,
} from './types';

let memoryToken = '';

export function setAuthToken(token: string): void {
  memoryToken = token;
}

export function getAuthToken(): string {
  return memoryToken;
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };
  if (memoryToken) {
    headers.Authorization = `Bearer ${memoryToken}`;
  }
  const resp = await fetch(url, { ...init, headers });
  if (!resp.ok) {
    let message = `Request failed (${resp.status})`;
    try {
      const json = (await resp.json()) as { error?: string };
      if (json.error) message = json.error;
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(message);
  }
  return resp.json() as Promise<T>;
}

export async function fetchAuthStatus(): Promise<{
  passcodeSource: 'env' | 'claimed' | 'none';
  needsSetup: boolean;
  geminiConfigured: boolean;
}> {
  return apiFetch('/api/auth/status');
}

export async function setupPasscode(passcode: string): Promise<{ token: string }> {
  return apiFetch('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ passcode }),
  });
}

export async function loginPasscode(passcode: string): Promise<{ token: string }> {
  return apiFetch('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ passcode }),
  });
}

export async function logout(): Promise<void> {
  await apiFetch('/api/auth/logout', { method: 'POST' });
  memoryToken = '';
}

export async function fetchMeta(): Promise<AppMeta> {
  return apiFetch('/api/meta');
}

export async function fetchState(): Promise<RunnerStateSnapshot> {
  return apiFetch('/api/state');
}

export async function startRun(payload: {
  mode: RunMode;
  targetKey: TargetKey;
  sipIceMode?: SipIceMode;
  categories: TestCategory[];
  generatedPerRound: number;
  scenarioIds?: number[];
}): Promise<{ runId: string; state: RunnerStateSnapshot }> {
  return apiFetch('/api/runner/start', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function stopRun(): Promise<{ state: RunnerStateSnapshot }> {
  return apiFetch('/api/runner/stop', { method: 'POST' });
}

export async function cleanTestData(): Promise<{
  deletedCount: number;
  deletedIds: string[];
  remoteCleanupStatus: string;
}> {
  return apiFetch('/api/test-data/clean', { method: 'POST' });
}

export async function fetchRuns(): Promise<{ runs: RunSummary[] }> {
  return apiFetch('/api/runs');
}

export async function fetchRunDetails(runId: string): Promise<{
  run: RunSummary;
  results: ScenarioRunResult[];
}> {
  return apiFetch(`/api/runs/${encodeURIComponent(runId)}`);
}

export async function fetchFailures(params?: {
  category?: string;
  severity?: string;
  runId?: string;
}): Promise<{ failures: FailureItem[] }> {
  const sp = new URLSearchParams();
  if (params?.category) sp.set('category', params.category);
  if (params?.severity) sp.set('severity', params.severity);
  if (params?.runId) sp.set('runId', params.runId);
  const qs = sp.toString();
  return apiFetch(`/api/failures${qs ? `?${qs}` : ''}`);
}

export async function fetchRecurringBugs(): Promise<{ bugs: RecurringBug[] }> {
  return apiFetch('/api/bugs/recurring');
}

export async function fetchScenarioResult(resultId: number): Promise<{ result: ScenarioRunResult }> {
  return apiFetch(`/api/results/${resultId}`);
}

export async function fetchScenarios(previewGenerated = 6, seed?: number): Promise<{
  fixed: ScenarioCard[];
  generated: ScenarioCard[];
}> {
  const sp = new URLSearchParams({ previewGenerated: String(previewGenerated) });
  if (seed !== undefined) sp.set('seed', String(seed));
  return apiFetch(`/api/scenarios?${sp.toString()}`);
}

export async function downloadAuthenticatedFile(url: string, filename: string): Promise<void> {
  const resp = await fetch(url, {
    headers: memoryToken ? { Authorization: `Bearer ${memoryToken}` } : {},
  });
  if (!resp.ok) {
    throw new Error(`Download failed (${resp.status})`);
  }
  const blob = await resp.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objUrl);
}

export async function fetchCallAudioObjectUrl(resultId: number): Promise<string> {
  const resp = await fetch(`/api/results/${resultId}/audio`, {
    headers: memoryToken ? { Authorization: `Bearer ${memoryToken}` } : {},
  });
  if (!resp.ok) {
    throw new Error(`Call audio unavailable (${resp.status})`);
  }
  const blob = await resp.blob();
  return URL.createObjectURL(blob);
}
