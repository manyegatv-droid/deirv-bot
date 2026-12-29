import type { StrategyModule } from './types';
import { findSwings } from '../indicators';

/**
 * 8. Micro-market-structure analysis.
 * Identifies orderly HH/HL, LH/LL, or stable range structure vs erratic expanding swings.
 */
export const marketStructureStrategy: StrategyModule = {
  id: 's08_market_structure',
  name: 'Micro-Market Structure',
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
        evidence: ['Insufficient history for micro-structure analysis'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['trending_up', 'trending_down', 'ranging_calm'],
        metrics: { count: prices.length },
      };
    }

    const swings = findSwings(prices, 2);
    const highs = swings.filter((s) => s.type === 'high');
    const lows = swings.filter((s) => s.type === 'low');

    if (highs.length < 2 || lows.length < 2) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 74,
        evidence: ['Smooth micro-structure with minimal erratic swing breaks'],
        rejectionReason: null,
        applicableRegimes: ['compressing', 'ranging_calm'],
        metrics: { highCount: highs.length, lowCount: lows.length },
      };
    }

    const h1 = highs[highs.length - 2].price;
    const h2 = highs[highs.length - 1].price;
    const l1 = lows[lows.length - 2].price;
    const l2 = lows[lows.length - 1].price;

    const broadening = h2 > h1 && l2 < l1;
    const hhhl = h2 > h1 && l2 > l1;
    const lhll = h2 < h1 && l2 < l1;
    const contracting = h2 <= h1 && l2 >= l1;

    if (broadening) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 25,
        evidence: ['Broadening megaphone structure (higher high + lower low)'],
        rejectionReason: 'Expanding two-sided swing structure threatens both barriers',
        applicableRegimes: ['ranging_choppy', 'volatile_spike'],
        metrics: { h1, h2, l1, l2, pattern: 'broadening' },
      };
    }

    if (contracting) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 88,
        evidence: ['Contracting swing structure (lower high + higher low)'],
        rejectionReason: null,
        applicableRegimes: ['compressing', 'ranging_calm'],
        metrics: { h1, h2, l1, l2, pattern: 'contracting' },
      };
    }

    if (hhhl || lhll) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 80,
        evidence: [`Orderly ${hhhl ? 'HH/HL uptrend' : 'LH/LL downtrend'} micro-structure`],
        rejectionReason: null,
        applicableRegimes: [hhhl ? 'trending_up' : 'trending_down'],
        metrics: { h1, h2, l1, l2, pattern: hhhl ? 'hh_hl' : 'lh_ll' },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 60,
      evidence: ['Mixed micro-structure'],
      rejectionReason: null,
      applicableRegimes: ['ranging_calm'],
      metrics: { h1, h2, l1, l2, pattern: 'mixed' },
    };
  },
};
