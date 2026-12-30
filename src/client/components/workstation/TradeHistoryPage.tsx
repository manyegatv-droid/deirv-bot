import { useEffect, useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import type { TradeRecord, TradingMode } from '../../../shared/types';
import { apiUrl, safeFetchJson } from '../../config';
import { fmtDateTime, fmtNum, fmtSigned, pnlTextClass, saleProceeds } from './format';

interface TradeHistoryPageProps {
  activeMode: TradingMode;
}

type OutcomeFilter = 'all' | 'win' | 'loss' | 'breakeven' | 'open';

export function TradeHistoryPage({ activeMode }: TradeHistoryPageProps) {
  const [trades, setTrades] = useState<TradeRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [outcome, setOutcome] = useState<OutcomeFilter>('all');

  useEffect(() => {
    let active = true;
    setLoading(true);
    safeFetchJson<{ ok?: boolean; trades?: TradeRecord[] }>(
      `/api/reports/summary?mode=${activeMode}`
    ).then((res) => {
      if (!active) return;
      if (res.ok && Array.isArray(res.data?.trades)) {
        setTrades(res.data.trades);
      }
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [activeMode]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return trades.filter((t) => {
      if (outcome !== 'all' && t.outcome !== outcome) return false;
      if (!q) return true;
      return (
        t.contractId.toLowerCase().includes(q) ||
        t.symbol.toLowerCase().includes(q) ||
        (t.exitAction ?? '').toLowerCase().includes(q) ||
        (t.strategyVersion ?? '').toLowerCase().includes(q)
      );
    });
  }, [trades, search, outcome]);

  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/90 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-100">
            Trade History — {modeLabel}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Authoritative {modeLabel} ledger with buy price, confirmed sale proceeds, exit reason, and net realised PnL.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={apiUrl(`/api/reports/export/trades?mode=${activeMode}`)}
            download
            className="px-3 py-1.5 bg-[#0F141D] hover:bg-slate-800 border border-slate-700 text-slate-200 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Export Trades CSV
          </a>
          <a
            href={apiUrl(`/api/reports/export/daily?mode=${activeMode}`)}
            download
            className="px-3 py-1.5 bg-[#0F141D] hover:bg-slate-800 border border-slate-700 text-slate-200 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Daily CSV
          </a>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full sm:w-80">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search contract ID, symbol, exit reason..."
            className="w-full bg-[#0F141D] border border-slate-700 rounded pl-9 pr-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400"
          />
        </div>

        <div className="inline-flex items-center gap-1 p-1 bg-[#0F141D] border border-slate-800 rounded text-xs">
          {(['all', 'win', 'loss', 'breakeven', 'open'] as const).map((key) => (
            <button
              key={key}
              onClick={() => setOutcome(key)}
              className={`px-2.5 py-1 rounded capitalize font-medium transition-colors ${
                outcome === key ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {key}
            </button>
          ))}
        </div>
      </div>

      {/* Table */}
      <section className="bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono-data">
            <thead className="border-b border-slate-800 text-slate-400 font-sans bg-slate-900/40">
              <tr>
                <th className="py-2.5 px-4 font-medium">Contract ID</th>
                <th className="py-2.5 px-3 font-medium">Entry Time</th>
                <th className="py-2.5 px-3 font-medium">Exit Time</th>
                <th className="py-2.5 px-3 font-medium text-right">Growth</th>
                <th className="py-2.5 px-3 font-medium text-right">Entry Spot</th>
                <th className="py-2.5 px-3 font-medium text-right">Exit Spot</th>
                <th className="py-2.5 px-3 font-medium text-right">Buy Price</th>
                <th className="py-2.5 px-3 font-medium text-right">Proceeds</th>
                <th className="py-2.5 px-3 font-medium text-right">Net PnL</th>
                <th className="py-2.5 px-3 font-medium">Exit Reason</th>
                <th className="py-2.5 px-4 font-medium">Outcome</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {loading && (
                <tr>
                  <td colSpan={11} className="py-10 text-center text-slate-500 font-sans">
                    Loading {modeLabel} trade ledger...
                  </td>
                </tr>
              )}
              {!loading &&
                filtered.map((t) => {
                  const proceeds = saleProceeds(t);
                  return (
                    <tr key={t.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 text-slate-100 whitespace-nowrap">#{t.contractId}</td>
                      <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap">{fmtDateTime(t.entryTime)}</td>
                      <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap">{fmtDateTime(t.exitTime)}</td>
                      <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                        {(t.growthRate * 100).toFixed(0)}%
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                        {fmtNum(t.entrySpot, 4)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                        {fmtNum(t.exitSpot, 4)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                        {fmtNum(t.stake)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                        {proceeds !== null ? fmtNum(proceeds) : '—'}
                      </td>
                      <td className={`py-2.5 px-3 text-right font-semibold whitespace-nowrap ${pnlTextClass(t.profit)}`}>
                        {t.profit !== null ? fmtSigned(t.profit) : 'Open'}
                      </td>
                      <td className="py-2.5 px-3 font-sans text-slate-300 whitespace-nowrap">
                        {t.exitAction ?? '—'}
                      </td>
                      <td
                        className={`py-2.5 px-4 font-sans uppercase text-[11px] font-semibold whitespace-nowrap ${
                          t.outcome === 'win'
                            ? 'text-emerald-400'
                            : t.outcome === 'loss'
                              ? 'text-rose-400'
                              : 'text-slate-400'
                        }`}
                      >
                        {t.outcome}
                      </td>
                    </tr>
                  );
                })}
              {!loading && filtered.length === 0 && (
                <tr>
                  <td colSpan={11} className="py-10 text-center text-slate-500 font-sans">
                    No {modeLabel} trades match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="px-4 py-2.5 border-t border-slate-800/80 text-[11px] text-slate-500 font-mono-data">
          Showing {filtered.length} of {trades.length} persisted {modeLabel} record(s).
        </div>
      </section>
    </div>
  );
}
