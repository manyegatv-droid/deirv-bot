import type {
  EnsembleDecision,
  EnsembleWeights,
  MarketRegime,
  StrategyResult,
} from '../shared/types';
import { DEFAULT_ENSEMBLE_WEIGHTS } from './config';
import { clamp, mean } from './indicators';

/**
 * Ensemble decision engine.
 * Combines signals from all 12 independent strategies using weighted categories:
 * - Barrier safety: 25%
 * - Volatility suitability: 20%
 * - Momentum & tick pressure: 15%
 * - Multi-timeframe alignment: 15%
 * - Market structure: 10%
 * - Breakout/pullback confirmation: 10%
 * - Reversal/exhaustion assessment: 5%
 *
 * Score is an agreement index (0..100), NOT a probability of profit.
 */
export class EnsembleEngine {
  private weights: EnsembleWeights;
  private readonly minRequiredScore: number;

  constructor(weights: EnsembleWeights = DEFAULT_ENSEMBLE_WEIGHTS, minRequiredScore = 80) {
    this.weights = normalizeWeights(weights);
    this.minRequiredScore = clamp(minRequiredScore, 50, 99);
  }

  getWeights(): EnsembleWeights {
    return { ...this.weights };
  }

  /**
   * Adjusts weights conservatively within hard safety bounds.
   * Barrier safety may never drop below 20% and volatility below 15%.
   */
  updateWeights(next: Partial<EnsembleWeights>): EnsembleWeights {
    const merged: EnsembleWeights = {
      barrier_safety: Math.max(20, next.barrier_safety ?? this.weights.barrier_safety),
      volatility_suitability: Math.max(15, next.volatility_suitability ?? this.weights.volatility_suitability),
      momentum_tick_pressure: clamp(next.momentum_tick_pressure ?? this.weights.momentum_tick_pressure, 5, 25),
      mtf_alignment: clamp(next.mtf_alignment ?? this.weights.mtf_alignment, 5, 25),
      market_structure: clamp(next.market_structure ?? this.weights.market_structure, 5, 20),
      breakout_pullback: clamp(next.breakout_pullback ?? this.weights.breakout_pullback, 5, 20),
      reversal_exhaustion: clamp(next.reversal_exhaustion ?? this.weights.reversal_exhaustion, 2, 15),
    };
    this.weights = normalizeWeights(merged);
    return this.getWeights();
  }

  evaluate(params: {
    symbol: string;
    regime: MarketRegime;
    strategies: StrategyResult[];
    externalBarrierSafetyScore?: number; // From AccumulatorEngine (0..100)
    timestamp?: number;
  }): EnsembleDecision {
    const { symbol, regime, strategies, externalBarrierSafetyScore, timestamp = Date.now() } = params;

    const buckets: Record<keyof EnsembleWeights, number[]> = {
      barrier_safety: [],
      volatility_suitability: [],
      momentum_tick_pressure: [],
      mtf_alignment: [],
      market_structure: [],
      breakout_pullback: [],
      reversal_exhaustion: [],
    };

    const agreeingStrategies: string[] = [];
    const avoidingStrategies: string[] = [];
    const blockingStrategies: string[] = [];
    const blockedBy: string[] = [];

    for (const s of strategies) {
      const effectiveConfidence =
        s.direction === 'FAVORABLE'
          ? s.confidence
          : s.direction === 'NEUTRAL'
            ? Math.min(s.confidence, 65)
            : s.direction === 'AVOID'
              ? Math.min(s.confidence, 30)
              : 0;

      buckets[s.category].push(effectiveConfidence);

      if (s.direction === 'FAVORABLE') agreeingStrategies.push(s.name);
      if (s.direction === 'AVOID') avoidingStrategies.push(s.name);
      if (s.direction === 'BLOCK') {
        blockingStrategies.push(s.name);
        blockedBy.push(`${s.name}: ${s.rejectionReason || 'Hard block'}`);
      }
    }

    if (externalBarrierSafetyScore !== undefined && Number.isFinite(externalBarrierSafetyScore)) {
      buckets.barrier_safety.push(clamp(externalBarrierSafetyScore, 0, 100));
    }

    const componentScores: Record<keyof EnsembleWeights, number> = {
      barrier_safety: buckets.barrier_safety.length > 0 ? mean(buckets.barrier_safety) : 0,
      volatility_suitability:
        buckets.volatility_suitability.length > 0 ? mean(buckets.volatility_suitability) : 0,
      momentum_tick_pressure:
        buckets.momentum_tick_pressure.length > 0 ? mean(buckets.momentum_tick_pressure) : 0,
      mtf_alignment: buckets.mtf_alignment.length > 0 ? mean(buckets.mtf_alignment) : 0,
      market_structure: buckets.market_structure.length > 0 ? mean(buckets.market_structure) : 0,
      breakout_pullback: buckets.breakout_pullback.length > 0 ? mean(buckets.breakout_pullback) : 0,
      reversal_exhaustion:
        buckets.reversal_exhaustion.length > 0 ? mean(buckets.reversal_exhaustion) : 0,
    };

    const totalWeight = Object.values(this.weights).reduce((a, b) => a + b, 0);
    let weightedSum = 0;
    for (const key of Object.keys(this.weights) as Array<keyof EnsembleWeights>) {
      weightedSum += componentScores[key] * (this.weights[key] / totalWeight);
    }

    const score = Math.round(clamp(weightedSum, 0, 100) * 10) / 10;

    if (avoidingStrategies.length >= 3) {
      blockedBy.push(`Too many AVOID signals (${avoidingStrategies.length})`);
    }
    if (regime === 'volatile_spike') {
      blockedBy.push('Market regime is volatile_spike');
    }
    if (score < this.minRequiredScore) {
      blockedBy.push(`Score ${score}/100 below minimum threshold ${this.minRequiredScore}/100`);
    }

    const eligible = blockedBy.length === 0;

    return {
      timestamp,
      symbol,
      regime,
      score,
      minRequiredScore: this.minRequiredScore,
      eligible,
      blockedBy,
      componentScores: roundRecord(componentScores),
      weights: this.getWeights(),
      agreeingStrategies,
      avoidingStrategies,
      blockingStrategies,
      strategies,
      disclaimer:
        'Ensemble agreement score reflects multi-strategy alignment only. It is NOT a probability of profit.',
    };
  }
}

function normalizeWeights(w: EnsembleWeights): EnsembleWeights {
  const sum = Object.values(w).reduce((a, b) => a + b, 0) || 100;
  return {
    barrier_safety: Math.round((w.barrier_safety / sum) * 1000) / 10,
    volatility_suitability: Math.round((w.volatility_suitability / sum) * 1000) / 10,
    momentum_tick_pressure: Math.round((w.momentum_tick_pressure / sum) * 1000) / 10,
    mtf_alignment: Math.round((w.mtf_alignment / sum) * 1000) / 10,
    market_structure: Math.round((w.market_structure / sum) * 1000) / 10,
    breakout_pullback: Math.round((w.breakout_pullback / sum) * 1000) / 10,
    reversal_exhaustion: Math.round((w.reversal_exhaustion / sum) * 1000) / 10,
  };
}

function roundRecord<K extends string>(rec: Record<K, number>): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of Object.keys(rec) as K[]) {
    out[key] = Math.round(rec[key] * 10) / 10;
  }
  return out;
}
