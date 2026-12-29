import type { StrategyModule } from './types';
import { absDeltas, clamp, mean } from '../indicators';

/**
 * 10. Range-bound market detection.
 * Measures directional efficiency ratio (Kaufman Efficiency Ratio):
 * Low efficiency + small range = calm range-bound; high erratic chops = avoid.
 */
export const rangeBoundStrategy: StrategyModule = {
  id: 's10_range_bound',
  name: 'Range-Bound Market Detection',
  category: 'volatility_suitability',
  evaluate(ctx) {
    const window = ctx.prices.slice(-30);
    if (window.length < 20) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 40,
        evidence: ['Insufficient ticks for efficiency ratio'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['ranging_calm'],
        metrics: { count: window.length },
      };
    }

    const netMove = Math.abs(window[window.length - 1] - window[0]);
    const deltas = absDeltas(window);
    const totalPath = deltas.reduce((a, b) => a + b, 0);
    const efficiency = totalPath > 0 ? netMove / totalPath : 0;
    const rangePct = window[0] > 0 ? (Math.max(...window) - Math.min(...window)) / window[0] : 0;
    const avgTickPct = window[0] > 0 ? mean(deltas) / window[0] : 0;

    // Very small calm range is ideal for accumulators
    if (efficiency < 0.35 && avgTickPct < 0.0008) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: clamp(Math.round(86 - efficiency * 20), 76, 90),
        evidence: [
          `Calm range-bound regime (efficiency ${(efficiency * 100).toFixed(0)}%, avg step ${(avgTickPct * 100).toFixed(4)}%)`,
        ],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing'],
        metrics: { efficiency, rangePct, avgTickPct },
      };
    }

    // High volatility choppy whipsaw
    if (efficiency < 0.25 && avgTickPct >= 0.0014) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 24,
        evidence: [
          `Erratic wide-swing chop detected (avg step ${(avgTickPct * 100).toFixed(4)}%)`,
        ],
        rejectionReason: 'Wide choppy oscillations raise accumulator knock-out risk',
        applicableRegimes: ['ranging_choppy', 'volatile_spike'],
        metrics: { efficiency, rangePct, avgTickPct },
      };
    }

    if (efficiency >= 0.65 && avgTickPct < 0.0009) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 78,
        evidence: [`Smooth directional drift (efficiency ${(efficiency * 100).toFixed(0)}%)`],
        rejectionReason: null,
        applicableRegimes: ['trending_up', 'trending_down'],
        metrics: { efficiency, rangePct, avgTickPct },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 62,
      evidence: [`Transitional efficiency ratio (${(efficiency * 100).toFixed(0)}%)`],
      rejectionReason: null,
      applicableRegimes: ['ranging_calm', 'trending_up', 'trending_down'],
      metrics: { efficiency, rangePct, avgTickPct },
    };
  },
};
