import type {
  EnsembleWeights,
  MarketRegime,
  Tick,
  TradeRecord,
} from '../shared/types';
import { DEFAULT_ENSEMBLE_WEIGHTS } from './config';
import { absDeltas, clamp, mean, percentile, returns, stdDev } from './indicators';

export interface StrategyPerformanceStat {
  strategyName: string;
  tradesAgreed: number;
  winsWhenAgreed: number;
  lossesWhenAgreed: number;
  winRateWhenAgreedPct: number;
  avgPnlWhenAgreed: number;
  tradesAvoided: number;
}

export interface RegimePerformanceStat {
  regime: MarketRegime;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  avgPnl: number;
}

export interface ScoreBucketStat {
  bucket: string;
  trades: number;
  wins: number;
  winRatePct: number;
  netPnl: number;
}

export interface PatternAnalysis {
  sampleSize: number;
  autocorrelationLag1: number; // >0 trend persistence, <0 mean reversion
  tendency: 'mean_reverting' | 'random_walk' | 'persistent_trend' | 'insufficient_data';
  falseBreakoutCount: number;
  falseBreakoutRatePct: number;
  excursionP50Pct: number;
  excursionP90Pct: number;
  excursionMaxPct: number;
  volatilityClass: 'very_calm' | 'calm' | 'moderate' | 'elevated' | 'spike' | 'unknown';
  explanation: string[];
}

export interface WeightRecommendation {
  eligible: boolean;
  reason: string;
  sampleTrades: number;
  minTradesRequired: number;
  currentWeights: EnsembleWeights;
  recommendedWeights: EnsembleWeights;
  adjustments: Array<{
    category: keyof EnsembleWeights;
    delta: number;
    rationale: string;
  }>;
  safetyNote: string;
}

export interface LearningReport {
  generatedAt: number;
  engineType: 'Local Statistical / Explainable ML (Zero Paid APIs)';
  symbol: string;
  closedTradesAnalyzed: number;
  patternAnalysis: PatternAnalysis;
  strategyPerformance: StrategyPerformanceStat[];
  regimePerformance: RegimePerformanceStat[];
  scoreBuckets: ScoreBucketStat[];
  weightRecommendation: WeightRecommendation;
  dailySummaryText: string[];
  disclaimer: string;
}

const MIN_TRADES_FOR_ADAPTATION = 20;

/**
 * Local, transparent, zero-cost statistical & machine-learning engine.
 * - Zero paid APIs, cloud LLMs, or external inference services.
 * - Never overrides hard risk limits or reduces safety weight floors.
 */
