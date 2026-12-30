import { Pause, Play, RefreshCw, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import type { EngineSnapshot } from '../../../shared/types';
import { fmtNum, fmtTime } from './format';

interface LiveControlPanelProps {
  snapshot: EngineSnapshot | null;
  liveTestKey: string;
  onLiveTestKeyChange: (val: string) => void;
  liveRiskAck: boolean;
  onLiveRiskAckChange: (val: boolean) => void;
  liveConfirmPhrase: string;
  onLiveConfirmPhraseChange: (val: string) => void;
  onVerifyLive: () => void;
  onReconcileLive: () => void;
  onPreviewLive: () => void;
  previewLoading: boolean;
  onAuthorizeLive: () => Promise<void>;
  onRevokeLive: () => void;
  onStartLive: () => void;
  onPauseLive: () => void;
  onManualRestartLive: () => void;
  onEmergencyStopLive: () => void;
  onEmergencyStopAll: () => void;
}

export function LiveControlPanel({
  snapshot,
  liveTestKey,
  onLiveTestKeyChange,
  liveRiskAck,
  onLiveRiskAckChange,
  liveConfirmPhrase,
  onLiveConfirmPhraseChange,
  onVerifyLive,
  onReconcileLive,
  onPreviewLive,
  previewLoading,
  onAuthorizeLive,
  onRevokeLive,
  onStartLive,
  onPauseLive,
  onManualRestartLive,
  onEmergencyStopLive,
  onEmergencyStopAll,
}: LiveControlPanelProps) {
  const live = snapshot?.accounts?.live ?? null;
  const allowLiveEnv = Boolean(snapshot?.liveAllowedByEnv);
  const currency = live?.currency || 'USD';
  const isVerifiedLive =
    live?.verificationStatus === 'verified_live' &&
    Boolean(live.authorized) &&
    !live.isVirtual;
  const isLiveAuthorized = Boolean(live?.liveAuthorized && live.liveConfirmedAt);
  const isLiveAutoOn = Boolean(live?.automationEnabled);
  const hasEmergency = Boolean(live?.risk?.emergencyShutdown);
  const isUncertain = Boolean(live?.risk?.executionUncertain);
  const phraseMatches = liveConfirmPhrase.trim() === 'ENABLE LIVE TRADING';
  const canAuthorize =
    allowLiveEnv &&
    isVerifiedLive &&
    liveRiskAck &&
    phraseMatches &&
    !hasEmergency &&
    !isUncertain;
  const canStartLive =
    allowLiveEnv &&
    isVerifiedLive &&
    isLiveAuthorized &&
    !isLiveAutoOn &&
    !hasEmergency &&
    !isUncertain &&
    Boolean(live?.connected) &&
    (live?.balance ?? 0) > 0;

  return (
    <section className="bg-[#0F141D] border border-rose-500/35 rounded-md p-5 space-y-4 text-xs">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3">
        <div>
          <h3 className="font-display text-sm font-semibold text-rose-200 inline-flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-rose-400" />
            LIVE Real-Money Control Panel
          </h3>
          <p className="text-[11px] text-slate-400 mt-0.5">
            Real-money trading requires server-side <span className="font-mono-data text-slate-300">ALLOW_LIVE_TRADING=true</span>, verified REAL Deriv account, typed confirmation (<span className="font-mono-data text-slate-300">ENABLE LIVE TRADING</span>), and a separate explicit <strong className="text-slate-200">Start LIVE</strong> action. LIVE automation always resets to OFF on every server restart.
          </p>
        </div>
        <div className="text-[11px] font-mono-data text-right shrink-0">
          <div className={allowLiveEnv ? 'text-amber-300 font-semibold' : 'text-rose-400 font-semibold'}>
            POLICY: {allowLiveEnv ? 'ENABLED' : 'LOCKED (ALLOW_LIVE_TRADING=false)'}
          </div>
          <div className="text-slate-500">
            Token configured: {live?.hasToken ? 'YES (server env)' : 'NO (set DERIV_LIVE_API_TOKEN)'}
          </div>
        </div>
      </div>

      {/* Status Telemetry Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 font-mono-data">
        <div className="bg-[#0A0E14] border border-slate-800/90 rounded p-3">
          <div className="text-[10px] font-sans uppercase tracking-wider text-slate-400">
            LIVE Connection
          </div>
          <div className={`text-sm font-semibold mt-1 capitalize ${live?.connected ? 'text-emerald-400' : 'text-slate-300'}`}>
            {live?.authConnectionStatus ?? 'disconnected'}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5 truncate">
            {live?.verificationStatus.replaceAll('_', ' ') ?? 'unverified'}
          </div>
        </div>

        <div className="bg-[#0A0E14] border border-slate-800/90 rounded p-3">
          <div className="text-[10px] font-sans uppercase tracking-wider text-slate-400">
            REAL Account ID
          </div>
          <div className="text-sm font-semibold text-slate-100 mt-1">
            {live?.loginId || 'Unverified'}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {live?.isVirtual ? 'Rejected (virtual)' : isVerifiedLive ? 'Verified REAL' : 'Not verified'}
          </div>
        </div>

        <div className="bg-[#0A0E14] border border-slate-800/90 rounded p-3">
          <div className="text-[10px] font-sans uppercase tracking-wider text-slate-400">
            LIVE Balance
          </div>
          <div className="text-sm font-semibold text-slate-100 mt-1">
            {isVerifiedLive ? `${fmtNum(live?.balance)} ${currency}` : '—'}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Daily left: {live?.risk?.dailyRemainingBudget !== undefined ? fmtNum(live.risk.dailyRemainingBudget) : '—'}
          </div>
        </div>

        <div className="bg-[#0A0E14] border border-slate-800/90 rounded p-3">
          <div className="text-[10px] font-sans uppercase tracking-wider text-slate-400">
            Selected LIVE Stake
          </div>
          <div className="text-sm font-semibold text-sky-300 mt-1">
            {live?.risk?.plannedStake && live.risk.plannedStake > 0
              ? `${fmtNum(live.risk.plannedStake)} ${currency}`
              : '—'}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {live?.risk?.stakeMode === 'manual' ? 'Manual exact' : 'Auto 0.25%'}
          </div>
        </div>

        <div className="bg-[#0A0E14] border border-slate-800/90 rounded p-3">
          <div className="text-[10px] font-sans uppercase tracking-wider text-slate-400">
            LIVE Automation
          </div>
          <div
            className={`text-sm font-semibold mt-1 ${
              isLiveAutoOn
                ? 'text-emerald-400'
                : isLiveAuthorized
                  ? 'text-amber-300'
                  : 'text-slate-400'
            }`}
          >
            {isLiveAutoOn ? 'RUNNING' : isLiveAuthorized ? 'AUTHORIZED (OFF)' : 'OFF (LOCKED)'}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {live?.liveConfirmedAt ? `Auth @ ${fmtTime(live.liveConfirmedAt)}` : 'Not authorized'}
          </div>
        </div>
      </div>

      {/* Warning banner if error / shutdown / uncertainty */}
      {(hasEmergency || isUncertain || live?.verificationNote) && (
        <div
          className={`px-3 py-2 rounded border text-[11px] font-mono-data ${
            hasEmergency || isUncertain
              ? 'border-rose-500/40 bg-rose-950/30 text-rose-300'
              : 'border-slate-800 bg-[#0A0E14] text-slate-400'
          }`}
        >
          {hasEmergency
            ? `Emergency shutdown active: ${live?.risk?.shutdownReason || 'Operator halt'}`
            : isUncertain
              ? `Execution uncertainty active: ${live?.risk?.uncertaintyReason || 'Reconcile LIVE before continuing'}`
              : live?.verificationNote}
        </div>
      )}

      {/* Step 1: Server access key & account verification */}
      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/80">
        <input
          type="password"
          autoComplete="off"
          value={liveTestKey}
          onChange={(e) => onLiveTestKeyChange(e.target.value)}
          placeholder="Backend LIVE_TEST_KEY (in-memory only)"
          className="bg-[#0A0E14] border border-slate-700 rounded px-3 py-1.5 text-xs font-mono-data text-slate-100 w-72"
        />
        <button
          type="button"
          onClick={onVerifyLive}
          disabled={!allowLiveEnv}
          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 border border-slate-700 rounded text-slate-100 inline-flex items-center gap-1.5"
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          Verify LIVE
        </button>
        <button
          type="button"
          onClick={onReconcileLive}
          disabled={!allowLiveEnv}
          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 border border-slate-700 rounded text-slate-100 inline-flex items-center gap-1.5"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Reconcile LIVE
        </button>
        <button
          type="button"
          onClick={onPreviewLive}
          disabled={!allowLiveEnv || previewLoading}
          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 border border-slate-700 rounded text-slate-100"
        >
          {previewLoading ? 'Checking...' : 'Preview LIVE Quote'}
        </button>
        {hasEmergency && (
          <button
            type="button"
            onClick={onManualRestartLive}
            disabled={!allowLiveEnv}
            className="px-3 py-1.5 bg-amber-900/50 hover:bg-amber-800/60 disabled:opacity-40 border border-amber-500/40 rounded text-amber-200"
          >
            Clear LIVE Halt
          </button>
        )}
      </div>

      {/* Step 2: Explicit Authorization Gate */}
      <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-800/80">
        <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={liveRiskAck}
            onChange={(e) => onLiveRiskAckChange(e.target.checked)}
            className="accent-rose-500"
          />
          Acknowledge real-money risk (100% stake loss possible on barrier breach)
        </label>
        <input
          type="text"
          value={liveConfirmPhrase}
          onChange={(e) => onLiveConfirmPhraseChange(e.target.value)}
          placeholder="Type ENABLE LIVE TRADING"
          className="bg-[#0A0E14] border border-slate-700 rounded px-3 py-1.5 text-xs font-mono-data text-slate-100 w-56"
        />
        {!isLiveAuthorized ? (
          <button
            type="button"
            onClick={onAuthorizeLive}
            disabled={!canAuthorize}
            className="px-3 py-1.5 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold"
          >
            Enable LIVE Authorization
          </button>
        ) : (
          <button
            type="button"
            onClick={onRevokeLive}
            className="px-3 py-1.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-semibold inline-flex items-center gap-1.5"
          >
            <ShieldOff className="w-3.5 h-3.5" />
            Revoke LIVE Authorization
          </button>
        )}
      </div>

      {/* Step 3: Separate Start / Pause / Emergency Stops */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800/80">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onStartLive}
            disabled={!canStartLive}
            className="px-3.5 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed text-white font-semibold inline-flex items-center gap-1.5"
          >
            <Play className="w-3.5 h-3.5" />
            Start LIVE
          </button>
          <button
            type="button"
            onClick={onPauseLive}
            disabled={!isLiveAutoOn}
            className="px-3.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-slate-100 font-medium inline-flex items-center gap-1.5"
          >
            <Pause className="w-3.5 h-3.5" />
            Pause LIVE
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onEmergencyStopLive}
            className="px-3 py-1.5 rounded bg-rose-950/60 hover:bg-rose-900/70 border border-rose-500/50 text-rose-200 font-semibold"
          >
            Emergency Stop LIVE
          </button>
          <button
            type="button"
            onClick={onEmergencyStopAll}
            className="px-3 py-1.5 rounded bg-rose-700 hover:bg-rose-600 text-white font-semibold"
          >
            Emergency Stop All
          </button>
        </div>
      </div>

      <p className="text-[10px] text-slate-500">
        Deriv API tokens remain exclusively in Railway backend environment variables and are never sent to the browser, committed to GitHub, or printed in logs. Authorizing LIVE never places a trade automatically.
      </p>
    </section>
  );
}
