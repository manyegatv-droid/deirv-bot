import { AlertTriangle, CheckCircle2, RefreshCw, RotateCcw, ShieldAlert, XCircle } from 'lucide-react';
import type { EngineSnapshot, TradingMode } from '../../../shared/types';
import { fmtNum, fmtSigned } from './format';

interface RiskCentrePageProps {
  snapshot: EngineSnapshot | null;
  activeMode: TradingMode;
  onReconcile: (mode: TradingMode) => void;
  onManualRestart: (mode: TradingMode) => void;
  onEmergencyStop: (mode: TradingMode | 'all') => void;
}

export function RiskCentrePage({
  snapshot,
  activeMode,
  onReconcile,
  onManualRestart,
  onEmergencyStop,
}: RiskCentrePageProps) {
  const account = snapshot?.accounts?.[activeMode] ?? null;
  const risk = account?.risk ?? snapshot?.risk ?? null;
  const summary = account?.activitySummary ?? null;
  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';
  const currency = risk?.currency ?? account?.currency ?? 'USD';

  const balance = risk?.accountBalance ?? account?.balance ?? 0;
  const stake = risk?.plannedStake ?? 0;
  const stakePctOfBalance = balance > 0 ? (stake / balance) * 100 : 0;
  const openExposure =
    account?.openContract && !account.openContract.isSold ? account.openContract.buyPrice : 0;
  const maxDrawdown = account?.stats.maxDrawdown ?? 0;
  const maxDrawdownPct = account?.stats.maxDrawdownPct ?? 0;

  const feedHealthy = Boolean(snapshot?.dataQuality.isHealthy);
  const reconHealthy =
    !risk?.executionUncertain && (summary?.awaitingReconciliation ?? 0) === 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/90 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-100">
            Risk Centre — {modeLabel}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Hard capital protection gates, feed integrity, reconciliation health, and emergency halt controls.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => onReconcile(activeMode)}
            className="px-3 py-1.5 bg-[#0F141D] hover:bg-slate-800 border border-slate-700 rounded text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Reconcile
          </button>
          {risk?.emergencyShutdown && (
            <button
              onClick={() => onManualRestart(activeMode)}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-600 rounded text-xs font-medium text-slate-100 inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Clear Halt ({modeLabel})
            </button>
          )}
          <button
            onClick={() => onEmergencyStop(activeMode)}
            className="px-3 py-1.5 bg-rose-600 hover:bg-rose-500 rounded text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            Stop {modeLabel}
          </button>
        </div>
      </div>

      {/* Primary Risk KPIs */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Stake % of Balance</div>
          <div className="text-2xl font-mono-data font-semibold text-slate-100 mt-1.5">
            {fmtNum(stakePctOfBalance, 2)}%
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            Planned {fmtNum(stake)} {currency} · Target 0.25%
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Open Exposure</div>
          <div className="text-2xl font-mono-data font-semibold text-slate-100 mt-1.5">
            {fmtNum(openExposure)} {currency}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            {risk?.openContractsCount ?? 0} / 1 max open contract
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Daily Loss / Limit</div>
          <div className={`text-2xl font-mono-data font-semibold mt-1.5 ${(risk?.dailyPnlPct ?? 0) < 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
            {fmtSigned(risk?.dailyPnlPct)}%
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            Limit -1.00% daily / -3.00% weekly
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Consecutive Losses</div>
          <div className={`text-2xl font-mono-data font-semibold mt-1.5 ${(risk?.consecutiveLosses ?? 0) >= 2 ? 'text-amber-400' : 'text-slate-100'}`}>
            {risk?.consecutiveLosses ?? 0} / 2
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            Max DD: {fmtNum(maxDrawdown)} {currency} ({fmtNum(maxDrawdownPct)}%)
          </div>
        </div>
      </section>

      {/* Health & Status Grid */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            System &amp; Safety Health
          </h3>
          <div className="divide-y divide-slate-800/80 text-xs">
            <div className="py-2.5 flex items-center justify-between gap-3">
              <span className="text-slate-400">Trading Halt Status</span>
              <span className={risk?.emergencyShutdown ? 'text-rose-400 font-semibold inline-flex items-center gap-1.5' : 'text-emerald-400 inline-flex items-center gap-1.5'}>
                {risk?.emergencyShutdown ? <XCircle className="w-3.5 h-3.5" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                {risk?.emergencyShutdown ? 'HALTED' : 'Clear'}
              </span>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-3">
              <span className="text-slate-400">Market Feed Health</span>
              <span className={feedHealthy ? 'text-emerald-400 inline-flex items-center gap-1.5' : 'text-amber-400 inline-flex items-center gap-1.5'}>
                {feedHealthy ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
                {feedHealthy ? 'Healthy' : (snapshot?.dataQuality.reasons[0] || 'Degraded')}
              </span>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-3">
              <span className="text-slate-400">Sell Reconciliation Health</span>
              <span className={reconHealthy ? 'text-emerald-400 inline-flex items-center gap-1.5' : 'text-amber-400 inline-flex items-center gap-1.5'}>
                {reconHealthy ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
                {reconHealthy
                  ? 'Clear (0 unresolved)'
                  : `${summary?.awaitingReconciliation ?? 0} awaiting reconcile`}
              </span>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-3">
              <span className="text-slate-400">Emergency Stop Status</span>
              <span className={risk?.emergencyShutdown ? 'text-rose-400 font-semibold' : 'text-slate-200'}>
                {risk?.emergencyShutdown ? `Active: ${risk.shutdownReason || 'Operator halt'}` : 'Armed & Ready'}
              </span>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-3">
              <span className="text-slate-400">Martingale / Loss Chasing</span>
              <span className="text-emerald-400 font-medium">Hard Disabled</span>
            </div>
            <div className="py-2.5 flex items-center justify-between gap-3">
              <span className="text-slate-400">LIVE Policy Gate</span>
              <span className={snapshot?.liveAllowedByEnv ? 'text-amber-400 font-medium' : 'text-slate-300 font-medium'}>
                {snapshot?.liveAllowedByEnv ? 'Enabled Server-Side' : 'Disabled by Policy'}
              </span>
            </div>
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Active Risk Blocks ({risk?.activeBlocks.length ?? 0})
          </h3>
          {risk && risk.activeBlocks.length > 0 ? (
            <ul className="space-y-2 text-xs text-amber-200">
              {risk.activeBlocks.map((b, i) => (
                <li
                  key={i}
                  className="border border-amber-500/30 bg-amber-950/20 rounded px-3 py-2 flex items-start gap-2"
                >
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>{b}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-xs text-emerald-400 py-4 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" />
              No active capital risk blocks for {modeLabel}.
            </div>
          )}
          {risk?.maxStakeBudgetRiskNote && (
            <p className="text-[11px] text-slate-400 border-t border-slate-800/80 pt-3 leading-relaxed">
              {risk.maxStakeBudgetRiskNote}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
