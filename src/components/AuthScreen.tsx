import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { loginPasscode, setAuthToken, setupPasscode } from '../api';

interface AuthScreenProps {
  needsSetup: boolean;
  passcodeSource: 'env' | 'claimed' | 'none';
  onAuthenticated: () => void;
}

export function AuthScreen({ needsSetup, passcodeSource, onAuthenticated }: AuthScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');

    const trimmed = passcode.trim();
    if (!trimmed) {
      setError('Enter a passcode to continue.');
      return;
    }
    if (needsSetup && trimmed.length < 6) {
      setError('Passcode must be at least 6 characters.');
      return;
    }
    if (needsSetup && trimmed !== confirmPasscode.trim()) {
      setError('Passcodes do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const resp = needsSetup ? await setupPasscode(trimmed) : await loginPasscode(trimmed);
      setAuthToken(resp.token);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to authenticate.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-9 h-9 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
            <Lock className="w-4 h-4" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-slate-900">
              Dociscan QA Harness
            </h1>
            <p className="text-xs text-slate-500">
              {needsSetup
                ? 'First-run setup · Claim panel passcode'
                : passcodeSource === 'env'
                  ? 'Protected by HARNESS_PASSCODE'
                  : 'Enter your saved admin passcode'}
            </p>
          </div>
        </div>

        <p className="text-sm text-slate-600 mb-6 leading-relaxed">
          {needsSetup
            ? 'No HARNESS_PASSCODE environment variable is set yet. Create an admin passcode below to lock this test harness panel. You can override it anytime via HARNESS_PASSCODE in Settings > Secrets.'
            : 'Unlock the standalone test runner to start voice simulations, inspect transcripts, review recurring bugs, and clean tracked test data.'}
        </p>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="harness-passcode"
              className="block text-xs font-medium text-slate-700 mb-1.5"
            >
              {needsSetup ? 'Create admin passcode' : 'Admin passcode'}
            </label>
            <input
              id="harness-passcode"
              type="password"
              autoComplete={needsSetup ? 'new-password' : 'current-password'}
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder={needsSetup ? 'Minimum 6 characters' : 'Enter passcode'}
              className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
            />
          </div>

          {needsSetup && (
            <div>
              <label
                htmlFor="harness-passcode-confirm"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                Confirm passcode
              </label>
              <input
                id="harness-passcode-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                placeholder="Re-enter passcode"
                className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
              />
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="px-3.5 py-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 px-4 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            {submitting
              ? needsSetup
                ? 'Saving passcode…'
                : 'Unlocking…'
              : needsSetup
                ? 'Set passcode & open panel'
                : 'Unlock panel'}
          </button>
        </form>

        <p className="mt-6 text-xs text-slate-500 border-t border-slate-100 pt-4">
          Isolated QA environment · Never dials production Exotel numbers · Sessions remain in
          browser memory only.
        </p>
      </div>
    </main>
  );
}
