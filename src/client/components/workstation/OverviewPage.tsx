import { ArrowUpRight } from 'lucide-react';
import type {
  AnalyticsBundle,
  EngineSnapshot,
  TradingMode,
} from '../../../shared/types';
import { EquityCurveChart, TickBarrierChart } from './Charts';
import { fmtDateTime, fmtNum, fmtSigned, lifecycleLabel, pnlTextClass } from './format';

interface OverviewPageProps {
  snapshot: EngineSnapshot | null;
  analytics: AnalyticsBundle | null;
  activeMode: TradingMode;
  onNavigate: (view: 'positions' | 'history' | 'intelligence' | 'analytics' | 'execution' | 'risk') => void;
}

export function OverviewPage({
  snapshot,
  analytics,
  activeMode,
  onNavigate,
}: OverviewPageProps) {
  const account = snapshot?.accounts?.[activeMode] ?? null;
  const risk = account?.risk ?? snapshot?.risk ?? null;
  const openContract = account?.openContract ?? snapshot?.openContract ?? null;
  const earlySale = account?.lastEarlySale ?? snapshot?.lastEarlySale ?? null;
  const recentTrades = (account?.recentTrades ?? snapshot?.recentTrades ?? []).slice(0, 8);
  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';
  const currency = account?.currency ?? snapshot?.account.currency ?? 'USD';
  const autoOn = account?.automationEnabled ?? snapshot?.automationEnabled ?? false;

  const unrealisedPnl =
    openContract && !openContract.isSold
      ? (earlySale?.metrics.netProfit ?? openContract.profit)
      : 0;

  const highBarrier =
    openContract && !openContract.isSold
      ? openContract.highBarrier
      : (snapshot?.barrierScalper?.reference?.highBarrier ?? null);
  const lowBarrier =
    openContract && !openContract.isSold
      ? openContract.lowBarrier
      : (snapshot?.barrierScalper?.reference?.lowBarrier ?? null);

  return (
    <div className="space-y-6">
      {/* Primary Account KPI Grid */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">
            {modeLabel} Balance
          </div>
          <div className="text-2xl font-mono-data font-semibold text-slate-100 mt-1.5">
            {account?.authorized ? `${fmtNum(account.balance)} ${currency}` : 'Read-Only'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            {account?.loginId || 'Unverified'} · {autoOn ? 'Auto ON' : 'Auto OFF'}
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">
            Today&apos;s Realised PnL
          </div>
          <div className={`text-2xl font-mono-data font-semibold mt-1.5 ${pnlTextClass(risk?.dailyPnl)}`}>
            {fmtSigned(risk?.dailyPnl)} {currency}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            {fmtSigned(risk?.dailyPnlPct)}% today · Week {fmtSigned(risk?.weeklyPnlPct)}%
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">
            Unrealised PnL
          </div>
          <div className={`text-2xl font-mono-data font-semibold mt-1.5 ${openContract && !openContract.isSold ? pnlTextClass(unrealisedPnl) : 'text-slate-300'}`}>
            {openContract && !openContract.isSold ? `${fmtSigned(unrealisedPnl)} ${currency}` : '0.00'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            {openContract && !openContract.isSold
              ? `1 open · #${openContract.contractId}`
              : '0 open positions'}
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">
            Max Drawdown
          </div>
          <div className="text-2xl font-mono-data font-semibold text-rose-400 mt-1.5">
            {analytics ? `${fmtNum(analytics.maxDrawdown)} ${currency}` : `${fmtNum(account?.stats.maxDrawdown)} ${currency}`}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            {fmtNum(analytics?.maxDrawdownPct ?? account?.stats.maxDrawdownPct)}% peak-to-trough
          </div>
        </div>
      </section>

      {/* Secondary Performance Metrics Strip */}
      <section className="grid grid-cols-2 md:grid-cols-5 border border-slate-800/90 bg-[#0F141D] rounded-md divide-y md:divide-y-0 md:divide-x divide-slate-800/90">
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-400">Next Trade Stake ({modeLabel})</div>
          <div className="text-lg font-mono-data font-medium text-sky-300 mt-0.5">
            {risk?.plannedStake && risk.plannedStake > 0
              ? `${fmtNum(risk.plannedStake)} ${currency}`
              : '—'}
          </div>
          <div className="text-[10px] text-slate-500 font-mono-data">
            {risk?.stakeMode === 'manual' ? 'Manual exact' : 'Auto 0.25%'}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-400">Total Closed Trades ({modeLabel})</div>
          <div className="text-lg font-mono-data font-medium text-slate-100 mt-0.5">
            {analytics?.totalClosedTrades ?? account?.stats.totalTrades ?? 0}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-400">Win Rate</div>
          <div className="text-lg font-mono-data font-medium text-slate-100 mt-0.5">
            {fmtNum(analytics?.winRatePct ?? account?.stats.winRatePct, 1)}%
            <span className="text-xs text-slate-500 ml-1.5">
              ({analytics?.wins ?? account?.stats.wins ?? 0}W / {analytics?.losses ?? account?.stats.losses ?? 0}L)
            </span>
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-400">Average Win / Loss</div>
          <div className="text-lg font-mono-data font-medium mt-0.5">
            <span className="text-emerald-400">{fmtSigned(analytics?.avgWin ?? 0)}</span>
            <span className="text-slate-600 mx-1.5">/</span>
            <span className="text-rose-400">{fmtSigned(analytics?.avgLoss ?? 0)}</span>
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] text-slate-400">Strategy Decision</div>
          <div className="text-lg font-mono-data font-medium text-slate-100 mt-0.5">
            {snapshot?.strategyIntelligence?.decision.replaceAll('_', ' ') ?? 'INITIALIZING'}
          </div>
        </div>
      </section>

      {/* Main Charts Row */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Live Market &amp; Barriers — {snapshot?.symbol || 'R_100'}
              </h2>
              <p className="text-[11px] text-slate-400 font-mono-data mt-0.5">
                Spot {fmtNum(snapshot?.latestTick?.quote, 4)} · {snapshot?.strategyIntelligence?.adaptiveRegime ?? 'ranging'} ·{' '}
                {snapshot?.dataQuality.tickRatePerMin ?? 0} ticks/min
              </p>
            </div>
            <button
              onClick={() => onNavigate('intelligence')}
              className="text-xs text-sky-400 hover:text-sky-300 inline-flex items-center gap-1 whitespace-nowrap"
            >
              Intelligence <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <TickBarrierChart
            ticks={snapshot?.recentTicks ?? []}
            highBarrier={highBarrier}
            lowBarrier={lowBarrier}
            height={220}
          />
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Cumulative Realised PnL ({modeLabel})
              </h2>
              <p className="text-[11px] text-slate-400 font-mono-data mt-0.5">
                Net {fmtSigned(analytics?.netPnl ?? account?.stats.netPnl)} {currency} · Expectancy {fmtSigned(analytics?.expectancy ?? 0, 3)}/trade
              </p>
            </div>
            <button
              onClick={() => onNavigate('analytics')}
              className="text-xs text-sky-400 hover:text-sky-300 inline-flex items-center gap-1 whitespace-nowrap"
            >
              Analytics <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <EquityCurveChart points={analytics?.equityCurve ?? []} height={220} />
        </div>
      </section>

      {/* Active Position Strip + Recent Trades */}
      <section className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Open Position ({modeLabel})
              </h2>
              <button
                onClick={() => onNavigate('positions')}
                className="text-xs text-sky-400 hover:text-sky-300"
              >
                Open Desk
              </button>
            </div>
            {openContract && !openContract.isSold ? (
              <div className="divide-y divide-slate-800/80 text-xs font-mono-data">
                <div className="py-2 flex justify-between">
                  <span className="text-slate-400 font-sans">Contract ID</span>
                  <span className="text-slate-100">#{openContract.contractId}</span>
                </div>
                <div className="py-2 flex justify-between">
                  <span className="text-slate-400 font-sans">Lifecycle</span>
                  <span className="text-amber-300">
                    {lifecycleLabel(openContract.lifecycleState, openContract.awaitingReconciliation)}
                  </span>
                </div>
                <div className="py-2 flex justify-between">
                  <span className="text-slate-400 font-sans">Stake / Growth</span>
                  <span>
                    {fmtNum(openContract.buyPrice)} {openContract.currency} · {(openContract.growthRate * 100).toFixed(0)}%
                  </span>
                </div>
                <div className="py-2 flex justify-between">
                  <span className="text-slate-400 font-sans">Sell Offer</span>
                  <span>{openContract.bidPrice !== null ? fmtNum(openContract.bidPrice) : 'Awaiting offer'}</span>
                </div>
                <div className="py-2 flex justify-between">
                  <span className="text-slate-400 font-sans">Unrealised PnL</span>
                  <span className={pnlTextClass(unrealisedPnl)}>
                    {fmtSigned(unrealisedPnl)} {openContract.currency}
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-xs text-slate-400 space-y-2 py-2">
                <p>No active confirmed {modeLabel} contract.</p>
                <p className="text-slate-500">
                  Engine stage: <span className="font-mono-data text-slate-300 uppercase">{account?.execution.stage.replaceAll('_', ' ') ?? 'idle'}</span>
                </p>
                <p className="text-slate-400 leading-relaxed">
                  {account?.execution.message || 'Monitoring live ticks and reference barriers.'}
                </p>
              </div>
            )}
          </div>
          <div className="pt-2 border-t border-slate-800/80 text-[11px] text-slate-500">
            DEMO and LIVE records are strictly isolated. Never combined.
          </div>
        </div>

        <div className="xl:col-span-2 bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800/90 flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Recent Trade Activity ({modeLabel})
            </h2>
            <button
              onClick={() => onNavigate('history')}
              className="text-xs text-sky-400 hover:text-sky-300"
            >
              View Full Ledger
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono-data">
              <thead className="border-b border-slate-800 text-slate-400 font-sans">
                <tr>
                  <th className="py-2 px-4 font-medium">Contract ID</th>
                  <th className="py-2 px-3 font-medium">Closed</th>
                  <th className="py-2 px-3 font-medium">Symbol</th>
                  <th className="py-2 px-3 font-medium text-right">Stake</th>
                  <th className="py-2 px-3 font-medium">Exit Reason</th>
                  <th className="py-2 px-4 font-medium text-right">Net PnL</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {recentTrades.map((t) => (
                  <tr key={t.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 text-slate-200 whitespace-nowrap">#{t.contractId}</td>
                    <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap">
                      {fmtDateTime(t.exitTime ?? t.entryTime)}
                    </td>
                    <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                      {t.symbol} · {(t.growthRate * 100).toFixed(0)}%
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                      {fmtNum(t.stake)}
                    </td>
                    <td className="py-2.5 px-3 font-sans text-slate-400 whitespace-nowrap">
                      {t.exitAction ?? t.outcome}
                    </td>
                    <td className={`py-2.5 px-4 text-right font-medium whitespace-nowrap ${pnlTextClass(t.profit)}`}>
                      {t.profit === null ? 'Open' : fmtSigned(t.profit)}
                    </td>
                  </tr>
                ))}
                {recentTrades.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-slate-500 font-sans">
                      No confirmed trades recorded in {modeLabel} mode yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
