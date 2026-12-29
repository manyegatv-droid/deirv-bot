import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { LearningReport } from '../../engine/learningEngine';
import { safeFetchJson } from '../config';

export function LearningPanel({
  authToken,
  mode = 'demo',
}: {
  authToken?: string | null;
  mode?: 'demo' | 'live';
}) {
  const [report, setReport] = useState<LearningReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    safeFetchJson<{ ok?: boolean; report?: LearningReport }>(
      `/api/learning/report?mode=${mode}`
    )
      .then((res) => {
        if (res.ok && res.data?.ok && res.data.report) setReport(res.data.report);
        else if (res.error) setStatusMsg(res.error);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const applyWeights = async () => {
    setStatusMsg(null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const res = await safeFetchJson<{ message?: string; error?: string }>(
      '/api/learning/apply-weights',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode }),
      }
    );
    setStatusMsg(res.data?.message || res.error || 'Done');
    load();
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-100">
            Local Statistical Learning Engine — {mode.toUpperCase()}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            {report?.engineType || 'Zero paid AI APIs — runs locally with explainable statistical rules'}
          </p>
        </div>
        <button
          onClick={load}
          disabled={loading}
          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Analysis
        </button>
      </div>

      {statusMsg && (
        <div className="bg-[#111827] border border-slate-700 rounded-md px-4 py-2.5 text-xs text-slate-200">
          {statusMsg}
        </div>
      )}

      {report && (
        <>
          {/* Pattern Analysis KPIs */}
          <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400">Volatility Class</div>
              <div className="text-lg font-semibold capitalize text-slate-100 mt-1">
                {report.patternAnalysis.volatilityClass.replaceAll('_', ' ')}
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono-data">
                Sample: {report.patternAnalysis.sampleSize} ticks
              </div>
            </div>

            <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400">Serial Tendency (Lag-1)</div>
              <div className="text-lg font-semibold capitalize text-slate-100 mt-1">
                {report.patternAnalysis.tendency.replaceAll('_', ' ')}
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono-data">
                r = {report.patternAnalysis.autocorrelationLag1.toFixed(3)}
              </div>
            </div>

            <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400">False-Breakout Rate</div>
              <div className="text-lg font-mono-data font-semibold text-amber-300 mt-1">
                {report.patternAnalysis.falseBreakoutRatePct}%
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono-data">
                {report.patternAnalysis.falseBreakoutCount} snap-back break(s)
              </div>
            </div>

            <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400">Excursion P90 / Max</div>
              <div className="text-lg font-mono-data font-semibold text-slate-100 mt-1">
                {report.patternAnalysis.excursionP90Pct.toFixed(4)}%
              </div>
              <div className="text-xs text-slate-500 mt-1 font-mono-data">
                Max: {report.patternAnalysis.excursionMaxPct.toFixed(4)}%
              </div>
            </div>
          </section>

          {/* Daily Learning Summary & Weight Recommender */}
          <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-3">
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Daily Learning Summary
              </h3>
              <ul className="space-y-2 text-xs text-slate-300 leading-relaxed">
                {report.dailySummaryText.map((line, i) => (
                  <li key={i}>• {line}</li>
                ))}
              </ul>
              <p className="text-[11px] text-slate-500 border-t border-slate-800 pt-2.5">
                {report.disclaimer}
              </p>
            </div>

            <div className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-display text-sm font-semibold text-slate-100">
                  Adaptive Weight Recommender
                </h3>
                <button
                  onClick={applyWeights}
                  disabled={!report.weightRecommendation.eligible}
                  className="px-3 py-1.5 bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-xs font-medium rounded-md whitespace-nowrap"
                >
                  Apply Suggestion
                </button>
              </div>
              <p className="text-xs text-slate-300">{report.weightRecommendation.reason}</p>
              {report.weightRecommendation.adjustments.length > 0 && (
                <div className="divide-y divide-slate-800 text-xs font-mono-data">
                  {report.weightRecommendation.adjustments.map((adj) => (
                    <div key={adj.category} className="py-2 flex justify-between gap-2">
                      <span className="text-slate-300 font-sans">
                        {adj.category.replaceAll('_', ' ')}
                      </span>
                      <span className={adj.delta >= 0 ? 'text-emerald-400' : 'text-amber-400'}>
                        {adj.delta >= 0 ? `+${adj.delta}` : adj.delta} ({adj.rationale})
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <p className="text-[11px] text-slate-500 border-t border-slate-800 pt-2.5">
                {report.weightRecommendation.safetyNote}
              </p>
            </div>
          </section>

          {/* Strategy Performance & Score Calibration */}
          <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800">
                <h3 className="font-display text-sm font-semibold text-slate-100">
                  Strategy-by-Strategy Performance
                </h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40">
                    <tr>
                      <th className="py-2.5 px-4 font-medium">Strategy</th>
                      <th className="py-2.5 px-4 font-medium text-right">Agreed</th>
                      <th className="py-2.5 px-4 font-medium text-right">Win %</th>
                      <th className="py-2.5 px-4 font-medium text-right">Avg PnL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 font-mono-data">
                    {report.strategyPerformance.map((s) => (
                      <tr key={s.strategyName}>
                        <td className="py-2.5 px-4 text-slate-200 font-sans">{s.strategyName}</td>
                        <td className="py-2.5 px-4 text-right">{s.tradesAgreed}</td>
                        <td className="py-2.5 px-4 text-right">{s.winRateWhenAgreedPct}%</td>
                        <td className="py-2.5 px-4 text-right">{s.avgPnlWhenAgreed.toFixed(2)}</td>
                      </tr>
                    ))}
                    {report.strategyPerformance.length === 0 && (
                      <tr>
                        <td colSpan={4} className="py-8 text-center text-slate-500 font-sans">
                          No closed trades recorded yet. Connect a demo Deriv token to build verified statistics.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800">
                <h3 className="font-display text-sm font-semibold text-slate-100">
                  Ensemble Score Calibration
                </h3>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40">
                  <tr>
                    <th className="py-2.5 px-4 font-medium">Score Bucket</th>
                    <th className="py-2.5 px-4 font-medium text-right">Trades</th>
                    <th className="py-2.5 px-4 font-medium text-right">Win %</th>
                    <th className="py-2.5 px-4 font-medium text-right">Net PnL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono-data">
                  {report.scoreBuckets.map((b) => (
                    <tr key={b.bucket}>
                      <td className="py-2.5 px-4 text-slate-200">{b.bucket}</td>
                      <td className="py-2.5 px-4 text-right">{b.trades}</td>
                      <td className="py-2.5 px-4 text-right">{b.winRatePct}%</td>
                      <td className="py-2.5 px-4 text-right">{b.netPnl.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
