import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import type { ReportsBundle } from '../../engine/reports';
import type { TradeRecord } from '../../shared/types';
import { apiUrl, safeFetchJson } from '../config';

export function ReportsPanel({ mode = 'demo' }: { mode?: 'demo' | 'live' }) {
  const [bundle, setBundle] = useState<ReportsBundle | null>(null);
  const [trades, setTrades] = useState<TradeRecord[]>([]);

  useEffect(() => {
    safeFetchJson<{ ok?: boolean; summary?: ReportsBundle; trades?: TradeRecord[] }>(
      `/api/reports/summary?mode=${mode}`
    ).then((res) => {
      if (res.ok && res.data?.ok && res.data.summary) setBundle(res.data.summary);
      if (res.ok && Array.isArray(res.data?.trades)) setTrades(res.data.trades);
    });
  }, [mode]);

  const exportLink = (kind: 'trades' | 'daily' | 'logs' | 'risk', label: string) => (
    <a
      href={apiUrl(`/api/reports/export/${kind}?mode=${mode}`)}
      download
      className="px-3 py-1.5 bg-[#111827] hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-md text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
    >
      <Download className="w-3.5 h-3.5" />
      {label}
    </a>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-100">
            Trade Journal & Performance Reports — {mode.toUpperCase()}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Every {mode.toUpperCase()} trade records entry evidence, ensemble score, regime, and exit rationale.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {exportLink('trades', 'Trades CSV')}
          {exportLink('daily', 'Daily CSV')}
          {exportLink('risk', 'Risk Events CSV')}
          {exportLink('logs', 'API Logs CSV')}
        </div>
      </div>

      {/* Totals */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Closed Trades</div>
          <div className="text-2xl font-mono-data font-semibold text-slate-100 mt-1">
            {bundle?.totals.trades ?? 0}
          </div>
        </div>
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Win Rate</div>
          <div className="text-2xl font-mono-data font-semibold text-slate-100 mt-1">
            {bundle?.totals.winRatePct ?? 0}%
          </div>
        </div>
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Net PnL</div>
          <div
            className={`text-2xl font-mono-data font-semibold mt-1 ${
              (bundle?.totals.netPnl ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {(bundle?.totals.netPnl ?? 0) >= 0 ? '+' : ''}
            {(bundle?.totals.netPnl ?? 0).toFixed(2)}
          </div>
        </div>
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Max Drawdown</div>
          <div className="text-2xl font-mono-data font-semibold text-slate-100 mt-1">
            {(bundle?.totals.maxDrawdown ?? 0).toFixed(2)}
          </div>
        </div>
      </section>

      {/* Daily & Weekly Summaries */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-100">Daily Summaries</h3>
          </div>
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40">
              <tr>
                <th className="py-2.5 px-4 font-medium">Date</th>
                <th className="py-2.5 px-4 font-medium text-right">Trades</th>
                <th className="py-2.5 px-4 font-medium text-right">Win %</th>
                <th className="py-2.5 px-4 font-medium text-right">Net PnL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono-data">
              {(bundle?.daily ?? []).map((d) => (
                <tr key={d.periodKey}>
                  <td className="py-2.5 px-4 text-slate-200">{d.periodKey}</td>
                  <td className="py-2.5 px-4 text-right">{d.trades}</td>
                  <td className="py-2.5 px-4 text-right">{d.winRatePct}%</td>
                  <td className="py-2.5 px-4 text-right">{d.netPnl.toFixed(2)}</td>
                </tr>
              ))}
              {(bundle?.daily ?? []).length === 0 && (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500 font-sans">
                    No daily trade history recorded yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-100">Weekly Summaries</h3>
          </div>
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40">
              <tr>
                <th className="py-2.5 px-4 font-medium">Week</th>
                <th className="py-2.5 px-4 font-medium text-right">Trades</th>
                <th className="py-2.5 px-4 font-medium text-right">Win %</th>
                <th className="py-2.5 px-4 font-medium text-right">Net PnL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono-data">
              {(bundle?.weekly ?? []).map((w) => (
                <tr key={w.periodKey}>
                  <td className="py-2.5 px-4 text-slate-200">{w.periodKey}</td>
                  <td className="py-2.5 px-4 text-right">{w.trades}</td>
                  <td className="py-2.5 px-4 text-right">{w.winRatePct}%</td>
                  <td className="py-2.5 px-4 text-right">{w.netPnl.toFixed(2)}</td>
                </tr>
              ))}
              {(bundle?.weekly ?? []).length === 0 && (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500 font-sans">
                    No weekly trade history recorded yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Full Trade Journal */}
      <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800">
          <h3 className="font-display text-sm font-semibold text-slate-100">Trade Journal</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40">
              <tr>
                <th className="py-2.5 px-4 font-medium">Contract</th>
                <th className="py-2.5 px-4 font-medium">Market / GR</th>
                <th className="py-2.5 px-4 font-medium text-right">Stake</th>
                <th className="py-2.5 px-4 font-medium text-right">Score</th>
                <th className="py-2.5 px-4 font-medium text-right">PnL</th>
                <th className="py-2.5 px-4 font-medium">Exit Action & Rationale</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono-data">
              {trades.map((t) => (
                <tr key={t.id}>
                  <td className="py-2.5 px-4 text-slate-200 whitespace-nowrap">
                    #{t.contractId} · {t.mode}
                  </td>
                  <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">
                    {t.symbol} · {(t.growthRate * 100).toFixed(0)}%
                  </td>
                  <td className="py-2.5 px-4 text-right">{t.stake.toFixed(2)}</td>
                  <td className="py-2.5 px-4 text-right">{t.entryEnsemble.score.toFixed(1)}</td>
                  <td
                    className={`py-2.5 px-4 text-right ${
                      (t.profit ?? 0) > 0
                        ? 'text-emerald-400'
                        : (t.profit ?? 0) < 0
                          ? 'text-rose-400'
                          : 'text-slate-400'
                    }`}
                  >
                    {t.profit === null ? 'Open' : `${t.profit >= 0 ? '+' : ''}${t.profit.toFixed(2)}`}
                  </td>
                  <td className="py-2.5 px-4 text-slate-300 font-sans">
                    {t.exitAction || t.outcome}
                    {t.exitReasons[0] ? ` — ${t.exitReasons[0]}` : ''}
                  </td>
                </tr>
              ))}
              {trades.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-500 font-sans">
                    No executed demo or live trades yet. Set DERIV_API_TOKEN to record live demo executions.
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
