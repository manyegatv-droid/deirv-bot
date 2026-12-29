import type { StrategyModule } from './types';
import { clamp, findSwings } from '../indicators';

/**
 * 7. Support and resistance rejection.
 * Checks whether price is safely situated away from volatile swing extremes or
 * showing clean rejection back inside the channel.
 */
export const srRejectionStrategy: StrategyModule = {
  id: 's07_sr_rejection',
  name: 'Support & Resistance Rejection',
  category: 'market_structure',
  evaluate(ctx) {
    const prices = ctx.prices.slice(-60);
    if (prices.length < 30) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 40,
        evidence: ['Insufficient history for S/R analysis'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['ranging_calm', 'trending_up', 'trending_down'],
        metrics: { count: prices.length },
      };
    }

    const swings = findSwings(prices, 2);
    const highs = swings.filter((s) => s.type === 'high').map((s) => s.price);
    const lows = swings.filter((s) => s.type === 'low').map((s) => s.price);

    const resistance = highs.length > 0 ? Math.max(...highs.slice(-4)) : Math.max(...prices);
    const support = lows.length > 0 ? Math.min(...lows.slice(-4)) : Math.min(...prices);
    const span = Math.max(resistance - support, 1e-9);
    const curr = prices[prices.length - 1];
    const prev = prices[prices.length - 2];

    const distToResPct = Math.abs(resistance - curr) / span;
    const distToSupPct = Math.abs(curr - support) / span;
    const nearEdge = Math.min(distToResPct, distToSupPct) < 0.08;
    const rejectingBack =
      (distToResPct < 0.15 && curr < prev) || (distToSupPct < 0.15 && curr > prev);

    if (nearEdge && !rejectingBack) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 32,
        evidence: [
          `Spot pressing key ${distToResPct < distToSupPct ? 'resistance' : 'support'} without rejection`,
        ],
        rejectionReason: 'Unresolved test of key support/resistance increases breakout risk',
        applicableRegimes: ['ranging_calm', 'expanding'],
        metrics: { support, resistance, distToResPct, distToSupPct, rejectingBack },
      };
    }

    if (rejectingBack) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 82,
        evidence: ['Clean rejection away from recent swing boundary'],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing'],
        metrics: { support, resistance, distToResPct, distToSupPct, rejectingBack },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'FAVORABLE',
      confidence: clamp(Math.round(76 + Math.min(distToResPct, distToSupPct) * 30), 75, 86),
      evidence: [
        `Spot safely between S/R levels (${Math.round(distToSupPct * 100)}% above S, ${Math.round(distToResPct * 100)}% below R)`,
      ],
      rejectionReason: null,
      applicableRegimes: ['ranging_calm', 'trending_up', 'trending_down'],
      metrics: { support, resistance, distToResPct, distToSupPct },
    };
  },
};
