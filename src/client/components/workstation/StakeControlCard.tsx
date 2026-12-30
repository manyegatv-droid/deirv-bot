import { useState } from 'react';
import type { EngineSnapshot, StakeMode, TradingMode } from '../../../shared/types';
import { safeFetchJson } from '../../config';
import { fmtDateTime, fmtNum } from './format';

interface StakeControlCardProps {
  snapshot: EngineSnapshot | null;
  activeMode: TradingMode;
  authToken: string | null;
  liveTestKey: string;
  onSaved?: (msg: string) => void;
}

interface StakeSlotEditorProps {
  mode: TradingMode;
  snapshot: EngineSnapshot | null;
  authToken: string | null;
  liveTestKey: string;
  isActive: boolean;
  onSaved?: (msg: string) => void;
}

function StakeSlotEditor({
  mode,
  snapshot,
  authToken,
  liveTestKey,
  isActive,
  onSaved,
}: StakeSlotEditorProps) {
  const account = snapshot?.accounts?.[mode] ?? null;
  const risk = account?.risk ?? null;
  const currency = account?.currency || 'USD';
  const savedMode: StakeMode = risk?.stakeMode === 'manual' ? 'manual' : 'auto_pct';
  const savedManual = risk?.manualStake ?? null;
  const effectiveStake = risk?.plannedStake ?? 0;
  const minStake = risk?.minSymbolStake ?? null;
  const maxStake = risk?.maxSymbolStake ?? null;
  const dailyRemaining = risk?.dailyRemainingBudget ?? null;
  const weeklyRemaining = risk?.weeklyRemainingBudget ?? null;
  const hasOpenContract = Boolean(account?.openContract && !account.openContract.isSold);
  const auditLog = (account?.stakeAuditLog ?? []).slice(0, 5);
  const liveLocked = mode === 'live' && !snapshot?.liveAllowedByEnv;

  const [selectedMode, setSelectedMode] = useState<StakeMode>(savedMode);
  const [inputValue, setInputValue] = useState<string>(
    savedManual !== null ? String(savedManual) : ''
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const label = mode === 'live' ? 'LIVE' : 'DEMO';

  const handleSave = async () => {
    setFeedback(null);
    let numericStake: number | null = null;
    if (selectedMode === 'manual') {
      const trimmed = inputValue.trim();
      if (!trimmed || !/^\d+(\.\d+)?$/.test(trimmed)) {
        setFeedback({
          ok: false,
          text: 'Enter a valid positive number (up to 2 decimal places). Value was not modified.',
        });
        return;
      }
      numericStake = Number(trimmed);
      if (!Number.isFinite(numericStake) || numericStake <= 0) {
        setFeedback({ ok: false, text: 'Stake must be greater than 0.' });
        return;
      }
    }

    setSaving(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      if (liveTestKey.trim()) headers['X-Live-Test-Key'] = liveTestKey.trim();

      const res = await safeFetchJson<{
        ok?: boolean;
        message?: string;
        error?: string;
        reasons?: string[];
      }>('/api/settings/stake', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          mode,
          stakeMode: selectedMode,
          stake: selectedMode === 'manual' ? numericStake : null,
        }),
      });

      if (res.ok && res.data?.ok) {
        const msg = res.data.message || `${label} stake saved.`;
        setFeedback({ ok: true, text: msg });
        onSaved?.(msg);
      } else {
        const reasonList = Array.isArray(res.data?.reasons) && res.data!.reasons.length > 0
          ? res.data!.reasons.join(' ')
          : null;
        const msg = reasonList || res.data?.message || res.error || 'Stake rejected by server validation.';
        setFeedback({ ok: false, text: msg });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className={`bg-[#0A0E14] border rounded-md p-4 space-y-3 text-xs ${
        isActive
          ? mode === 'live'
            ? 'border-rose-500/40'
            : 'border-sky-500/40'
          : 'border-slate-800/90'
      }`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
        <div>
          <span
            className={`font-display font-semibold text-sm ${
              mode === 'live' ? 'text-rose-300' : 'text-sky-300'
            }`}
          >
            {label} Stake
          </span>
          <span className="ml-2 text-[11px] font-mono-data text-slate-500">
            {isActive ? 'Active View' : 'Isolated Slot'}
          </span>
        </div>
        <div className="text-right font-mono-data">
          <div className="text-slate-100 font-semibold">
            {effectiveStake > 0 ? `${fmtNum(effectiveStake)} ${currency}` : '—'}
          </div>
          <div className="text-[10px] text-slate-400">
            {savedMode === 'manual' ? 'Manual Exact' : 'Auto 0.25%'}
          </div>
        </div>
      </div>

      {/* Mode toggle */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setSelectedMode('manual')}
          className={`px-2.5 py-1 rounded border text-[11px] font-medium transition-colors ${
            selectedMode === 'manual'
              ? 'border-sky-500/60 bg-sky-950/50 text-sky-200'
              : 'border-slate-700 bg-[#0F141D] text-slate-400 hover:text-slate-200'
          }`}
        >
          Custom Exact Stake
        </button>
        <button
          type="button"
          onClick={() => setSelectedMode('auto_pct')}
          className={`px-2.5 py-1 rounded border text-[11px] font-medium transition-colors ${
            selectedMode === 'auto_pct'
              ? 'border-sky-500/60 bg-sky-950/50 text-sky-200'
              : 'border-slate-700 bg-[#0F141D] text-slate-400 hover:text-slate-200'
          }`}
        >
          Auto Risk % (0.25%)
        </button>
      </div>

      {selectedMode === 'manual' && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor={`stake-input-${mode}`}>
            {label} Stake Amount
          </label>
          <input
            id={`stake-input-${mode}`}
            type="text"
            inputMode="decimal"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            placeholder={`e.g. ${minStake !== null ? Math.max(1, minStake).toFixed(2) : '1.00'}`}
            disabled={liveLocked}
            className="bg-[#0F141D] border border-slate-700 rounded px-3 py-1.5 font-mono-data text-slate-100 w-36 focus:outline-none focus:border-sky-500 disabled:opacity-40"
          />
          <span className="font-mono-data text-slate-400">{currency}</span>
        </div>
      )}

      {/* Live validation bounds */}
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] font-mono-data text-slate-400 pt-1">
        <div>
          Deriv min / max:{' '}
          <span className="text-slate-200">
            {minStake !== null ? fmtNum(minStake) : '—'} / {maxStake !== null ? fmtNum(maxStake) : '—'}
          </span>
        </div>
        <div>
          Balance:{' '}
          <span className="text-slate-200">
            {account?.authorized ? `${fmtNum(account.balance)} ${currency}` : 'Unverified'}
          </span>
        </div>
        <div>
          Daily budget left:{' '}
          <span className="text-slate-200">
            {dailyRemaining !== null && dailyRemaining > 0 ? `${fmtNum(dailyRemaining)} ${currency}` : '—'}
          </span>
        </div>
        <div>
          Weekly budget left:{' '}
          <span className="text-slate-200">
            {weeklyRemaining !== null && weeklyRemaining > 0 ? `${fmtNum(weeklyRemaining)} ${currency}` : '—'}
          </span>
        </div>
      </div>

      {hasOpenContract && (
        <div className="text-[11px] text-amber-300 border-l-2 border-amber-500/70 pl-2">
          An open {label} contract exists. Any saved stake applies to NEW trades only.
        </div>
      )}

      {liveLocked && (
        <div className="text-[11px] text-rose-400">
          LIVE stake editing is locked server-side while ALLOW_LIVE_TRADING=false.
        </div>
      )}

      {feedback && (
        <div
          className={`text-[11px] px-2.5 py-2 rounded border ${
            feedback.ok
              ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-300'
              : 'border-rose-500/40 bg-rose-950/30 text-rose-300'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="text-[10px] text-slate-500">
          Invalid amounts are rejected verbatim (never rounded or clamped).
        </span>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving || liveLocked}
          className="px-3 py-1.5 bg-sky-600 hover:bg-sky-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed text-white rounded text-xs font-semibold whitespace-nowrap"
        >
          {saving ? 'Validating...' : `Save ${label} Stake`}
        </button>
      </div>

      {auditLog.length > 0 && (
        <div className="pt-2 border-t border-slate-800/80 space-y-1">
          <div className="text-[10px] uppercase tracking-wider text-slate-500">
            Recent {label} Stake Audit Log
          </div>
          {auditLog.map((entry) => (
            <div
              key={entry.id}
              className="flex items-center justify-between gap-2 text-[10px] font-mono-data text-slate-400"
            >
              <span className="truncate">
                {entry.previousStakeMode === 'manual' ? fmtNum(entry.previousManualStake) : 'auto'} →{' '}
                <span className="text-slate-200">
                  {entry.nextStakeMode === 'manual' ? fmtNum(entry.nextManualStake) : 'auto'} {entry.currency}
                </span>
              </span>
              <span className="shrink-0 text-slate-500">{fmtDateTime(entry.timestamp)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function StakeControlCard({
  snapshot,
  activeMode,
  authToken,
  liveTestKey,
  onSaved,
}: StakeControlCardProps) {
  return (
    <section className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-4">
      <div>
        <h3 className="font-display text-sm font-semibold text-slate-100">
          Manual Stake Control (Separate DEMO &amp; LIVE)
        </h3>
        <p className="text-xs text-slate-400 mt-0.5">
          Set an exact stake for new Accumulator trades per account mode. Validated against Deriv min/max stake, available balance, and daily/weekly risk caps. Never modifies an open contract. Persisted across restarts.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <StakeSlotEditor
          key={`demo-${snapshot?.accounts?.demo?.risk?.stakeUpdatedAt ?? 0}`}
          mode="demo"
          snapshot={snapshot}
          authToken={authToken}
          liveTestKey={liveTestKey}
          isActive={activeMode === 'demo'}
          onSaved={onSaved}
        />
        <StakeSlotEditor
          key={`live-${snapshot?.accounts?.live?.risk?.stakeUpdatedAt ?? 0}`}
          mode="live"
          snapshot={snapshot}
          authToken={authToken}
          liveTestKey={liveTestKey}
          isActive={activeMode === 'live'}
          onSaved={onSaved}
        />
      </div>
    </section>
  );
}
