import type { LogEntry, TradeRecord } from '../shared/types';

export interface PeriodSummary {
  periodKey: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  grossProfit: number;
  grossLoss: number;
  avgStake: number;
}

export interface ReportsBundle {
  generatedAt: number;
  daily: PeriodSummary[];
  weekly: PeriodSummary[];
  totals: {
    trades: number;
    wins: number;
    losses: number;
    winRatePct: number;
    netPnl: number;
    maxDrawdown: number;
  };
}

function getDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function getWeekKey(ts: number): string {
  const d = new Date(ts);
  const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function aggregateByKey(trades: TradeRecord[], keyFn: (ts: number) => string): PeriodSummary[] {
  const buckets = new Map<string, TradeRecord[]>();
  for (const t of trades) {
    const key = keyFn(t.exitTime ?? t.entryTime);
    const list = buckets.get(key) ?? [];
    list.push(t);
    buckets.set(key, list);
  }
  return [...buckets.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([periodKey, list]) => {
      const wins = list.filter((t) => (t.profit ?? 0) > 0).length;
      const losses = list.filter((t) => (t.profit ?? 0) < 0).length;
      const grossProfit = list
        .filter((t) => (t.profit ?? 0) > 0)
        .reduce((a, t) => a + (t.profit ?? 0), 0);
      const grossLoss = list
        .filter((t) => (t.profit ?? 0) < 0)
        .reduce((a, t) => a + Math.abs(t.profit ?? 0), 0);
      const netPnl = list.reduce((a, t) => a + (t.profit ?? 0), 0);
      const avgStake = list.reduce((a, t) => a + t.stake, 0) / Math.max(1, list.length);
      return {
        periodKey,
        trades: list.length,
        wins,
        losses,
        winRatePct: list.length > 0 ? Math.round((wins / list.length) * 1000) / 10 : 0,
        netPnl: Math.round(netPnl * 100) / 100,
        grossProfit: Math.round(grossProfit * 100) / 100,
        grossLoss: Math.round(grossLoss * 100) / 100,
        avgStake: Math.round(avgStake * 100) / 100,
      };
    });
}

export function buildReportsBundle(trades: TradeRecord[]): ReportsBundle {
  const closed = trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
  const wins = closed.filter((t) => (t.profit ?? 0) > 0).length;
  const losses = closed.filter((t) => (t.profit ?? 0) < 0).length;
  const netPnl = Math.round(closed.reduce((a, t) => a + (t.profit ?? 0), 0) * 100) / 100;

  let running = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const t of [...closed].sort((a, b) => a.entryTime - b.entryTime)) {
    running += t.profit ?? 0;
    peak = Math.max(peak, running);
    maxDrawdown = Math.max(maxDrawdown, peak - running);
  }

  return {
    generatedAt: Date.now(),
    daily: aggregateByKey(closed, getDayKey),
    weekly: aggregateByKey(closed, getWeekKey),
    totals: {
      trades: closed.length,
      wins,
      losses,
      winRatePct: closed.length > 0 ? Math.round((wins / closed.length) * 1000) / 10 : 0,
      netPnl,
      maxDrawdown: Math.round(maxDrawdown * 100) / 100,
    },
  };
}

/** Neutralizes spreadsheet formula injection (CSV/Excel safety) and escapes RFC 4180 quotes. */
export function csvCell(value: unknown): string {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function tradesToCsv(trades: TradeRecord[]): string {
  const header = [
    'contract_id',
    'mode',
    'symbol',
    'growth_rate',
    'stake',
    'currency',
    'entry_time',
    'exit_time',
    'entry_spot',
    'exit_spot',
    'profit',
    'profit_pct',
    'outcome',
    'exit_action',
    'ticks_passed',
    'entry_score',
    'entry_regime',
    'agreeing_strategies',
    'exit_reasons',
  ];
  const rows = trades.map((t) =>
    [
      t.contractId,
      t.mode,
      t.symbol,
      t.growthRate,
      t.stake,
      t.currency,
      new Date(t.entryTime).toISOString(),
      t.exitTime ? new Date(t.exitTime).toISOString() : '',
      t.entrySpot,
      t.exitSpot ?? '',
      t.profit ?? '',
      t.profitPct ?? '',
      t.outcome,
      t.exitAction ?? '',
      t.ticksPassed,
      t.entryEnsemble.score,
      t.entryEnsemble.regime,
      t.entryEnsemble.agreeingStrategies.join(' | '),
      t.exitReasons.join(' | '),
    ]
      .map(csvCell)
      .join(',')
  );
  return [header.join(','), ...rows].join('\n');
}

export function logsToCsv(logs: LogEntry[]): string {
  const header = ['timestamp', 'level', 'category', 'message'];
  const rows = logs.map((l) =>
    [new Date(l.timestamp).toISOString(), l.level, l.category, l.message].map(csvCell).join(',')
  );
  return [header.join(','), ...rows].join('\n');
}

export function dailySummariesToCsv(daily: PeriodSummary[]): string {
  const header = ['date', 'trades', 'wins', 'losses', 'win_rate_pct', 'net_pnl', 'gross_profit', 'gross_loss', 'avg_stake'];
  const rows = daily.map((d) =>
    [d.periodKey, d.trades, d.wins, d.losses, d.winRatePct, d.netPnl, d.grossProfit, d.grossLoss, d.avgStake]
      .map(csvCell)
      .join(',')
  );
  return [header.join(','), ...rows].join('\n');
}
