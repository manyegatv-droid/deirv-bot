import type { StrategyModule } from './types';
import { clamp, returns, stdDev } from '../indicators';

/**
 * 9. Volatility compression and expansion.
 * Compares recent short-term volatility to the baseline window.
 * Ideal for accumulators: calm or compressing volatility without imminent expansion bursts.
 */
export const volCompressionStrategy: StrategyModule = {
  id: 's09_vol_compression',
  name: 'Volatility Compression & Expansion',
  category: 'volatility_suitability',
  evaluate(ctx) {
    const prices = ctx.prices;
    if (prices.length < 40) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 35,
        evidence: ['Insufficient history for volatility regime ratio'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['compressing', 'ranging_calm'],
        metrics: { count: prices.length },
      };
    }

    const rets = returns(prices.slice(-60));
    const recentVol = stdDev(rets.slice(-12));
    const baseVol = stdDev(rets.slice(0, -12));
    const volRatio = baseVol > 0 ? recentVol / baseVol : 1;

    if (volRatio > 1.75) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 18,
        evidence: [`Volatility actively expanding (${volRatio.toFixed(2)}x baseline)`],
        rejectionReason: 'Volatility expansion phase significantly raises barrier breach risk',
        applicableRegimes: ['expanding', 'volatile_spike'],
        metrics: { recentVol, baseVol, volRatio },
      };
    }

    if (volRatio <= 0.85) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: clamp(Math.round(88 + (0.85 - volRatio) * 14), 80, 94),
        evidence: [`Volatility compressing (${volRatio.toFixed(2)}x baseline) — calm window`],
        rejectionReason: null,
        applicableRegimes: ['compressing', 'ranging_calm'],
        metrics: { recentVol, baseVol, volRatio },
      };
    }

    if (volRatio <= 1.25) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 78,
        evidence: [`Volatility steady near baseline (${volRatio.toFixed(2)}x)`],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'trending_up', 'trending_down'],
        metrics: { recentVol, baseVol, volRatio },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 52,
      evidence: [`Volatility elevated (${volRatio.toFixed(2)}x baseline)`],
      rejectionReason: null,
      applicableRegimes: ['expanding'],
      metrics: { recentVol, baseVol, volRatio },
    };
  },
};
