import { AlertTriangle, RefreshCw, ShieldCheck } from 'lucide-react';
import type {
  EngineSnapshot,
  OpenContractState,
  TradingMode,
} from '../../../shared/types';
import { BarrierCorridorBar } from './Charts';
import {
  fmtDuration,
  fmtNum,
  fmtSigned,
  fmtTime,
  lifecycleLabel,
  pnlTextClass,
} from './format';

interface TradePositionsPageProps {
  snapshot: EngineSnapshot | null;
  activeMode: TradingMode;
  onSellNow: (mode: TradingMode) => void;
  onReconcile: (mode: TradingMode) => void;
}

const LIFECYCLE_STEPS = [
  'ACTIVE',
  'SELL_EVALUATION',
  'SELL_SIGNALLED',
  'SELL_PENDING',
  'SELL_CONFIRMED',
  'SELL_REJECTED',
  'SELL_TIMED_OUT',
  'AWAITING_RECONCILIATION',
  'CLOSED',
  'SETTLED',
] as const;

function getSellBlockReason(
  contract: OpenContractState,
  authorized: boolean
): string | null {
  if (contract.isSold) return 'Contract is already closed/settled on Deriv.';
  if (contract.lifecycleState === 'SELL_PENDING') return 'A sell request is already pending confirmation.';
  if (contract.awaitingReconciliation || contract.lifecycleState === 'SELL_TIMED_OUT') {
    return 'Awaiting reconciliation with Deriv before retrying sell.';
  }
  if (!authorized) return 'Authenticated Deriv socket is offline.';
  if (!contract.isValidToSell) return 'Deriv currently reports this contract as not sellable.';
  return null;
}

