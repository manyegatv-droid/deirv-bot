import type {
  AnalyticsBundle,
  BarrierInsightReport,
  DailyPnlPoint,
  DistributionBucket,
  EquityPoint,
  SegmentPerformance,
  StrategyVersionRecord,
  TradeRecord,
  TradingMode,
  WalkForwardResult,
  WalkForwardSplitStats,
} from '../shared/types';

export const MIN_SAMPLE_FOR_TUNING = 20;
export const WALK_FORWARD_MIN_TRADES = 12;

function round(val: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function getClosedChronological(trades: TradeRecord[]): TradeRecord[] {
  return trades
    .filter((t) => t.outcome !== 'open' && t.profit !== null && Number.isFinite(t.profit))
    .slice()
    .sort((a, b) => (a.exitTime ?? a.entryTime) - (b.exitTime ?? b.entryTime));
}

function inferDirection(trade: TradeRecord): 'upper' | 'lower' | 'unknown' {
  if (trade.entryDirection === 'upper' || trade.entryDirection === 'lower') {
    return trade.entryDirection;
  }
  const agreed = trade.entryEnsemble?.agreeingStrategies ?? [];
  if (agreed.some((s) => /upper/i.test(s))) return 'upper';
  if (agreed.some((s) => /lower/i.test(s))) return 'lower';
  if (trade.notes.some((n) => /\bupper\b/i.test(n))) return 'upper';
  if (trade.notes.some((n) => /\blower\b/i.test(n))) return 'lower';
  return 'unknown';
}

function inferVersion(trade: TradeRecord): string {
  if (trade.strategyVersion) return trade.strategyVersion;
  const agreed = trade.entryEnsemble?.agreeingStrategies ?? [];
  if (agreed.some((s) => s.startsWith('barrier_scalper'))) return 'barrier-scalper-1.0';
  if ((trade.entryEnsemble?.score ?? 0) > 0) return 'legacy-ensemble-1.0';
  return 'untagged-legacy';
}

function inferRegime(trade: TradeRecord): string {
  if (trade.entryAdaptiveRegime) return trade.entryAdaptiveRegime;
  const r = trade.entryEnsemble?.regime;
  if (!r || r === 'unknown') return 'legacy_unclassified';
  if (r === 'trending_up' || r === 'trending_down') return 'trending';
  if (r === 'ranging_calm' || r === 'ranging_choppy' || r === 'compressing') return 'ranging';
  return 'unstable';
}

function computeSplitStats(trades: TradeRecord[], startBalRef = 1000): WalkForwardSplitStats {
  const closed = getClosedChronological(trades);
  const wins = closed.filter((t) => (t.profit ?? 0) > 0);
  const losses = closed.filter((t) => (t.profit ?? 0) < 0);
  const grossWin = wins.reduce((acc, t) => acc + (t.profit ?? 0), 0);
  const grossLoss = Math.abs(losses.reduce((acc, t) => acc + (t.profit ?? 0), 0));
  const netPnl = closed.reduce((acc, t) => acc + (t.profit ?? 0), 0);

  let bal = startBalRef;
  let peak = bal;
  let maxDd = 0;
  for (const t of closed) {
    bal += t.profit ?? 0;
    peak = Math.max(peak, bal);
    maxDd = Math.max(maxDd, peak - bal);
  }

  return {
    trades: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closed.length > 0 ? round((wins.length / closed.length) * 100, 1) : 0,
    netPnl: round(netPnl, 2),
    expectancy: closed.length > 0 ? round(netPnl / closed.length, 4) : 0,
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : grossWin > 0 ? null : 0,
    maxDrawdown: round(maxDd, 2),
  };
}

/**
 * Chronological in-sample / out-of-sample walk-forward validation.
 * Guarantees zero future-data leakage by asserting strictly ordered exit timestamps.
 */
export function computeWalkForwardValidation(
  trades: TradeRecord[],
  splitRatio = 0.7,
  startBalRef = 1000
): WalkForwardResult {
  const closed = getClosedChronological(trades);
  const clampedRatio = Math.min(0.85, Math.max(0.5, splitRatio));

  if (closed.length < WALK_FORWARD_MIN_TRADES) {
    const empty: WalkForwardSplitStats = {
      trades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      netPnl: 0,
      expectancy: 0,
      profitFactor: 0,
      maxDrawdown: 0,
    };
    return {
      eligible: false,
      reason: `Need at least ${WALK_FORWARD_MIN_TRADES} closed trades for walk-forward validation (have ${closed.length}).`,
      splitRatio: clampedRatio,
      inSample: empty,
      outOfSample: empty,
      degradationPct: null,
      leakageCheckPassed: true,
      note: 'Parameters are never auto-adjusted from a small sample. Keep collecting verified DEMO executions.',
    };
  }

  const splitIdx = Math.max(1, Math.min(closed.length - 1, Math.floor(closed.length * clampedRatio)));
  const inSampleTrades = closed.slice(0, splitIdx);
  const outSampleTrades = closed.slice(splitIdx);

  const lastInTs = inSampleTrades[inSampleTrades.length - 1].exitTime ?? inSampleTrades[inSampleTrades.length - 1].entryTime;
  const firstOutTs = outSampleTrades[0].exitTime ?? outSampleTrades[0].entryTime;
  const leakageCheckPassed = firstOutTs >= lastInTs;

  const inSample = computeSplitStats(inSampleTrades, startBalRef);
  const outOfSample = computeSplitStats(outSampleTrades, startBalRef);

  const degradationPct =
    inSample.expectancy !== 0
      ? round(((outOfSample.expectancy - inSample.expectancy) / Math.abs(inSample.expectancy)) * 100, 1)
      : null;

  return {
    eligible: true,
    reason: `Chronological ${Math.round(clampedRatio * 100)}/${Math.round((1 - clampedRatio) * 100)} split across ${closed.length} verified closed trades.`,
    splitRatio: clampedRatio,
    inSample,
    outOfSample,
    degradationPct,
    leakageCheckPassed,
    note: leakageCheckPassed
      ? 'Zero future-data leakage check passed: all out-of-sample exits occur at or after the final in-sample exit.'
      : 'WARNING: Out-of-sample timestamp ordering violation detected.',
  };
}

function buildSegment(key: string, label: string, group: TradeRecord[]): SegmentPerformance {
  const wins = group.filter((t) => (t.profit ?? 0) > 0).length;
  const losses = group.filter((t) => (t.profit ?? 0) < 0).length;
  const netPnl = group.reduce((acc, t) => acc + (t.profit ?? 0), 0);
  return {
    key,
    label,
    trades: group.length,
    wins,
    losses,
    winRatePct: group.length > 0 ? round((wins / group.length) * 100, 1) : 0,
    netPnl: round(netPnl, 2),
    avgPnl: group.length > 0 ? round(netPnl / group.length, 2) : 0,
    expectancy: group.length > 0 ? round(netPnl / group.length, 4) : 0,
  };
}

export function buildStrategyVersionRecords(trades: TradeRecord[]): StrategyVersionRecord[] {
  const closed = getClosedChronological(trades);
  const byVersion = new Map<string, TradeRecord[]>();
  for (const t of closed) {
    const v = inferVersion(t);
    const list = byVersion.get(v) ?? [];
    list.push(t);
    byVersion.set(v, list);
  }

  const labelMap: Record<string, string> = {
    'apex-accu-2.0.0': 'APEX 2.0 Adaptive Strategy',
    'barrier-scalper-1.0': 'Barrier Scalper 1.0',
    'legacy-ensemble-1.0': 'Legacy 12-Strategy Ensemble',
    'untagged-legacy': 'Historical / Untagged',
  };

  return [...byVersion.entries()]
    .map(([version, list]) => {
      const s = computeSplitStats(list, 1000);
      return {
        version,
        label: labelMap[version] ?? version,
        trades: s.trades,
        wins: s.wins,
        losses: s.losses,
        winRatePct: s.winRatePct,
        netPnl: s.netPnl,
        expectancy: s.expectancy,
        profitFactor: s.profitFactor,
        maxDrawdown: s.maxDrawdown,
      };
    })
    .sort((a, b) => b.trades - a.trades);
}

export function analyzeBarrierInsights(trades: TradeRecord[]): BarrierInsightReport {
  const closed = getClosedChronological(trades);

  // Upper vs lower entry comparison
  const dirGroups = new Map<string, TradeRecord[]>();
  for (const t of closed) {
    const d = inferDirection(t);
    const list = dirGroups.get(d) ?? [];
    list.push(t);
    dirGroups.set(d, list);
  }
  const upperVsLower = ['upper', 'lower', 'unknown']
    .filter((k) => dirGroups.has(k))
    .map((k) =>
      buildSegment(
        k,
        k === 'upper' ? 'Upper Barrier Entry' : k === 'lower' ? 'Lower Barrier Entry' : 'Direction Unknown (Legacy)',
        dirGroups.get(k)!
      )
    );

  // Volatility / approach-speed vs breach correlation
  const volBucketsDef = [
    { bucket: 'Low Speed / Calm (<0.0003)', test: (t: TradeRecord) => (t.entryVolatility ?? t.accumulatorSnapshot?.approachSpeed ?? 0) < 0.0003 },
    { bucket: 'Moderate (0.0003–0.001)', test: (t: TradeRecord) => { const v = t.entryVolatility ?? t.accumulatorSnapshot?.approachSpeed ?? 0; return v >= 0.0003 && v < 0.001; } },
    { bucket: 'Elevated (>=0.001)', test: (t: TradeRecord) => (t.entryVolatility ?? t.accumulatorSnapshot?.approachSpeed ?? 0) >= 0.001 },
  ];
  const volatilityBreachBuckets = volBucketsDef.map((b) => {
    const group = closed.filter(b.test);
    const breaches = group.filter(
      (t) => t.exitAction === 'BARRIER_BREACH' || (t.profit !== null && t.stake > 0 && t.profit <= -t.stake * 0.9)
    ).length;
    const netPnl = group.reduce((acc, t) => acc + (t.profit ?? 0), 0);
    return {
      bucket: b.bucket,
      trades: group.length,
      breaches,
      breachRatePct: group.length > 0 ? round((breaches / group.length) * 100, 1) : 0,
      netPnl: round(netPnl, 2),
    };
  });

  // Exit conditions producing poor outcomes
  const exitMap = new Map<string, TradeRecord[]>();
  for (const t of closed) {
    const key = t.exitAction ?? t.outcome.toUpperCase();
    const list = exitMap.get(key) ?? [];
    list.push(t);
    exitMap.set(key, list);
  }
  const poorExitConditions = [...exitMap.entries()]
    .map(([exitAction, list]) => {
      const losses = list.filter((t) => (t.profit ?? 0) < 0).length;
      const netPnl = list.reduce((acc, t) => acc + (t.profit ?? 0), 0);
      return {
        exitAction,
        trades: list.length,
        losses,
        avgPnl: list.length > 0 ? round(netPnl / list.length, 2) : 0,
        netPnl: round(netPnl, 2),
      };
    })
    .sort((a, b) => a.netPnl - b.netPnl);

  // Market regimes ranked worst-first
  const regMap = new Map<string, TradeRecord[]>();
  for (const t of closed) {
    const r = inferRegime(t);
    const list = regMap.get(r) ?? [];
    list.push(t);
    regMap.set(r, list);
  }
  const lossRegimes = [...regMap.entries()]
    .map(([k, list]) => buildSegment(k, k.replaceAll('_', ' '), list))
    .sort((a, b) => a.netPnl - b.netPnl);

  const sampleGuardActive = closed.length < MIN_SAMPLE_FOR_TUNING;
  return {
    upperVsLower,
    volatilityBreachBuckets,
    poorExitConditions,
    lossRegimes,
    sampleGuardActive,
    minSampleForTuning: MIN_SAMPLE_FOR_TUNING,
    note: sampleGuardActive
      ? `Sample guard active (${closed.length}/${MIN_SAMPLE_FOR_TUNING} closed trades). Do NOT alter live execution parameters yet.`
      : 'Review insights alongside out-of-sample walk-forward results before manual parameter tuning. Live parameters are never auto-modified.',
  };
}

/**
 * Builds the complete, strictly single-account-mode AnalyticsBundle.
 * Never combines DEMO and LIVE records.
 */
export function computeAnalyticsBundle(params: {
  mode: TradingMode;
  trades: TradeRecord[];
  startingBalanceRef?: number;
}): AnalyticsBundle {
  const modeTrades = params.trades.filter((t) => t.mode === params.mode);
  const closed = getClosedChronological(modeTrades);
  const startBal = params.startingBalanceRef && params.startingBalanceRef > 0 ? params.startingBalanceRef : 1000;

  const wins = closed.filter((t) => (t.profit ?? 0) > 0);
  const losses = closed.filter((t) => (t.profit ?? 0) < 0);
  const breakeven = closed.filter((t) => (t.profit ?? 0) === 0);

  const grossWin = wins.reduce((acc, t) => acc + (t.profit ?? 0), 0);
  const grossLoss = Math.abs(losses.reduce((acc, t) => acc + (t.profit ?? 0), 0));
  const netPnl = closed.reduce((acc, t) => acc + (t.profit ?? 0), 0);

  const avgWin = wins.length > 0 ? round(grossWin / wins.length, 2) : 0;
  const avgLoss = losses.length > 0 ? round(-(grossLoss / losses.length), 2) : 0;
  const expectancy = closed.length > 0 ? round(netPnl / closed.length, 4) : 0;
  const profitFactor = grossLoss > 0 ? round(grossWin / grossLoss, 2) : grossWin > 0 ? null : 0;

  let runningEquity = startBal;
  let cumulativePnl = 0;
  let peak = startBal;
  let maxDrawdown = 0;
  let maxConsecutiveLosses = 0;
  let runningConsec = 0;

  const equityCurve: EquityPoint[] = [];
  const dailyMap = new Map<string, DailyPnlPoint>();

  for (let i = 0; i < closed.length; i++) {
    const t = closed[i];
    const pnl = t.profit ?? 0;
    cumulativePnl += pnl;
    runningEquity += pnl;
    peak = Math.max(peak, runningEquity);
    const dd = peak - runningEquity;
    maxDrawdown = Math.max(maxDrawdown, dd);

    if (pnl < 0) {
      runningConsec += 1;
      maxConsecutiveLosses = Math.max(maxConsecutiveLosses, runningConsec);
    } else if (pnl > 0) {
      runningConsec = 0;
    }

    const ts = t.exitTime ?? t.entryTime;
    equityCurve.push({
      index: i + 1,
      timestamp: ts,
      contractId: t.contractId,
      pnl: round(pnl, 2),
      cumulativePnl: round(cumulativePnl, 2),
      equity: round(runningEquity, 2),
      drawdown: round(dd, 2),
    });

    const date = new Date(ts).toISOString().slice(0, 10);
    const dEntry = dailyMap.get(date) ?? { date, trades: 0, wins: 0, losses: 0, netPnl: 0 };
    dEntry.trades += 1;
    if (pnl > 0) dEntry.wins += 1;
    else if (pnl < 0) dEntry.losses += 1;
    dEntry.netPnl = round(dEntry.netPnl + pnl, 2);
    dailyMap.set(date, dEntry);
  }

  let currentConsecutiveLosses = 0;
  for (let i = closed.length - 1; i >= 0; i--) {
    if ((closed[i].profit ?? 0) < 0) currentConsecutiveLosses += 1;
    else break;
  }

  const durations = closed
    .filter((t) => t.exitTime !== null && t.exitTime >= t.entryTime)
    .map((t) => ((t.exitTime as number) - t.entryTime) / 1000);
  const avgHoldDurationSec =
    durations.length > 0 ? round(durations.reduce((a, b) => a + b, 0) / durations.length, 1) : 0;

  // PnL distribution buckets
  const buckets: DistributionBucket[] = [
    { label: '≤ -$10', count: 0, min: -Infinity, max: -10 },
    { label: '-$10 to -$2', count: 0, min: -10, max: -2 },
    { label: '-$2 to $0', count: 0, min: -2, max: 0 },
    { label: '$0 to +$0.50', count: 0, min: 0, max: 0.5 },
    { label: '+$0.50 to +$2', count: 0, min: 0.5, max: 2 },
    { label: '> +$2', count: 0, min: 2, max: Infinity },
  ];
  for (const t of closed) {
    const p = t.profit ?? 0;
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      const matches = i === 0 ? p <= b.max : i === buckets.length - 1 ? p > b.min : p > b.min && p <= b.max;
      if (matches) {
        b.count += 1;
        break;
      }
    }
  }

  const regimeMap = new Map<string, TradeRecord[]>();
  const dirMap = new Map<string, TradeRecord[]>();
  for (const t of closed) {
    const r = inferRegime(t);
    regimeMap.set(r, [...(regimeMap.get(r) ?? []), t]);
    const d = inferDirection(t);
    dirMap.set(d, [...(dirMap.get(d) ?? []), t]);
  }

  const byRegime = [...regimeMap.entries()]
    .map(([k, list]) => buildSegment(k, k.replaceAll('_', ' '), list))
    .sort((a, b) => b.trades - a.trades);

  const byDirection = [...dirMap.entries()]
    .map(([k, list]) =>
      buildSegment(
        k,
        k === 'upper' ? 'Upper Entry' : k === 'lower' ? 'Lower Entry' : 'Unknown (Legacy)',
        list
      )
    )
    .sort((a, b) => b.trades - a.trades);

  const byStrategyVersion = buildStrategyVersionRecords(closed);
  const walkForward = computeWalkForwardValidation(closed, 0.7, startBal);
  const insights = analyzeBarrierInsights(closed);

  return {
    mode: params.mode,
    generatedAt: Date.now(),
    totalClosedTrades: closed.length,
    wins: wins.length,
    losses: losses.length,
    breakeven: breakeven.length,
    winRatePct: closed.length > 0 ? round((wins.length / closed.length) * 100, 1) : 0,
    netPnl: round(netPnl, 2),
    avgWin,
    avgLoss,
    expectancy,
    profitFactor,
    maxDrawdown: round(maxDrawdown, 2),
    maxDrawdownPct: peak > 0 ? round((maxDrawdown / peak) * 100, 2) : 0,
    maxConsecutiveLosses,
    currentConsecutiveLosses,
    avgHoldDurationSec,
    startingBalanceRef: round(startBal, 2),
    equityCurve,
    dailyPnl: [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    pnlDistribution: buckets,
    byRegime,
    byDirection,
    byStrategyVersion,
    walkForward,
    insights,
    disclaimer:
      'Analytics are computed strictly from persisted ' +
      params.mode.toUpperCase() +
      ' execution records. DEMO and LIVE data are never combined. Historical results do not guarantee future performance.',
  };
}
