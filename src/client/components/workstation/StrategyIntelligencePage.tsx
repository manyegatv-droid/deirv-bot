import { CheckCircle2, XCircle } from 'lucide-react';
import type {
  AnalyticsBundle,
  EngineSnapshot,
  StrategyScoreComponents,
  TradingMode,
} from '../../../shared/types';
import { BarrierCorridorBar } from './Charts';
import { fmtNum, fmtSigned, fmtTime, pnlTextClass } from './format';

interface StrategyIntelligencePageProps {
  snapshot: EngineSnapshot | null;
  analytics: AnalyticsBundle | null;
  activeMode: TradingMode;
}

const COMPONENT_LABELS: Array<{ key: keyof StrategyScoreComponents; label: string }> = [
  { key: 'barrierSafety', label: 'Barrier Safety' },
  { key: 'momentumQuality', label: 'Momentum Quality' },
  { key: 'volatilitySuitability', label: 'Volatility Suitability' },
  { key: 'regimeSuitability', label: 'Market Regime Suitability' },
  { key: 'priceStability', label: 'Price Stability' },
  { key: 'proposalQuality', label: 'Proposal Quality' },
];

export function StrategyIntelligencePage({
  snapshot,
  analytics,
  activeMode,
}: StrategyIntelligencePageProps) {
  const intel = snapshot?.strategyIntelligence ?? null;
  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';

  if (!intel) {
    return (
      <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-8 text-center text-xs text-slate-400">
        Awaiting live Deriv ticks to compute Strategy Intelligence 2.0 snapshot...
      </div>
    );
  }

  const decisionClass =
    intel.decision === 'BUY_CANDIDATE'
      ? 'text-emerald-400'
      : intel.decision === 'REJECTED'
        ? 'text-rose-400'
        : 'text-amber-300';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/90 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-100">
            Strategy Intelligence — {intel.symbol}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5 font-mono-data">
            {intel.strategyVersion} · Updated {fmtTime(intel.evaluatedAt)} · Hard filters override score
          </p>
        </div>
        <div className="text-right font-mono-data">
          <div className="text-[11px] font-sans text-slate-400">Current Decision</div>
          <div className={`text-lg font-semibold ${decisionClass}`}>
            {intel.decision.replaceAll('_', ' ')}
          </div>
        </div>
      </div>

      {/* Top Market Regime & Score Summary */}
      <section className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Entry Quality Score</div>
          <div className="text-2xl font-mono-data font-semibold text-slate-100 mt-1">
            {fmtNum(intel.entryScore, 1)}
            <span className="text-sm text-slate-500"> / 100</span>
          </div>
          <div className="text-[10px] text-slate-500 mt-1">
            NOT a win probability
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Market Regime</div>
          <div className={`text-xl font-mono-data font-semibold mt-1 capitalize ${intel.adaptiveRegime === 'ranging' ? 'text-emerald-400' : intel.adaptiveRegime === 'unstable' ? 'text-rose-400' : 'text-amber-300'}`}>
            {intel.adaptiveRegime}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            Autocorr {fmtSigned(intel.regimeDetails.autocorrelationLag1, 2)}
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Volatility State</div>
          <div className={`text-xl font-mono-data font-semibold mt-1 capitalize ${intel.volatility.state === 'spike' ? 'text-rose-400' : intel.volatility.state === 'expanding' ? 'text-amber-300' : 'text-slate-100'}`}>
            {intel.volatility.state}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono-data">
            {fmtNum(intel.volatility.expansionRatio, 2)}x baseline
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Tick Velocity</div>
          <div className="text-xl font-mono-data font-semibold text-slate-100 mt-1">
            {fmtNum(intel.momentum.tickVelocity, 4)}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 capitalize">
            {intel.momentum.movementDirection.replaceAll('_', ' ')} ({intel.barriers.nearestBarrier})
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Hard Safety Blocks</div>
          <div className={`text-2xl font-mono-data font-semibold mt-1 ${intel.hardRejections.length > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
            {intel.hardRejections.length}
            <span className="text-sm text-slate-500"> / {intel.hardFilters.length}</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            Independent of score
          </div>
        </div>
      </section>

      {/* Live Decision Explanation & Barrier Corridor */}
      <section className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Decision Rationale &amp; Barrier Position
          </h3>
          <span className="text-[11px] font-mono-data text-slate-400">
            Upper dist: {fmtNum(intel.barriers.distToUpperAbs, 4)} · Lower dist: {fmtNum(intel.barriers.distToLowerAbs, 4)} · Recent breaches (30t): {intel.barriers.recentBreaches}
          </span>
        </div>

        <BarrierCorridorBar
          spot={intel.barriers.spot}
          lowBarrier={intel.barriers.lowBarrier}
          highBarrier={intel.barriers.highBarrier}
          bufferPct={snapshot?.barrierScalper?.config.minBreachBufferPct ?? 12}
        />

        <div className="space-y-1.5 pt-2 border-t border-slate-800/80 text-xs text-slate-300">
          {intel.reasons.map((r, i) => (
            <div key={i} className="leading-relaxed">
              {r}
            </div>
          ))}
        </div>
        <p className="text-[11px] text-slate-500">
          {intel.scoreDisclaimer}
        </p>
      </section>

      {/* 6 Score Components + 10 Hard Safety Filters */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3.5">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Score Breakdown (6 Components)
          </h3>
          <div className="space-y-3">
            {COMPONENT_LABELS.map(({ key, label }) => {
              const val = intel.components[key];
              const weight = intel.weights[key];
              const barColor =
                val >= 75 ? 'bg-emerald-500' : val >= 45 ? 'bg-amber-500' : 'bg-rose-500';
              return (
                <div key={key} className="space-y-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-300">{label}</span>
                    <span className="font-mono-data text-slate-200">
                      {fmtNum(val, 1)} <span className="text-slate-500">(w:{weight})</span>
                    </span>
                  </div>
                  <div className="h-1.5 rounded bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full rounded ${barColor}`}
                      style={{ width: `${Math.min(100, Math.max(0, val))}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <div className="text-[11px] text-slate-500 pt-2 border-t border-slate-800/80">
            Baseline heuristic weights (not claimed optimal). Last trade context:{' '}
            {intel.previousTradeContext.recentClosedCount} closed, {intel.previousTradeContext.recentWins}W/{intel.previousTradeContext.recentLosses}L recent.
          </div>
        </div>

        <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Independent Hard Safety Filters
          </h3>
          <div className="divide-y divide-slate-800/70 text-xs">
            {intel.hardFilters.map((f) => (
              <div key={f.id} className="py-2 flex items-start justify-between gap-3">
                <div className="flex items-start gap-2 min-w-0">
                  {f.passed ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="text-slate-200 font-medium">{f.label}</div>
                    <div className="text-[11px] text-slate-400 leading-snug">{f.reason}</div>
                  </div>
                </div>
                <span className={`font-mono-data text-[10px] font-semibold uppercase shrink-0 ${f.passed ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {f.passed ? 'PASS' : 'BLOCK'}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Walk-Forward Validation & Empirical Insights (DEMO/LIVE Isolated) */}
      {analytics && (
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Walk-Forward Validation ({modeLabel})
              </h3>
              <span className={`text-[11px] font-mono-data ${analytics.walkForward.leakageCheckPassed ? 'text-emerald-400' : 'text-rose-400'}`}>
                {analytics.walkForward.leakageCheckPassed ? 'No Leakage' : 'Check Ordering'}
              </span>
            </div>
            <p className="text-xs text-slate-400">{analytics.walkForward.reason}</p>
            <div className="grid grid-cols-2 gap-3 text-xs font-mono-data pt-1">
              <div className="border border-slate-800 rounded p-3">
                <div className="text-[10px] font-sans text-slate-400 uppercase">In-Sample (70%)</div>
                <div className="text-slate-100 mt-1">{analytics.walkForward.inSample.trades} trades · {analytics.walkForward.inSample.winRatePct}% win</div>
                <div className={`mt-0.5 ${pnlTextClass(analytics.walkForward.inSample.netPnl)}`}>
                  PnL {fmtSigned(analytics.walkForward.inSample.netPnl)} · Exp {fmtSigned(analytics.walkForward.inSample.expectancy, 3)}
                </div>
              </div>
              <div className="border border-slate-800 rounded p-3">
                <div className="text-[10px] font-sans text-slate-400 uppercase">Out-of-Sample (30%)</div>
                <div className="text-slate-100 mt-1">{analytics.walkForward.outOfSample.trades} trades · {analytics.walkForward.outOfSample.winRatePct}% win</div>
                <div className={`mt-0.5 ${pnlTextClass(analytics.walkForward.outOfSample.netPnl)}`}>
                  PnL {fmtSigned(analytics.walkForward.outOfSample.netPnl)} · Exp {fmtSigned(analytics.walkForward.outOfSample.expectancy, 3)}
                </div>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">{analytics.walkForward.note}</p>
          </div>

          <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3">
            <h3 className="font-display text-sm font-semibold text-slate-100">
              Empirical Entry Insights ({modeLabel})
            </h3>
            <p className="text-xs text-slate-400">{analytics.insights.note}</p>
            <div className="divide-y divide-slate-800/70 text-xs font-mono-data">
              {analytics.insights.upperVsLower.map((seg) => (
                <div key={seg.key} className="py-2 flex justify-between gap-2">
                  <span className="font-sans text-slate-300">{seg.label}</span>
                  <span>
                    {seg.trades} trades · {seg.winRatePct}% ·{' '}
                    <span className={pnlTextClass(seg.netPnl)}>{fmtSigned(seg.netPnl)}</span>
                  </span>
                </div>
              ))}
              {analytics.insights.volatilityBreachBuckets.map((b) => (
                <div key={b.bucket} className="py-2 flex justify-between gap-2">
                  <span className="font-sans text-slate-400">{b.bucket}</span>
                  <span>
                    {b.breaches}/{b.trades} breaches ({b.breachRatePct}%)
                  </span>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Decision History Table */}
      <section className="bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-800/90 flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Recent Market-Analysis &amp; Decision History
          </h3>
          <span className="text-xs font-mono-data text-slate-500">
            {intel.decisionHistory.length} event(s)
          </span>
        </div>
        <div className="overflow-x-auto max-h-80">
          <table className="w-full text-left text-xs font-mono-data">
            <thead className="border-b border-slate-800 text-slate-400 font-sans bg-slate-900/40 sticky top-0">
              <tr>
                <th className="py-2 px-4 font-medium">Time</th>
                <th className="py-2 px-3 font-medium">Decision</th>
                <th className="py-2 px-3 font-medium">Regime</th>
                <th className="py-2 px-3 font-medium text-right">Score</th>
                <th className="py-2 px-3 font-medium text-right">Blocks</th>
                <th className="py-2 px-4 font-medium">Primary Reason</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {intel.decisionHistory.map((e) => (
                <tr key={e.id} className="hover:bg-slate-800/30">
                  <td className="py-2 px-4 text-slate-500 whitespace-nowrap">{fmtTime(e.timestamp)}</td>
                  <td className={`py-2 px-3 whitespace-nowrap font-semibold ${e.decision === 'BUY_CANDIDATE' ? 'text-emerald-400' : e.decision === 'REJECTED' ? 'text-rose-400' : 'text-amber-300'}`}>
                    {e.decision.replaceAll('_', ' ')}
                  </td>
                  <td className="py-2 px-3 text-slate-300 capitalize whitespace-nowrap">{e.regime}</td>
                  <td className="py-2 px-3 text-right text-slate-200 whitespace-nowrap">{fmtNum(e.score, 1)}</td>
                  <td className="py-2 px-3 text-right text-slate-300 whitespace-nowrap">{e.hardBlockCount}</td>
                  <td className="py-2 px-4 font-sans text-slate-300">{e.primaryReason}</td>
                </tr>
              ))}
              {intel.decisionHistory.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500 font-sans">
                    Decision events appear as live ticks are evaluated.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