export function TradePositionsPage({
  snapshot,
  activeMode,
  onSellNow,
  onReconcile,
}: TradePositionsPageProps) {
  const account = snapshot?.accounts?.[activeMode] ?? null;
  const openContract = account?.openContract ?? null;
  const earlySale = account?.lastEarlySale ?? null;
  const intel = snapshot?.strategyIntelligence ?? null;
  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';
  const nowTs = snapshot?.timestamp ?? Date.now();
  const hasOpen = Boolean(openContract && !openContract.isSold);
  const sellBlockReason = openContract ? getSellBlockReason(openContract, Boolean(account?.authorized)) : null;

  const heldSec = openContract ? Math.max(0, (nowTs - openContract.entryTime) / 1000) : 0;
  const currentStep = openContract
    ? openContract.awaitingReconciliation
      ? 'AWAITING_RECONCILIATION'
      : (openContract.lifecycleState ?? 'ACTIVE')
    : null;

  const distUpperAbs =
    openContract && openContract.highBarrier !== null
      ? openContract.highBarrier - openContract.currentSpot
      : null;
  const distLowerAbs =
    openContract && openContract.lowBarrier !== null
      ? openContract.currentSpot - openContract.lowBarrier
      : null;
  const nearestAbs =
    distUpperAbs !== null && distLowerAbs !== null
      ? Math.min(distUpperAbs, distLowerAbs)
      : null;
  const nearestLabel =
    distUpperAbs !== null && distLowerAbs !== null
      ? distUpperAbs <= distLowerAbs
        ? 'Upper'
        : 'Lower'
      : '—';

  const netPnl = openContract ? (earlySale?.metrics.netProfit ?? openContract.profit) : 0;
  const netPnlPct = openContract ? (earlySale?.metrics.netProfitPct ?? openContract.profitPct) : 0;
  const ageOfUpdateSec = openContract ? Math.max(0, (nowTs - openContract.lastUpdateTime) / 1000) : 0;
  const isStaleLocal = ageOfUpdateSec > 10;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/90 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-100">
            Open Trade Positions — {modeLabel}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Live position lifecycle backed strictly by authoritative Deriv updates and statement reconciliation.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="px-3 py-1.5 bg-[#0F141D] border border-slate-800 rounded text-xs font-mono-data text-slate-300">
            Next-trade stake:{' '}
            <span className="text-sky-300 font-semibold">
              {account?.risk?.plannedStake && account.risk.plannedStake > 0
                ? `${fmtNum(account.risk.plannedStake)} ${account.currency}`
                : '—'}
            </span>
            <span className="text-slate-500 ml-1.5">
              ({account?.risk?.stakeMode === 'manual' ? 'Manual' : 'Auto 0.25%'})
            </span>
          </div>
          <button
            onClick={() => onReconcile(activeMode)}
            className="px-3 py-1.5 bg-[#0F141D] hover:bg-slate-800 border border-slate-700 rounded text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Reconcile {modeLabel} with Deriv
          </button>
        </div>
      </div>

      {!hasOpen || !openContract ? (
        <section className="bg-[#0F141D] border border-slate-800/90 rounded-md p-8 text-center space-y-3">
          <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-slate-800/70 text-emerald-400">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <h3 className="font-display text-base font-semibold text-slate-100">
            No Authoritative Open {modeLabel} Position
          </h3>
          <p className="text-xs text-slate-400 max-w-lg mx-auto leading-relaxed">
            This account slot currently reports 0 open Accumulator contracts. Stale local state is never treated as proof of an open position. Run reconciliation anytime to confirm directly against Deriv&apos;s portfolio and statement history.
          </p>
          <div className="pt-2 text-xs font-mono-data text-slate-500">
            Configured stake:{' '}
            {account?.risk?.plannedStake && account.risk.plannedStake > 0
              ? `${fmtNum(account.risk.plannedStake)} ${account.currency} (${account.risk.stakeMode === 'manual' ? 'Manual exact' : 'Auto 0.25%'})`
              : '—'}{' '}
            · Pending sells: {account?.activitySummary?.pendingSells ?? 0} · Awaiting reconciliation:{' '}
            {account?.activitySummary?.awaitingReconciliation ?? 0} · Active limit: 0 / 1
          </div>
        </section>
      ) : (
        <section className="bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
          {/* Position Header */}
          <div className="px-5 py-4 border-b border-slate-800/90 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-3 text-sm font-mono-data">
                <span className="font-display font-semibold text-slate-100 text-base">
                  #{openContract.contractId}
                </span>
                <span className={activeMode === 'live' ? 'text-rose-400 font-semibold' : 'text-sky-400 font-semibold'}>
                  {modeLabel}
                </span>
                <span className="text-slate-600">·</span>
                <span className="text-slate-200">{openContract.symbol}</span>
                <span className="text-slate-600">·</span>
                <span className="text-slate-300">Accumulator ({(openContract.growthRate * 100).toFixed(0)}%)</span>
              </div>
              <div className="text-xs font-mono-data text-slate-400">
                Lifecycle: <span className="text-amber-300 font-semibold">{lifecycleLabel(openContract.lifecycleState, openContract.awaitingReconciliation)}</span>
                {' · '}Latest Deriv update: {fmtTime(openContract.lastUpdateTime)} ({ageOfUpdateSec.toFixed(0)}s ago)
              </div>
            </div>

            <div className="text-right font-mono-data">
              <div className="text-[11px] font-sans text-slate-400">Unrealised Net PnL</div>
              <div className={`text-2xl font-semibold ${pnlTextClass(netPnl)}`}>
                {fmtSigned(netPnl)} {openContract.currency}
                <span className="text-sm ml-1.5">({fmtSigned(netPnlPct, 1)}%)</span>
              </div>
            </div>
          </div>

          {isStaleLocal && (
            <div className="px-5 py-2.5 bg-amber-950/30 border-b border-amber-500/30 text-xs text-amber-300 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              No contract update received for {ageOfUpdateSec.toFixed(0)}s. Do not treat local state as confirmed — reconcile with Deriv before acting.
            </div>
          )}

          {/* Corridor Visual */}
          <div className="px-5 py-4 border-b border-slate-800/90">
            <BarrierCorridorBar
              spot={openContract.currentSpot}
              lowBarrier={openContract.lowBarrier}
              highBarrier={openContract.highBarrier}
              bufferPct={snapshot?.barrierScalper?.config.minBreachBufferPct ?? 12}
            />
          </div>

          {/* Complete Position Details Grid */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 divide-y divide-x divide-slate-800/80 text-xs font-mono-data">
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Stake (Buy Price)</div>
              <div className="text-slate-100 mt-1">{fmtNum(openContract.buyPrice)} {openContract.currency}</div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Actual Sell Offer</div>
              <div className="text-slate-100 mt-1">
                {openContract.bidPrice !== null ? `${fmtNum(openContract.bidPrice)} ${openContract.currency}` : 'No offer'}
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Current Spot</div>
              <div className="text-slate-100 mt-1">{fmtNum(openContract.currentSpot, 4)}</div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Nearest Barrier ({nearestLabel})</div>
              <div className="text-slate-100 mt-1">
                {nearestAbs !== null ? fmtNum(nearestAbs, 4) : '—'}
                {earlySale?.metrics.minBarrierDistPct !== null && earlySale?.metrics.minBarrierDistPct !== undefined
                  ? ` (${fmtNum(earlySale.metrics.minBarrierDistPct, 4)}%)`
                  : ''}
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Approach Direction</div>
              <div className="text-slate-100 mt-1 capitalize">
                {(earlySale?.metrics.approachDirection ?? intel?.momentum.movementDirection ?? 'sideways').replaceAll('_', ' ')}
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Upper / Lower Barriers</div>
              <div className="text-slate-100 mt-1">
                {fmtNum(openContract.highBarrier, 2)} / {fmtNum(openContract.lowBarrier, 2)}
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Duration (Ticks)</div>
              <div className="text-slate-100 mt-1">
                {openContract.tickPassed} / {openContract.maximumTicks ?? '—'} ticks
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Time Since Purchase</div>
              <div className="text-slate-100 mt-1">{fmtDuration(heldSec)}</div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Momentum / Volatility</div>
              <div className="text-slate-100 mt-1">
                {earlySale ? `${fmtNum(earlySale.metrics.approachSpeedRatio, 2)}x` : '—'} ·{' '}
                {earlySale?.metrics.volatilityExpansionRatio ? `${fmtNum(earlySale.metrics.volatilityExpansionRatio, 2)}x vol` : '—'}
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[11px] font-sans text-slate-400">Sellable on Deriv</div>
              <div className={`mt-1 font-semibold ${openContract.isValidToSell ? 'text-emerald-400' : 'text-amber-400'}`}>
                {openContract.isValidToSell ? 'Yes' : 'No (Locked)'}
              </div>
            </div>
          </div>

          {/* Lifecycle State Track */}
          <div className="px-5 py-4 border-t border-slate-800/90 space-y-2.5">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">
              Contract Lifecycle States
            </div>
            <div className="flex flex-wrap gap-1.5 text-[10px] font-mono-data">
              {LIFECYCLE_STEPS.map((st) => {
                const isActive = st === currentStep;
                return (
                  <span
                    key={st}
                    className={`px-2 py-1 rounded border ${
                      isActive
                        ? st === 'SELL_REJECTED'
                          ? 'border-rose-500/60 bg-rose-950/50 text-rose-300 font-semibold'
                          : st === 'SELL_PENDING' || st === 'SELL_TIMED_OUT' || st === 'AWAITING_RECONCILIATION'
                            ? 'border-amber-500/60 bg-amber-950/50 text-amber-300 font-semibold'
                            : 'border-sky-500/60 bg-sky-950/50 text-sky-300 font-semibold'
                        : 'border-slate-800 text-slate-500'
                    }`}
                  >
                    {st.replaceAll('_', ' ')}
                  </span>
                );
              })}
            </div>
          </div>

          {/* Exit Rationale & Early Sell Action */}
          <div className="px-5 py-4 border-t border-slate-800/90 flex flex-wrap items-center justify-between gap-4">
            <div className="text-xs text-slate-300 space-y-1 max-w-2xl">
              <div>
                Exit Engine:{' '}
                <span className="font-mono-data text-sky-300 font-semibold">
                  {earlySale?.action ?? 'MONITORING'}
                </span>
                {earlySale?.reasons[0] ? ` — ${earlySale.reasons[0]}` : ''}
              </div>
              {openContract.lastSellError && (
                <div className="text-amber-300 font-mono-data text-[11px]">
                  Last sell error: {openContract.lastSellError}
                </div>
              )}
              {sellBlockReason && (
                <div className="text-amber-400 text-[11px]">
                  Early Sell disabled: {sellBlockReason}
                </div>
              )}
            </div>

            <button
              onClick={() => onSellNow(activeMode)}
              disabled={Boolean(sellBlockReason)}
              className="px-4 py-2 bg-amber-600 hover:bg-amber-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed text-white rounded text-xs font-semibold whitespace-nowrap transition-colors"
            >
              {openContract.lifecycleState === 'SELL_PENDING'
                ? 'Sell Pending...'
                : openContract.awaitingReconciliation
                  ? 'Awaiting Reconciliation'
                  : 'Request Early Sell'}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
