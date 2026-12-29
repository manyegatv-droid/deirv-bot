import type { StrategyModule } from './types';
import { clamp, mean, returns } from '../indicators';

/**
 * 5. Momentum acceleration.
 * Detects accelerating tick returns (bad for accumulator barriers) vs steady/decelerating pace.
 */
export const momentumAccelStrategy: StrategyModule = {
  id: 's05_momentum_accel',
  name: 'Momentum Acceleration',
  category: 'momentum_tick_pressure',
  evaluate(ctx) {
    const prices = ctx.prices;
    if (prices.length < 25) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 40,
        evidence: ['Insufficient history for momentum acceleration'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['trending_up', 'trending_down', 'ranging_calm'],
        metrics: { count: prices.length },
      };
    }

    const rets = returns(prices.slice(-24)).map(Math.abs);
    const recent = mean(rets.slice(-6));
    const earlier = mean(rets.slice(0, -6));
    const ratio = earlier > 0 ? recent / earlier : 1;

    if (ratio > 1.85) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 20,
        evidence: [`Momentum accelerating rapidly (${ratio.toFixed(2)}x prior pace)`],
        rejectionReason: 'Rapid momentum acceleration increases barrier-touch probability',
        applicableRegimes: ['expanding', 'volatile_spike'],
        metrics: { recent, earlier, ratio },
      };
    }

    if (ratio <= 1.25) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: clamp(Math.round(86 - Math.max(0, ratio - 0.8) * 18), 72, 88),
        evidence: [`Momentum pace stable/decelerating (${ratio.toFixed(2)}x prior pace)`],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing', 'trending_up', 'trending_down'],
        metrics: { recent, earlier, ratio },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 58,
      evidence: [`Momentum mildly rising (${ratio.toFixed(2)}x prior pace)`],
      rejectionReason: null,
      applicableRegimes: ['trending_up', 'trending_down'],
      metrics: { recent, earlier, ratio },
    };
  },
};
