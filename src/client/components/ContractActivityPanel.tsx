import { useMemo, useState } from 'react';
import { Activity, Clock, ShieldCheck } from 'lucide-react';
import type {
  ContractActivityItem,
  ContractActivityStatus,
  ContractActivitySummary,
  EarlySaleDecision,
  EngineSnapshot,
  LatencyMetrics,
  OpenContractState,
  TradeRecord,
  TradingMode,
} from '../../shared/types';

type ScopeFilter = 'all' | 'demo' | 'live';
type EventFilter = 'all' | 'barriers' | 'proposals' | 'buys' | 'sells' | 'closed';

interface ContractActivityPanelProps {
  snapshot: EngineSnapshot | null;
  activeMode: TradingMode;
  onSellNow: (mode: TradingMode) => void;
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(1)} ms`;
}

function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

function statusBadge(status: ContractActivityStatus): { label: string; className: string } {
  switch (status) {
    case 'barrier_touch':
      return { label: 'Barrier Entry', className: 'text-sky-300 border-sky-500/40 bg-sky-950/40' };
    case 'barrier_breach':
      return { label: 'Barrier Breach', className: 'text-rose-300 border-rose-500/40 bg-rose-950/40' };
    case 'proposal_valid':
      return { label: 'Proposal Valid', className: 'text-sky-300 border-sky-500/30 bg-sky-950/30' };
    case 'proposal_rejected':
      return { label: 'Proposal Rejected', className: 'text-amber-300 border-amber-500/30 bg-amber-950/30' };
    case 'proposal_error':
      return { label: 'Proposal Error', className: 'text-rose-300 border-rose-500/30 bg-rose-950/30' };
    case 'buy_pending':
      return { label: 'Buy Pending', className: 'text-amber-300 border-amber-500/30 bg-amber-950/30' };
    case 'buy_confirmed':
      return { label: 'Buy Confirmed', className: 'text-emerald-300 border-emerald-500/30 bg-emerald-950/30' };
    case 'buy_failed':
      return { label: 'Buy Failed', className: 'text-rose-300 border-rose-500/30 bg-rose-950/30' };
    case 'sell_evaluated':
      return { label: 'Sell Eval (2s)', className: 'text-slate-300 border-slate-600/50 bg-slate-800/40' };
    case 'early_sale_signal':
      return { label: 'Early-Sale Signal', className: 'text-sky-300 border-sky-500/30 bg-sky-950/30' };
    case 'sell_pending':
      return { label: 'Sell Pending', className: 'text-amber-300 border-amber-500/30 bg-amber-950/30' };
    case 'sell_confirmed':
      return { label: 'Sale Confirmed', className: 'text-emerald-300 border-emerald-500/30 bg-emerald-950/30' };
    case 'sell_rejected':
      return { label: 'Sell Rejected', className: 'text-rose-300 border-rose-500/40 bg-rose-950/40' };
    case 'sell_timed_out':
      return { label: 'Sell Timed Out', className: 'text-amber-300 border-amber-500/40 bg-amber-950/40' };
    case 'sell_failed':
      return { label: 'Sell Failed', className: 'text-rose-300 border-rose-500/30 bg-rose-950/30' };
    case 'settled':
      return { label: 'Deriv Settled', className: 'text-slate-200 border-slate-500/40 bg-slate-800/60' };
    case 'reconciliation_required':
      return { label: 'Awaiting Reconcile', className: 'text-amber-300 border-amber-500/40 bg-amber-950/40' };
    case 'reconciled':
      return { label: 'Reconciled', className: 'text-sky-300 border-sky-500/40 bg-sky-950/40' };
    case 'closed':
      return { label: 'Closed', className: 'text-slate-200 border-slate-600/60 bg-slate-800/70' };
  }
}

function emptySummary(): ContractActivitySummary {
  return {
    proposalsEvaluated: 0,
    proposalsValid: 0,
    proposalsRejected: 0,
    pendingBuys: 0,
    confirmedBuys: 0,
    activeContracts: 0,
    earlySaleSignals: 0,
    pendingSells: 0,
    confirmedSales: 0,
    rejectedSells: 0,
    timedOutSells: 0,
    settledContracts: 0,
    awaitingReconciliation: 0,
    closedContracts: 0,
    realisedPnl: 0,
  };
}

function sumSummaries(a: ContractActivitySummary, b: ContractActivitySummary): ContractActivitySummary {
  return {
    proposalsEvaluated: a.proposalsEvaluated + b.proposalsEvaluated,
    proposalsValid: a.proposalsValid + b.proposalsValid,
    proposalsRejected: a.proposalsRejected + b.proposalsRejected,
    pendingBuys: a.pendingBuys + b.pendingBuys,
    confirmedBuys: a.confirmedBuys + b.confirmedBuys,
    activeContracts: a.activeContracts + b.activeContracts,
    earlySaleSignals: a.earlySaleSignals + b.earlySaleSignals,
    pendingSells: a.pendingSells + b.pendingSells,
    confirmedSales: a.confirmedSales + b.confirmedSales,
    rejectedSells: a.rejectedSells + b.rejectedSells,
    timedOutSells: a.timedOutSells + b.timedOutSells,
    settledContracts: a.settledContracts + b.settledContracts,
    awaitingReconciliation: a.awaitingReconciliation + b.awaitingReconciliation,
    closedContracts: a.closedContracts + b.closedContracts,
    realisedPnl: Math.round((a.realisedPnl + b.realisedPnl) * 100) / 100,
  };
}

function matchesEventFilter(status: ContractActivityStatus, filter: EventFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'barriers') {
    return status === 'barrier_touch' || status === 'barrier_breach';
  }
  if (filter === 'proposals') {
    return status === 'proposal_valid' || status === 'proposal_rejected' || status === 'proposal_error';
  }
  if (filter === 'buys') {
    return status === 'buy_pending' || status === 'buy_confirmed' || status === 'buy_failed';
  }
  if (filter === 'sells') {
    return (
      status === 'sell_evaluated' ||
      status === 'early_sale_signal' ||
      status === 'sell_pending' ||
      status === 'sell_confirmed' ||
      status === 'sell_rejected' ||
      status === 'sell_timed_out' ||
      status === 'sell_failed' ||
      status === 'reconciliation_required' ||
      status === 'reconciled'
    );
  }
  return status === 'closed' || status === 'settled';
}

export function ContractActivityPanel({
  snapshot,
  activeMode,
  onSellNow,
}: ContractActivityPanelProps) {
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');

  const demoSnap = snapshot?.accounts.demo;
  const liveSnap = snapshot?.accounts.live;

  const summary = useMemo<ContractActivitySummary>(() => {
    const d = demoSnap?.activitySummary ?? emptySummary();
    const l = liveSnap?.activitySummary ?? emptySummary();
    if (scope === 'demo') return d;
    if (scope === 'live') return l;
    return sumSummaries(d, l);
  }, [demoSnap?.activitySummary, liveSnap?.activitySummary, scope]);

  const activeLatency: LatencyMetrics | null = useMemo(() => {
    if (scope === 'demo') return demoSnap?.latency ?? null;
    if (scope === 'live') return liveSnap?.latency ?? null;
    return (activeMode === 'live' ? liveSnap?.latency : demoSnap?.latency) ?? snapshot?.latency ?? null;
  }, [activeMode, demoSnap?.latency, liveSnap?.latency, scope, snapshot?.latency]);

  const activeContracts = useMemo<
    Array<{ mode: TradingMode; contract: OpenContractState; earlySale: EarlySaleDecision | null }>
  >(() => {
    const list: Array<{ mode: TradingMode; contract: OpenContractState; earlySale: EarlySaleDecision | null }> = [];
    if ((scope === 'all' || scope === 'demo') && demoSnap?.openContract && !demoSnap.openContract.isSold) {
      list.push({
        mode: 'demo',
        contract: demoSnap.openContract,
        earlySale: demoSnap.lastEarlySale ?? null,
      });
    }
    if ((scope === 'all' || scope === 'live') && liveSnap?.openContract && !liveSnap.openContract.isSold) {
      list.push({
        mode: 'live',
        contract: liveSnap.openContract,
        earlySale: liveSnap.lastEarlySale ?? null,
      });
    }
    return list;
  }, [demoSnap, liveSnap, scope]);

  const feedItems = useMemo<ContractActivityItem[]>(() => {
    const d = demoSnap?.activity ?? [];
    const l = liveSnap?.activity ?? [];
    const merged =
      scope === 'demo' ? d : scope === 'live' ? l : [...d, ...l].sort((a, b) => b.timestamp - a.timestamp);
    return merged.filter((item) => matchesEventFilter(item.status, eventFilter)).slice(0, 100);
  }, [demoSnap?.activity, liveSnap?.activity, scope, eventFilter]);

  const closedTrades = useMemo<TradeRecord[]>(() => {
    const d = (demoSnap?.recentTrades ?? []).filter((t) => t.outcome !== 'open');
    const l = (liveSnap?.recentTrades ?? []).filter((t) => t.outcome !== 'open');
    const merged =
      scope === 'demo'
        ? d
        : scope === 'live'
          ? l
          : [...d, ...l].sort((a, b) => (b.exitTime ?? b.entryTime) - (a.exitTime ?? a.entryTime));
    return merged.slice(0, 40);
  }, [demoSnap?.recentTrades, liveSnap?.recentTrades, scope]);

  const nowTs = snapshot?.timestamp ?? Date.now();

  return (
    <div className="space-y-6">
      {/* Truthfulness Notice + Scope Controls */}
      <section className="bg-[#111827] border border-slate-800 rounded-md p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-start gap-2.5 text-xs text-slate-300 max-w-2xl">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            Live Contract Activity displays only real Deriv API proposals, confirmed DEMO/LIVE purchases, active contract offers, and confirmed sales. Simulated or backtest trades never appear in this ledger.
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#0B0F17] border border-slate-800 rounded-md text-xs">
          {(
            [
              ['all', 'All Accounts'],
              ['demo', 'DEMO'],
              ['live', 'LIVE'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setScope(key)}
              className={`px-3 py-1 rounded font-medium transition-colors ${
                scope === key ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* Separate, Accurate Sell Lifecycle & Reconciliation Counters (Unique Contract IDs) */}
      <section className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-4 gap-3">
        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Open Contracts</div>
          <div className="text-xl font-mono-data font-semibold text-sky-300 mt-1">
            {summary.activeContracts}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 font-mono-data">
            Buys: {summary.confirmedBuys} · Closed: {summary.closedContracts}
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Sell Signals</div>
          <div className="text-xl font-mono-data font-semibold text-sky-300 mt-1">
            {summary.earlySaleSignals}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Unique contracts signalled
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Sell Requests Pending</div>
          <div className="text-xl font-mono-data font-semibold text-amber-300 mt-1">
            {summary.pendingSells}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            In-flight per contract lock
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Confirmed Sells</div>
          <div className="text-xl font-mono-data font-semibold text-emerald-400 mt-1">
            {summary.confirmedSales}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 font-mono-data">
            Realised PnL:{' '}
            <span
              className={
                summary.realisedPnl > 0
                  ? 'text-emerald-400'
                  : summary.realisedPnl < 0
                    ? 'text-rose-400'
                    : 'text-slate-300'
              }
            >
              {summary.realisedPnl >= 0 ? '+' : ''}
              {fmtNum(summary.realisedPnl)}
            </span>
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Rejected Sells</div>
          <div className="text-xl font-mono-data font-semibold text-rose-400 mt-1">
            {summary.rejectedSells}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Unique contracts rejected
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Timed-Out Sells</div>
          <div className="text-xl font-mono-data font-semibold text-amber-400 mt-1">
            {summary.timedOutSells}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Reconciled before retry
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Settled by Deriv</div>
          <div className="text-xl font-mono-data font-semibold text-slate-200 mt-1">
            {summary.settledContracts}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Expired / breached / won
          </div>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Awaiting Reconciliation</div>
          <div
            className={`text-xl font-mono-data font-semibold mt-1 ${
              summary.awaitingReconciliation > 0 ? 'text-amber-400' : 'text-slate-100'
            }`}
          >
            {summary.awaitingReconciliation}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 font-mono-data">
            Proposals: {summary.proposalsValid}/{summary.proposalsEvaluated} valid
          </div>
        </div>
      </section>

      {/* Measured Latency Telemetry Strip */}
      <section className="bg-[#111827] border border-slate-800 rounded-md p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display text-xs font-semibold text-slate-100 flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 text-sky-400" />
            Measured Execution Latency ({scope === 'all' ? activeMode.toUpperCase() : scope.toUpperCase()})
          </h3>
          <span className="text-[11px] text-slate-400 font-mono-data">
            Proposals sent: {activeLatency?.proposalRequestsTotal ?? 0} · Skipped (hard block / throttle):{' '}
            {activeLatency?.proposalRequestsSkipped ?? 0}
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs font-mono-data">
          <div className="border border-slate-800 bg-[#0B0F17] rounded px-3 py-2">
            <div className="text-[10px] font-sans text-slate-400">Tick → Signal</div>
            <div className="text-slate-100 mt-0.5">{fmtMs(activeLatency?.tickToSignalMs)}</div>
          </div>
          <div className="border border-slate-800 bg-[#0B0F17] rounded px-3 py-2">
            <div className="text-[10px] font-sans text-slate-400">Signal → Proposal</div>
            <div className="text-slate-100 mt-0.5">{fmtMs(activeLatency?.signalToProposalMs)}</div>
          </div>
          <div className="border border-slate-800 bg-[#0B0F17] rounded px-3 py-2">
            <div className="text-[10px] font-sans text-slate-400">Proposal → Buy</div>
            <div className="text-slate-100 mt-0.5">{fmtMs(activeLatency?.proposalToBuyMs)}</div>
          </div>
          <div className="border border-slate-800 bg-[#0B0F17] rounded px-3 py-2">
            <div className="text-[10px] font-sans text-slate-400">Tick → Exit Decision</div>
            <div className="text-slate-100 mt-0.5">{fmtMs(activeLatency?.tickToExitDecisionMs)}</div>
          </div>
          <div className="border border-slate-800 bg-[#0B0F17] rounded px-3 py-2">
            <div className="text-[10px] font-sans text-slate-400">Exit → Confirmed Sale</div>
            <div className="text-slate-100 mt-0.5">{fmtMs(activeLatency?.exitDecisionToConfirmedSaleMs)}</div>
          </div>
          <div className="border border-slate-800 bg-[#0B0F17] rounded px-3 py-2">
            <div className="text-[10px] font-sans text-slate-400">Avg Eval Cycle</div>
            <div className="text-slate-100 mt-0.5">
              {fmtMs(activeLatency?.avgEvalCycleMs)}
              <span className="text-slate-500 text-[10px] ml-1">({activeLatency?.evalCount ?? 0})</span>
            </div>
          </div>
        </div>
      </section>

      {/* Active Contracts Table */}
      <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Activity className="w-4 h-4 text-emerald-400" />
            Active Confirmed Contracts
          </h3>
          <span className="text-xs text-slate-400 font-mono-data">{activeContracts.length} open</span>
        </div>
        {activeContracts.length === 0 ? (
          <div className="px-5 py-6 text-xs text-slate-400">
            No active confirmed {scope === 'all' ? 'DEMO or LIVE' : scope.toUpperCase()} Accumulator contracts.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono-data">
              <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40 font-sans">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Contract ID</th>
                  <th className="py-2.5 px-3 font-medium">Mode</th>
                  <th className="py-2.5 px-3 font-medium">Symbol</th>
                  <th className="py-2.5 px-3 font-medium">Growth</th>
                  <th className="py-2.5 px-3 font-medium text-right">Stake</th>
                  <th className="py-2.5 px-3 font-medium text-right">Entry Spot</th>
                  <th className="py-2.5 px-3 font-medium text-right">Sell Value</th>
                  <th className="py-2.5 px-3 font-medium text-right">Unrealised PnL</th>
                  <th className="py-2.5 px-3 font-medium text-right">Barrier Dist</th>
                  <th className="py-2.5 px-3 font-medium text-right">Momentum</th>
                  <th className="py-2.5 px-3 font-medium text-right">Duration</th>
                  <th className="py-2.5 px-3 font-medium">Signal / Status</th>
                  <th className="py-2.5 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {activeContracts.map(({ mode, contract, earlySale }) => {
                  const heldSec = Math.max(0, (nowTs - contract.entryTime) / 1000);
                  const netPnl = earlySale?.metrics.netProfit ?? contract.profit;
                  const netPnlPct = earlySale?.metrics.netProfitPct ?? contract.profitPct;
                  return (
                    <tr key={`${mode}-${contract.contractId}`} className="hover:bg-slate-800/30">
                      <td className="py-3 px-4 text-slate-100">#{contract.contractId}</td>
                      <td className="py-3 px-3 uppercase">
                        <span className={mode === 'live' ? 'text-rose-400 font-semibold' : 'text-sky-400'}>
                          {mode}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-slate-200">{contract.symbol}</td>
                      <td className="py-3 px-3 text-slate-200">{(contract.growthRate * 100).toFixed(0)}%</td>
                      <td className="py-3 px-3 text-right text-slate-200">
                        {fmtNum(contract.buyPrice)} {contract.currency}
                      </td>
                      <td className="py-3 px-3 text-right text-slate-300">{fmtNum(contract.currentSpot)}</td>
                      <td className="py-3 px-3 text-right text-slate-100">
                        {contract.bidPrice !== null ? `${fmtNum(contract.bidPrice)} ${contract.currency}` : 'No Offer'}
                      </td>
                      <td
                        className={`py-3 px-3 text-right ${
                          netPnl > 0 ? 'text-emerald-400' : netPnl < 0 ? 'text-rose-400' : 'text-slate-300'
                        }`}
                      >
                        {netPnl >= 0 ? '+' : ''}
                        {fmtNum(netPnl)} ({fmtNum(netPnlPct, 1)}%)
                      </td>
                      <td className="py-3 px-3 text-right text-slate-300">
                        {earlySale?.metrics.minBarrierDistPct !== null &&
                        earlySale?.metrics.minBarrierDistPct !== undefined
                          ? `${fmtNum(earlySale.metrics.minBarrierDistPct, 4)}%`
                          : '—'}
                      </td>
                      <td className="py-3 px-3 text-right text-slate-300">
                        {earlySale ? `${fmtNum(earlySale.metrics.approachSpeedRatio, 2)}x` : '—'}
                      </td>
                      <td className="py-3 px-3 text-right text-slate-300">{fmtDuration(heldSec)}</td>
                      <td className="py-3 px-3 font-sans">
                        <div className="text-sky-300 font-medium">
                          {contract.awaitingReconciliation
                            ? 'AWAITING_RECONCILIATION'
                            : (contract.lifecycleState ?? earlySale?.action ?? 'ACTIVE')}
                        </div>
                        <div className="text-[11px] text-slate-400 max-w-[180px] truncate">
                          {contract.isValidToSell ? 'Sellable' : 'Sell Locked'} · {contract.tickPassed} ticks
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-sans">
                        <button
                          onClick={() => onSellNow(mode)}
                          disabled={contract.lifecycleState === 'SELL_PENDING'}
                          className="px-2.5 py-1 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded text-[11px] font-medium whitespace-nowrap"
                        >
                          {contract.lifecycleState === 'SELL_PENDING'
                            ? 'Sell Pending...'
                            : contract.awaitingReconciliation
                              ? 'Reconcile'
                              : 'Early Sell'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Live Contract Activity Feed */}
      <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Live Execution & Proposal Activity Feed
          </h3>
          <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0B0F17] border border-slate-800 rounded-md text-[11px]">
            {(
              [
                ['all', 'All'],
                ['barriers', 'Barriers'],
                ['proposals', 'Proposals'],
                ['buys', 'Buys'],
                ['sells', 'Sells & Eval'],
                ['closed', 'Closed'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setEventFilter(key)}
                className={`px-2.5 py-1 rounded font-medium transition-colors ${
                  eventFilter === key ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {feedItems.length === 0 ? (
          <div className="px-5 py-8 text-xs text-slate-400">
            No contract activity recorded yet for the selected filter. Activity updates live as proposals, buys, early-sale signals, and confirmed sales occur.
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[420px]">
            <table className="w-full text-left text-xs font-mono-data">
              <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40 font-sans sticky top-0">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Time</th>
                  <th className="py-2.5 px-3 font-medium">Status</th>
                  <th className="py-2.5 px-3 font-medium">Mode</th>
                  <th className="py-2.5 px-3 font-medium">Symbol</th>
                  <th className="py-2.5 px-3 font-medium">Contract / Proposal</th>
                  <th className="py-2.5 px-3 font-medium text-right">Growth</th>
                  <th className="py-2.5 px-3 font-medium text-right">Stake</th>
                  <th className="py-2.5 px-3 font-medium text-right">Entry / Sell</th>
                  <th className="py-2.5 px-3 font-medium text-right">PnL</th>
                  <th className="py-2.5 px-3 font-medium text-right">Duration</th>
                  <th className="py-2.5 px-4 font-medium">Reason / Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {feedItems.map((item) => {
                  const badge = statusBadge(item.status);
                  const pnl = item.realisedPnl ?? item.unrealisedPnl;
                  return (
                    <tr key={item.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 text-slate-500 whitespace-nowrap">{fmtTime(item.timestamp)}</td>
                      <td className="py-2.5 px-3 font-sans whitespace-nowrap">
                        <span className={`inline-block px-2 py-0.5 border rounded text-[11px] font-medium ${badge.className}`}>
                          {badge.label}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 uppercase whitespace-nowrap">
                        <span className={item.mode === 'live' ? 'text-rose-400' : 'text-sky-400'}>
                          {item.mode}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-200 whitespace-nowrap">{item.symbol}</td>
                      <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                        {item.contractId ? `#${item.contractId}` : item.proposalId ? item.proposalId.slice(0, 14) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                        {item.growthRate !== null ? `${(item.growthRate * 100).toFixed(0)}%` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                        {item.stake !== null ? `${fmtNum(item.stake)} ${item.currency}` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                        {fmtNum(item.entryPrice)} / {fmtNum(item.sellPrice)}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right whitespace-nowrap ${
                          pnl === null
                            ? 'text-slate-500'
                            : pnl > 0
                              ? 'text-emerald-400'
                              : pnl < 0
                                ? 'text-rose-400'
                                : 'text-slate-300'
                        }`}
                      >
                        {pnl === null ? '—' : `${pnl >= 0 ? '+' : ''}${fmtNum(pnl)}`}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                        {fmtDuration(item.durationSec)}
                      </td>
                      <td className="py-2.5 px-4 font-sans text-slate-300 max-w-md">{item.reason}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Closed Contract History */}
      <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Closed Contract History (Realised PnL)
          </h3>
          <span className="text-xs text-slate-400 font-mono-data">{closedTrades.length} closed</span>
        </div>
        {closedTrades.length === 0 ? (
          <div className="px-5 py-6 text-xs text-slate-400">
            No confirmed closed contracts yet in the selected account journal.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono-data">
              <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40 font-sans">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Contract ID</th>
                  <th className="py-2.5 px-3 font-medium">Mode</th>
                  <th className="py-2.5 px-3 font-medium">Symbol</th>
                  <th className="py-2.5 px-3 font-medium text-right">Growth</th>
                  <th className="py-2.5 px-3 font-medium text-right">Stake</th>
                  <th className="py-2.5 px-3 font-medium text-right">Entry Spot</th>
                  <th className="py-2.5 px-3 font-medium text-right">Exit Spot</th>
                  <th className="py-2.5 px-3 font-medium text-right">Duration</th>
                  <th className="py-2.5 px-3 font-medium">Exit Action</th>
                  <th className="py-2.5 px-4 font-medium text-right">Realised PnL</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {closedTrades.map((t) => {
                  const durationSec = t.exitTime ? Math.max(0, (t.exitTime - t.entryTime) / 1000) : null;
                  const pnl = t.profit ?? 0;
                  return (
                    <tr key={t.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 text-slate-100">#{t.contractId}</td>
                      <td className="py-2.5 px-3 uppercase">
                        <span className={t.mode === 'live' ? 'text-rose-400' : 'text-sky-400'}>
                          {t.mode}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-200">{t.symbol}</td>
                      <td className="py-2.5 px-3 text-right text-slate-200">{(t.growthRate * 100).toFixed(0)}%</td>
                      <td className="py-2.5 px-3 text-right text-slate-200">
                        {fmtNum(t.stake)} {t.currency}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300">{fmtNum(t.entrySpot)}</td>
                      <td className="py-2.5 px-3 text-right text-slate-300">{fmtNum(t.exitSpot)}</td>
                      <td className="py-2.5 px-3 text-right text-slate-300">{fmtDuration(durationSec)}</td>
                      <td className="py-2.5 px-3 font-sans text-slate-300">{t.exitAction ?? t.outcome}</td>
                      <td
                        className={`py-2.5 px-4 text-right font-semibold ${
                          pnl > 0 ? 'text-emerald-400' : pnl < 0 ? 'text-rose-400' : 'text-slate-300'
                        }`}
                      >
                        {pnl >= 0 ? '+' : ''}
                        {fmtNum(pnl)} ({fmtNum(t.profitPct, 1)}%)
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
