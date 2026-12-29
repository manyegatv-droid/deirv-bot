import type { StrategyModule } from './types';
import { clamp, ema, stdDev } from '../indicators';

/**
 * 3. Pullback continuation.
 * Favors calm pullbacks that stay near the mean (EMA21) without violent overshoot.
 */
export const pullbackStrategy: StrategyModule = {
  id: 's03_pullback',
  name: 'Pullback Continuation',
  category: 'breakout_pullback',
  evaluate(ctx) {
    const prices = ctx.prices;
    if (prices.length < 30) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 40,
        evidence: ['Insufficient history for pullback analysis'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['trending_up', 'trending_down'],
        metrics: { count: prices.length },
      };
    }

    const e21 = ema(prices, 21);
    const meanVal = e21[e21.length - 1];
    const curr = prices[prices.length - 1];
    const recent = prices.slice(-20);
    const sd = stdDev(recent);

    if (sd === 0 || meanVal === 0) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 50,
        evidence: ['Flat price window'],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm'],
        metrics: { sd },
      };
    }

    const zDist = Math.abs(curr - meanVal) / sd;
    if (zDist > 2.1) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 28,
        evidence: [`Price overextended from EMA(21) by ${zDist.toFixed(2)}σ`],
        rejectionReason: 'Extended move raises snap-back barrier risk',
        applicableRegimes: ['expanding', 'exhausting'],
        metrics: { zDist, curr, meanVal, sd },
      };
    }

    if (zDist <= 1.1) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: clamp(Math.round(88 - zDist * 14), 72, 88),
        evidence: [`Price anchored close to EMA(21) mean (${zDist.toFixed(2)}σ)`],
        rejectionReason: null,
        applicableRegimes: ['trending_up', 'trending_down', 'ranging_calm'],
        metrics: { zDist, curr, meanVal, sd },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 60,
      evidence: [`Moderate pullback distance (${zDist.toFixed(2)}σ from EMA21)`],
      rejectionReason: null,
      applicableRegimes: ['trending_up', 'trending_down'],
      metrics: { zDist, curr, meanVal, sd },
    };
  },
};
