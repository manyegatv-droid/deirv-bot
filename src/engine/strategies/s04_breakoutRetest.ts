import type { StrategyModule } from './types';
import { absDeltas, mean } from '../indicators';

/**
 * 4. Breakout and retest.
 * Accumulators should avoid fresh volatile breakouts and prefer settled post-breakout
 * retests or contained price action inside established levels.
 */
export const breakoutRetestStrategy: StrategyModule = {
  id: 's04_breakout_retest',
  name: 'Breakout and Retest',
  category: 'breakout_pullback',
  evaluate(ctx) {
    const prices = ctx.prices;
    if (prices.length < 40) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 40,
        evidence: ['Insufficient history for breakout window'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['ranging_calm', 'compressing', 'expanding'],
        metrics: { count: prices.length },
      };
    }

    const baseWindow = prices.slice(-40, -6);
    const recentWindow = prices.slice(-6);
    const baseHigh = Math.max(...baseWindow);
    const baseLow = Math.min(...baseWindow);
    const baseRange = Math.max(baseHigh - baseLow, 1e-9);
    const curr = prices[prices.length - 1];

    const brokeOut = curr > baseHigh || curr < baseLow;
    const recentDelta = mean(absDeltas(recentWindow));
    const baseDelta = mean(absDeltas(baseWindow));
    const deltaRatio = baseDelta > 0 ? recentDelta / baseDelta : 1;

    if (brokeOut && deltaRatio > 1.5) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 22,
        evidence: [
          `Active breakout outside [${baseLow.toFixed(4)}, ${baseHigh.toFixed(4)}]`,
          `Tick velocity elevated ${deltaRatio.toFixed(2)}x baseline`,
        ],
        rejectionReason: 'Fresh high-velocity breakout threatens accumulator barriers',
        applicableRegimes: ['expanding', 'volatile_spike'],
        metrics: { baseHigh, baseLow, deltaRatio, brokeOut },
      };
    }

    if (brokeOut && deltaRatio <= 1.2) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 64,
        evidence: ['Price exited prior range calmly — awaiting settled retest'],
        rejectionReason: null,
        applicableRegimes: ['trending_up', 'trending_down'],
        metrics: { baseHigh, baseLow, deltaRatio, brokeOut },
      };
    }

    const posInRange = (curr - baseLow) / baseRange;
    const wellInside = posInRange >= 0.15 && posInRange <= 0.85;
    if (wellInside && deltaRatio <= 1.35) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 83,
        evidence: [
          `Price contained inside range (${Math.round(posInRange * 100)}% of channel)`,
          `Controlled tick velocity (${deltaRatio.toFixed(2)}x baseline)`,
        ],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing'],
        metrics: { baseHigh, baseLow, posInRange, deltaRatio },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 60,
      evidence: [`Price testing range boundary (${Math.round(posInRange * 100)}%)`],
      rejectionReason: null,
      applicableRegimes: ['ranging_calm', 'ranging_choppy'],
      metrics: { baseHigh, baseLow, posInRange, deltaRatio },
    };
  },
};
