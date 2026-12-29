import type { StrategyModule } from './types';
import { absDeltas, clamp, mean, stdDev, zScore } from '../indicators';

/**
 * 12. Volatility-spike avoidance (hard gate in barrier_safety category).
 * Detects sudden single-tick or short-burst jumps that would breach tight Accumulator barriers.
 */
export const volSpikeAvoidStrategy: StrategyModule = {
  id: 's12_vol_spike_avoid',
  name: 'Volatility-Spike Avoidance',
  category: 'barrier_safety',
  evaluate(ctx) {
    const prices = ctx.prices.slice(-60);
    if (prices.length < 25) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'BLOCK',
        confidence: 0,
        evidence: [`Insufficient tick sample (${prices.length}/25) to clear spike guard`],
        rejectionReason: 'Insufficient history for volatility-spike check',
        applicableRegimes: ['volatile_spike', 'unknown'],
        metrics: { count: prices.length },
      };
    }

    const deltas = absDeltas(prices);
    const baseline = deltas.slice(0, -5);
    const recent = deltas.slice(-5);
    const maxRecent = Math.max(...recent);
    const baseMean = mean(baseline);
    const baseStd = stdDev(baseline);
    const maxZ = zScore(maxRecent, baseline);

    const lastPrice = prices[prices.length - 1];
    const maxRecentPct = lastPrice > 0 ? (maxRecent / lastPrice) * 100 : 0;

    const spikeRatio = baseMean > 0 ? maxRecent / baseMean : 1;
    const hardSpike = maxZ >= 4.0 || spikeRatio >= 4.2;
    const barrierThreat =
      ctx.expectedBarrierPct !== undefined && maxRecentPct >= ctx.expectedBarrierPct * 0.65;

    if (hardSpike || barrierThreat) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'BLOCK',
        confidence: 0,
        evidence: [
          `Recent tick spike z=${maxZ.toFixed(2)}σ, ${spikeRatio.toFixed(2)}x baseline`,
          `Max recent step: ${maxRecentPct.toFixed(4)}%`,
          ...(barrierThreat ? [`Exceeds 65% of estimated barrier distance (${ctx.expectedBarrierPct?.toFixed(4)}%)`] : []),
        ],
        rejectionReason: barrierThreat
          ? 'Recent tick step threatens estimated barrier corridor'
          : `Volatility spike detected (z=${maxZ.toFixed(2)}σ)`,
        applicableRegimes: ['volatile_spike', 'expanding'],
        metrics: { maxRecent, baseMean, baseStd, maxZ, spikeRatio, maxRecentPct },
      };
    }

    if (maxZ >= 2.5 || spikeRatio >= 2.6) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 25,
        evidence: [`Elevated recent tick jump (z=${maxZ.toFixed(2)}σ, ${spikeRatio.toFixed(2)}x baseline)`],
        rejectionReason: 'Elevated recent tick jump — waiting for calm stabilization',
        applicableRegimes: ['expanding', 'volatile_spike'],
        metrics: { maxRecent, baseMean, baseStd, maxZ, spikeRatio, maxRecentPct },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'FAVORABLE',
      confidence: clamp(Math.round(92 - Math.max(0, maxZ) * 8), 75, 94),
      evidence: [
        `No recent volatility spike (max z=${maxZ.toFixed(2)}σ, ${spikeRatio.toFixed(2)}x baseline)`,
      ],
      rejectionReason: null,
      applicableRegimes: ['ranging_calm', 'compressing', 'trending_up', 'trending_down'],
      metrics: { maxRecent, baseMean, baseStd, maxZ, spikeRatio, maxRecentPct },
    };
  },
};
