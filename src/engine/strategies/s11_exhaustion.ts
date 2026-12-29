import type { StrategyModule } from './types';
import { clamp, rsi } from '../indicators';

/**
 * 11. Exhaustion and reversal detection.
 * Uses RSI extremes + deceleration to warn against entering right before a sharp snapback.
 */
export const exhaustionStrategy: StrategyModule = {
  id: 's11_exhaustion',
  name: 'Exhaustion and Reversal Detection',
  category: 'reversal_exhaustion',
  evaluate(ctx) {
    const prices = ctx.prices;
    if (prices.length < 20) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 45,
        evidence: ['Insufficient history for RSI exhaustion check'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['exhausting', 'ranging_calm'],
        metrics: { count: prices.length },
      };
    }

    const r = rsi(prices, 14);
    const extreme = r >= 78 || r <= 22;
    const mildStretch = r >= 68 || r <= 32;

    if (extreme) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 24,
        evidence: [`RSI(14) at exhaustion extreme (${r.toFixed(1)})`],
        rejectionReason: 'Momentum exhaustion elevates snap-reversal risk against barriers',
        applicableRegimes: ['exhausting'],
        metrics: { rsi: r },
      };
    }

    if (!mildStretch) {
      const distFrom50 = Math.abs(r - 50);
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: clamp(Math.round(90 - distFrom50 * 0.9), 74, 90),
        evidence: [`RSI(14) comfortably centered at ${r.toFixed(1)}`],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing', 'trending_up', 'trending_down'],
        metrics: { rsi: r },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 58,
      evidence: [`RSI(14) mildly stretched at ${r.toFixed(1)}`],
      rejectionReason: null,
      applicableRegimes: ['trending_up', 'trending_down', 'exhausting'],
      metrics: { rsi: r },
    };
  },
};