export class LocalLearningEngine {
  analyzePatterns(ticks: Tick[]): PatternAnalysis {
    const prices = ticks.map((t) => t.quote);
    if (prices.length < 30) {
      return {
        sampleSize: prices.length,
        autocorrelationLag1: 0,
        tendency: 'insufficient_data',
        falseBreakoutCount: 0,
        falseBreakoutRatePct: 0,
        excursionP50Pct: 0,
        excursionP90Pct: 0,
        excursionMaxPct: 0,
        volatilityClass: 'unknown',
        explanation: ['Need at least 30 ticks for local statistical pattern classification.'],
      };
    }

    const rets = returns(prices);
    const vol = stdDev(rets);

    // Lag-1 autocorrelation of tick returns
    let autocorr = 0;
    if (rets.length >= 10) {
      const x = rets.slice(0, -1);
      const y = rets.slice(1);
      const mx = mean(x);
      const my = mean(y);
      let num = 0;
      let dx2 = 0;
      let dy2 = 0;
      for (let i = 0; i < x.length; i++) {
        const dx = x[i] - mx;
        const dy = y[i] - my;
        num += dx * dy;
        dx2 += dx * dx;
        dy2 += dy * dy;
      }
      const denom = Math.sqrt(dx2 * dy2);
      autocorr = denom > 0 ? clamp(num / denom, -1, 1) : 0;
    }

    let tendency: PatternAnalysis['tendency'] = 'random_walk';
    if (autocorr <= -0.15) tendency = 'mean_reverting';
    else if (autocorr >= 0.15) tendency = 'persistent_trend';

    // False-breakout detector: rolling 15-tick channel break that snaps back inside within 3 ticks
    let breakoutAttempts = 0;
    let falseBreakouts = 0;
    for (let i = 20; i < prices.length - 3; i++) {
      const window = prices.slice(i - 15, i);
      const hi = Math.max(...window);
      const lo = Math.min(...window);
      const curr = prices[i];
      if (curr > hi || curr < lo) {
        breakoutAttempts++;
        const next3 = prices.slice(i + 1, i + 4);
        const reverted = next3.some((p) => p <= hi && p >= lo);
        if (reverted) falseBreakouts++;
      }
    }
    const falseBreakoutRatePct =
      breakoutAttempts > 0 ? Math.round((falseBreakouts / breakoutAttempts) * 1000) / 10 : 0;

    // Absolute per-tick % excursions
    const excPcts = absDeltas(prices).map((d, i) => (prices[i] > 0 ? (d / prices[i]) * 100 : 0));
    const p50 = percentile(excPcts, 50);
    const p90 = percentile(excPcts, 90);
    const maxExc = excPcts.length > 0 ? Math.max(...excPcts) : 0;

    let volatilityClass: PatternAnalysis['volatilityClass'] = 'calm';
    if (vol < 0.00012) volatilityClass = 'very_calm';
    else if (vol < 0.00028) volatilityClass = 'calm';
    else if (vol < 0.00055) volatilityClass = 'moderate';
    else if (vol < 0.001) volatilityClass = 'elevated';
    else volatilityClass = 'spike';

    const explanation: string[] = [
      `Lag-1 return autocorrelation: ${autocorr.toFixed(3)} (${tendency.replaceAll('_', ' ')}).`,
      `Volatility classification: ${volatilityClass.replaceAll('_', ' ')} (std dev ${(vol * 100).toFixed(4)}%/tick).`,
      `Detected ${falseBreakouts} false breakout(s) out of ${breakoutAttempts} range tests (${falseBreakoutRatePct}%).`,
      `Excursion profile: P50 ${p50.toFixed(4)}%, P90 ${p90.toFixed(4)}%, Max ${maxExc.toFixed(4)}%.`,
    ];

    return {
      sampleSize: prices.length,
      autocorrelationLag1: Math.round(autocorr * 1000) / 1000,
      tendency,
      falseBreakoutCount: falseBreakouts,
      falseBreakoutRatePct,
      excursionP50Pct: Math.round(p50 * 10000) / 10000,
      excursionP90Pct: Math.round(p90 * 10000) / 10000,
      excursionMaxPct: Math.round(maxExc * 10000) / 10000,
      volatilityClass,
      explanation,
    };
  }

  analyzeStrategyPerformance(trades: TradeRecord[]): StrategyPerformanceStat[] {
    const closed = trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
    const map = new Map<
      string,
      { agreed: number; wins: number; losses: number; pnlSum: number; avoided: number }
    >();

    for (const t of closed) {
      for (const name of t.entryEnsemble.agreeingStrategies) {
        const entry = map.get(name) ?? { agreed: 0, wins: 0, losses: 0, pnlSum: 0, avoided: 0 };
        entry.agreed += 1;
        entry.pnlSum += t.profit ?? 0;
        if ((t.profit ?? 0) > 0) entry.wins += 1;
        else if ((t.profit ?? 0) < 0) entry.losses += 1;
        map.set(name, entry);
      }
      for (const name of t.entryEnsemble.avoidingStrategies) {
        const entry = map.get(name) ?? { agreed: 0, wins: 0, losses: 0, pnlSum: 0, avoided: 0 };
        entry.avoided += 1;
        map.set(name, entry);
      }
    }

    return [...map.entries()]
      .map(([strategyName, s]) => ({
        strategyName,
        tradesAgreed: s.agreed,
        winsWhenAgreed: s.wins,
        lossesWhenAgreed: s.losses,
        winRateWhenAgreedPct: s.agreed > 0 ? Math.round((s.wins / s.agreed) * 1000) / 10 : 0,
        avgPnlWhenAgreed: s.agreed > 0 ? Math.round((s.pnlSum / s.agreed) * 100) / 100 : 0,
        tradesAvoided: s.avoided,
      }))
      .sort((a, b) => b.tradesAgreed - a.tradesAgreed);
  }

