import type { StrategyModule } from './types';
import { clamp, emaSlope } from '../indicators';

/**
 * 1. Multi-timeframe trend alignment.
 * Accumulators perform best when short, medium, and higher timeframes are either
 * gently aligned or calmly flat — conflicting sharp swings often snap barriers.
 */
export const mtfTrendStrategy: StrategyModule = {
  id: 's01_mtf_trend',
  name: 'Multi-Timeframe Trend Alignment',
  category: 'mtf_alignment',
  evaluate(ctx) {
    const c10 = ctx.candles10s.map((c) => c.close);
    const c30 = ctx.candles30s.map((c) => c.close);
    const c60 = ctx.candles60s.map((c) => c.close);

    if (ctx.prices.length < 40) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 35,
        evidence: [`Insufficient tick history (${ctx.prices.length}/40)`],
        rejectionReason: 'Insufficient history for multi-timeframe trend check',
        applicableRegimes: ['trending_up', 'trending_down', 'ranging_calm'],
        metrics: { ticks: ctx.prices.length },
      };
    }

    const sFast = c10.length >= 6 ? emaSlope(c10, 5, 2) : emaSlope(ctx.prices.slice(-30), 8, 3);
    const sMed = c30.length >= 5 ? emaSlope(c30, 4, 2) : emaSlope(ctx.prices.slice(-60), 14, 4);
    const sSlow = c60.length >= 4 ? emaSlope(c60, 3, 1) : emaSlope(ctx.prices, 24, 5);

    const dir = (s: number) => (Math.abs(s) < 0.00003 ? 0 : s > 0 ? 1 : -1);
    const d1 = dir(sFast);
    const d2 = dir(sMed);
    const d3 = dir(sSlow);

    const allAligned = d1 === d2 && d2 === d3;
    const conflict = d1 !== 0 && d3 !== 0 && d1 !== d3;

    if (conflict) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 30,
        evidence: [
          `Timeframe conflict detected (fast=${d1}, med=${d2}, slow=${d3})`,
          'Opposing timeframe flows increase whipsaw risk inside barriers',
        ],
        rejectionReason: 'Conflicting multi-timeframe trend directions',
        applicableRegimes: ['trending_up', 'trending_down'],
        metrics: { sFast, sMed, sSlow, d1, d2, d3 },
      };
    }

    if (allAligned && d1 !== 0) {
      const avgSlopeMag = (Math.abs(sFast) + Math.abs(sMed) + Math.abs(sSlow)) / 3;
      const orderly = avgSlopeMag < 0.0012;
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: orderly ? 'FAVORABLE' : 'NEUTRAL',
        confidence: orderly ? clamp(82 + Math.round((0.0012 - avgSlopeMag) * 8000), 78, 92) : 55,
        evidence: [
          `All timeframes aligned ${d1 > 0 ? 'upward' : 'downward'}`,
          orderly ? 'Orderly trend pace suitable for accumulator survival' : 'Trend pace is steep; caution warranted',
        ],
        rejectionReason: orderly ? null : 'Multi-timeframe trend slope is too steep',
        applicableRegimes: ['trending_up', 'trending_down'],
        metrics: { sFast, sMed, sSlow, avgSlopeMag },
      };
    }

    if (allAligned && d1 === 0) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 80,
        evidence: ['All timeframes calmly balanced with minimal drift'],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing'],
        metrics: { sFast, sMed, sSlow },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 62,
      evidence: [`Partial alignment (fast=${d1}, med=${d2}, slow=${d3})`],
      rejectionReason: null,
      applicableRegimes: ['ranging_calm', 'trending_up', 'trending_down'],
      metrics: { sFast, sMed, sSlow, d1, d2, d3 },
    };
  },
};
