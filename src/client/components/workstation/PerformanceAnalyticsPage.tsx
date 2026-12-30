import type { AnalyticsBundle, TradingMode } from '../../../shared/types';
import {
  DailyPnlChart,
  EquityCurveChart,
  WinLossDistributionChart,
} from './Charts';
import { fmtDuration, fmtNum, fmtSigned, pnlTextClass } from './format';

interface PerformanceAnalyticsPageProps {
  analytics: AnalyticsBundle | null;
  activeMode: TradingMode;
  loading: boolean;
}

export function PerformanceAnalyticsPage({
  analytics,
  activeMode,
  loading,
}: PerformanceAnalyticsPageProps) {
  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';

  if (loading && !analytics) {
    return (
      <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-8 text-center text-xs text-slate-400">
        Computing {modeLabel} performance analytics...
      </div>
    );
  }

  if (!analytics) {
    return (
      <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-8 text-center text-xs text-slate-400">
        Analytics unavailable for {modeLabel}.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/90 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-100">
            Performance Analytics — {modeLabel} Only
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Strictly computed from persisted {modeLabel} trades. DEMO and LIVE performance are never combined.
          </p>
        </div>
        <div className="text-xs font-mono-data text-slate-400">
          {analytics.totalClosedTrades} closed trade(s)
        </div>
      </div>

      {/* Primary KPI Grid */}
      <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Net Realised PnL</div>
          <div className={`text-xl font-mono-data font-semibold mt-1 ${pnlTextClass(analytics.netPnl)}`}>
            {fmtSigned(analytics.netPnl)}
          </div>
        </div>
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Expectancy / Trade</div>
          <div className={`text-xl font-mono-data font-semibold mt-1 ${pnlTextClass(analytics.expectancy)}`}>
            {fmtSigned(analytics.expectancy, 3)}
          </div>
        </div>
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Profit Factor</div>
          <div className="text-xl font-mono-data font-semibold text-slate-100 mt-1">
            {analytics.profitFactor === null ? '∞' : fmtNum(analytics.profitFactor, 2)}
          </div>
        </div>
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Max Drawdown</div>
          <div className="text-xl font-mono-data font-semibold text-rose-400 mt-1">
            {fmtNum(analytics.maxDrawdown)}
          </div>
        </div>
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Max Consec. Losses</div>
          <div className="text-xl font-mono-data font-semibold text-slate-100 mt-1">
            {analytics.maxConsecutiveLosses}
          </div>
        </div>
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-3.5">
          <div className="text-[11px] text-slate-400">Avg Hold Duration</div>
          <div className="text-xl font-mono-data font-semibold text-slate-100 mt-1">
            {fmtDuration(analytics.avgHoldDurationSec)}
          </div>
        </div>
      </section>

      {/* Equity Curve */}
      <section className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Cumulative Equity Curve ({modeLabel})
          </h3>
          <span className="text-xs font-mono-data text-slate-400">
            Win {analytics.wins} · Loss {analytics.losses} · BE {analytics.breakeven} ({analytics.winRatePct}%)
          </span>
        </div>
        <EquityCurveChart points={analytics.equityCurve} height={240} />
      </section>

      {/* Daily PnL + Distribution */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5">
          <h3 className="font-display text-sm font-semibold text-slate-100 mb-3">
            Daily Realised PnL
          </h3>
          <DailyPnlChart data={analytics.dailyPnl} height={200} />
        </div>
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5">
          <h3 className="font-display text-sm font-semibold text-slate-100 mb-3">
            Win / Loss Outcome Distribution
          </h3>
          <WinLossDistributionChart buckets={analytics.pnlDistribution} height={200} />
        </div>
      </section>

      {/* Breakdowns: Regime & Direction */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-800/90">
            <h3 className="font-display text-sm font-semibold text-slate-100">
              Performance by Market Regime
            </h3>
          </div>
          <table className="w-full text-left text-xs font-mono-data">
            <thead className="border-b border-slate-800 text-slate-400 font-sans">
              <tr>
                <th className="py-2 px-4 font-medium">Regime</th>
                <th className="py-2 px-3 font-medium text-right">Trades</th>
                <th className="py-2 px-3 font-medium text-right">Win %</th>
                <th className="py-2 px-3 font-medium text-right">Expectancy</th>
                <th className="py-2 px-4 font-medium text-right">Net PnL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {analytics.byRegime.map((r) => (
                <tr key={r.key}>
                  <td className="py-2.5 px-4 font-sans text-slate-200 capitalize">{r.label}</td>
                  <td className="py-2.5 px-3 text-right">{r.trades}</td>
                  <td className="py-2.5 px-3 text-right">{r.winRatePct}%</td>
                  <td className={`py-2.5 px-3 text-right ${pnlTextClass(r.expectancy)}`}>{fmtSigned(r.expectancy, 3)}</td>
                  <td className={`py-2.5 px-4 text-right font-semibold ${pnlTextClass(r.netPnl)}`}>{fmtSigned(r.netPnl)}</td>
                </tr>
              ))}
              {analytics.byRegime.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500 font-sans">
                    No regime data yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-800/90">
            <h3 className="font-display text-sm font-semibold text-slate-100">
              Performance by Entry Direction
            </h3>
          </div>
          <table className="w-full text-left text-xs font-mono-data">
            <thead className="border-b border-slate-800 text-slate-400 font-sans">
              <tr>
                <th className="py-2 px-4 font-medium">Direction</th>
                <th className="py-2 px-3 font-medium text-right">Trades</th>
                <th className="py-2 px-3 font-medium text-right">Win %</th>
                <th className="py-2 px-3 font-medium text-right">Expectancy</th>
                <th className="py-2 px-4 font-medium text-right">Net PnL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {analytics.byDirection.map((d) => (
                <tr key={d.key}>
                  <td className="py-2.5 px-4 font-sans text-slate-200">{d.label}</td>
                  <td className="py-2.5 px-3 text-right">{d.trades}</td>
                  <td className="py-2.5 px-3 text-right">{d.winRatePct}%</td>
                  <td className={`py-2.5 px-3 text-right ${pnlTextClass(d.expectancy)}`}>{fmtSigned(d.expectancy, 3)}</td>
                  <td className={`py-2.5 px-4 text-right font-semibold ${pnlTextClass(d.netPnl)}`}>{fmtSigned(d.netPnl)}</td>
                </tr>
              ))}
              {analytics.byDirection.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500 font-sans">
                    No direction data yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Strategy Version Performance */}
      <section className="bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-800/90">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Performance by Strategy Version
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono-data">
            <thead className="border-b border-slate-800 text-slate-400 font-sans">
              <tr>
                <th className="py-2 px-4 font-medium">Version</th>
                <th className="py-2 px-3 font-medium">Label</th>
                <th className="py-2 px-3 font-medium text-right">Trades</th>
                <th className="py-2 px-3 font-medium text-right">Win %</th>
                <th className="py-2 px-3 font-medium text-right">PF</th>
                <th className="py-2 px-3 font-medium text-right">Expectancy</th>
                <th className="py-2 px-3 font-medium text-right">Max DD</th>
                <th className="py-2 px-4 font-medium text-right">Net PnL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {analytics.byStrategyVersion.map((v) => (
                <tr key={v.version}>
                  <td className="py-2.5 px-4 text-slate-200 whitespace-nowrap">{v.version}</td>
                  <td className="py-2.5 px-3 font-sans text-slate-300 whitespace-nowrap">{v.label}</td>
                  <td className="py-2.5 px-3 text-right">{v.trades}</td>
                  <td className="py-2.5 px-3 text-right">{v.winRatePct}%</td>
                  <td className="py-2.5 px-3 text-right">{v.profitFactor === null ? '∞' : fmtNum(v.profitFactor, 2)}</td>
                  <td className={`py-2.5 px-3 text-right ${pnlTextClass(v.expectancy)}`}>{fmtSigned(v.expectancy, 3)}</td>
                  <td className="py-2.5 px-3 text-right text-rose-400">{fmtNum(v.maxDrawdown)}</td>
                  <td className={`py-2.5 px-4 text-right font-semibold ${pnlTextClass(v.netPnl)}`}>{fmtSigned(v.netPnl)}</td>
                </tr>
              ))}
              {analytics.byStrategyVersion.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500 font-sans">
                    No version history recorded yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <p className="text-[11px] text-slate-500">{analytics.disclaimer}</p>
    </div>
  );
}