  analyzeRegimePerformance(trades: TradeRecord[]): RegimePerformanceStat[] {
    const closed = trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
    const map = new Map<MarketRegime, { trades: number; wins: number; losses: number; net: number }>();

    for (const t of closed) {
      const r = t.entryEnsemble.regime;
      const entry = map.get(r) ?? { trades: 0, wins: 0, losses: 0, net: 0 };
      entry.trades += 1;
      entry.net += t.profit ?? 0;
      if ((t.profit ?? 0) > 0) entry.wins += 1;
      else if ((t.profit ?? 0) < 0) entry.losses += 1;
      map.set(r, entry);
    }

    return [...map.entries()].map(([regime, s]) => ({
      regime,
      trades: s.trades,
      wins: s.wins,
      losses: s.losses,
      winRatePct: s.trades > 0 ? Math.round((s.wins / s.trades) * 1000) / 10 : 0,
      netPnl: Math.round(s.net * 100) / 100,
      avgPnl: s.trades > 0 ? Math.round((s.net / s.trades) * 100) / 100 : 0,
    }));
  }

  analyzeScoreBuckets(trades: TradeRecord[]): ScoreBucketStat[] {
    const closed = trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
    const defs = [
      { label: '80-84', min: 80, max: 84.99 },
      { label: '85-89', min: 85, max: 89.99 },
      { label: '90-100', min: 90, max: 100 },
      { label: '<80 (legacy/sim)', min: 0, max: 79.99 },
    ];
    return defs.map((d) => {
      const group = closed.filter(
        (t) => t.entryEnsemble.score >= d.min && t.entryEnsemble.score <= d.max
      );
      const wins = group.filter((t) => (t.profit ?? 0) > 0).length;
      const net = group.reduce((acc, t) => acc + (t.profit ?? 0), 0);
      return {
        bucket: d.label,
        trades: group.length,
        wins,
        winRatePct: group.length > 0 ? Math.round((wins / group.length) * 1000) / 10 : 0,
        netPnl: Math.round(net * 100) / 100,
      };
    });
  }

  recommendWeights(
    trades: TradeRecord[],
    currentWeights: EnsembleWeights = DEFAULT_ENSEMBLE_WEIGHTS
  ): WeightRecommendation {
    const closed = trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
    if (closed.length < MIN_TRADES_FOR_ADAPTATION) {
      return {
        eligible: false,
        reason: `Need at least ${MIN_TRADES_FOR_ADAPTATION} closed verified trades before adjusting weights (have ${closed.length}).`,
        sampleTrades: closed.length,
        minTradesRequired: MIN_TRADES_FOR_ADAPTATION,
        currentWeights: { ...currentWeights },
        recommendedWeights: { ...currentWeights },
        adjustments: [],
        safetyNote:
          'Hard safety floors apply: barrier_safety >= 20%, volatility_suitability >= 15%. Learning can never weaken risk limits.',
      };
    }

    // Correlation between each component score and binary win outcome (bounded adjustment ±3 pts max)
    const keys = Object.keys(currentWeights) as Array<keyof EnsembleWeights>;
    const recommended: EnsembleWeights = { ...currentWeights };
    const adjustments: WeightRecommendation['adjustments'] = [];

    for (const key of keys) {
      const xs = closed.map((t) => t.entryEnsemble.componentScores[key] ?? 0);
      const ys = closed.map((t) => ((t.profit ?? 0) > 0 ? 1 : 0));
      const mx = mean(xs);
      const my = mean(ys);
      let num = 0;
      let dx2 = 0;
      let dy2 = 0;
      for (let i = 0; i < xs.length; i++) {
        num += (xs[i] - mx) * (ys[i] - my);
        dx2 += (xs[i] - mx) ** 2;
        dy2 += (ys[i] - my) ** 2;
      }
      const denom = Math.sqrt(dx2 * dy2);
      const corr = denom > 0 ? num / denom : 0;
      const rawDelta = Math.round(clamp(corr * 4, -3, 3) * 10) / 10;

      if (Math.abs(rawDelta) >= 0.5) {
        const floor =
          key === 'barrier_safety' ? 20 : key === 'volatility_suitability' ? 15 : 5;
        const proposed = Math.max(floor, recommended[key] + rawDelta);
        const appliedDelta = Math.round((proposed - recommended[key]) * 10) / 10;
        recommended[key] = proposed;
        if (Math.abs(appliedDelta) > 0) {
          adjustments.push({
            category: key,
            delta: appliedDelta,
            rationale: `Outcome correlation r=${corr.toFixed(2)} across ${closed.length} trades`,
          });
        }
      }
    }

    // Normalize back to sum 100 while preserving safety floors
    const sum = Object.values(recommended).reduce((a, b) => a + b, 0) || 100;
    for (const key of keys) {
      recommended[key] = Math.round((recommended[key] / sum) * 1000) / 10;
    }

    // Re-enforce hard safety floor explicitly after normalization
    if (recommended.barrier_safety < 20) recommended.barrier_safety = 20;
    if (recommended.volatility_suitability < 15) recommended.volatility_suitability = 15;

    return {
      eligible: adjustments.length > 0,
      reason:
        adjustments.length > 0
          ? `Computed ${adjustments.length} bounded correlation-based weight suggestion(s) from ${closed.length} trades.`
          : 'Current weights align with verified outcome sample — no change suggested.',
      sampleTrades: closed.length,
      minTradesRequired: MIN_TRADES_FOR_ADAPTATION,
      currentWeights: { ...currentWeights },
      recommendedWeights: recommended,
      adjustments,
      safetyNote:
        'Hard safety floors apply: barrier_safety >= 20%, volatility_suitability >= 15%. Learning can never override the risk engine.',
    };
  }

  generateReport(params: {
    symbol: string;
    ticks: Tick[];
    trades: TradeRecord[];
    currentWeights: EnsembleWeights;
  }): LearningReport {
    const patternAnalysis = this.analyzePatterns(params.ticks);
    const strategyPerformance = this.analyzeStrategyPerformance(params.trades);
    const regimePerformance = this.analyzeRegimePerformance(params.trades);
    const scoreBuckets = this.analyzeScoreBuckets(params.trades);
    const weightRecommendation = this.recommendWeights(params.trades, params.currentWeights);
    const closedCount = params.trades.filter((t) => t.outcome !== 'open' && t.profit !== null).length;

    const dailySummaryText: string[] = [
      `Analyzed ${params.ticks.length} live/buffered ticks on ${params.symbol} and ${closedCount} closed trade(s).`,
      `Market regime classification leans ${patternAnalysis.tendency.replaceAll('_', ' ')} with ${patternAnalysis.volatilityClass.replaceAll('_', ' ')} volatility.`,
      `False-breakout monitor observed ${patternAnalysis.falseBreakoutCount} snap-back break(s) (${patternAnalysis.falseBreakoutRatePct}%).`,
      weightRecommendation.eligible
        ? `Weight optimizer suggests ${weightRecommendation.adjustments.length} small bounded adjustment(s) (manual review required).`
        : weightRecommendation.reason,
    ];

    return {
      generatedAt: Date.now(),
      engineType: 'Local Statistical / Explainable ML (Zero Paid APIs)',
      symbol: params.symbol,
      closedTradesAnalyzed: closedCount,
      patternAnalysis,
      strategyPerformance,
      regimePerformance,
      scoreBuckets,
      weightRecommendation,
      dailySummaryText,
      disclaimer:
        'All analytics run locally using transparent statistical rules with zero paid AI APIs. Historical correlations do NOT guarantee future returns.',
    };
  }
}
