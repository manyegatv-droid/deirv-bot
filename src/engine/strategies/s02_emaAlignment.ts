import type { StrategyModule } from './types';
import { clamp, ema, emaSlope } from '../indicators';

/**
 * 2. EMA alignment and slope.
 * Checks spacing and slope smoothness of EMA(8), EMA(21), and EMA(50).
 */
export const emaAlignmentStrategy: StrategyModule = {
  id: 's02_ema_alignment',
  name: 'EMA Alignment and Slope',
  category: 'mtf_alignment',
  evaluate(ctx) {
    const prices = ctx.prices;
    if (prices.length < 30) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 35,
        evidence: [`Insufficient prices (${prices.length}/30)`],
        rejectionReason: 'Not enough data for EMA stack',
        applicableRegimes: ['trending_up', 'trending_down', 'ranging_calm'],
        metrics: { count: prices.length },
      };
    }

    const e8 = ema(prices, 8);
    const e21 = ema(prices, 21);
    const e50 = ema(prices, Math.min(50, prices.length));

    const v8 = e8[e8.length - 1];
    const v21 = e21[e21.length - 1];
    const v50 = e50[e50.length - 1];

    const spreadPct = v21 > 0 ? Math.abs(v8 - v21) / v21 : 0;
    const slope8 = Math.abs(emaSlope(prices, 8, 3));
    const bullStack = v8 >= v21 && v21 >= v50;
    const bearStack = v8 <= v21 && v21 <= v50;
    const tangled = spreadPct < 0.00018;

    if (slope8 > 0.0015) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 25,
        evidence: [`EMA(8) slope too aggressive (${(slope8 * 100).toFixed(4)}%/tick)`],
        rejectionReason: 'EMA slope indicates fast directional surge',
        applicableRegimes: ['expanding', 'volatile_spike'],
        metrics: { v8, v21, v50, slope8, spreadPct },
      };
    }

    if (bullStack || bearStack) {
      const score = clamp(Math.round(80 + (0.0015 - slope8) * 6000), 75, 92);
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: score,
        evidence: [
          `Clean ${bullStack ? 'bullish' : 'bearish'} EMA(8/21/50) ordering`,
          `Controlled slope (${(slope8 * 100).toFixed(4)}%/tick)`,
        ],
        rejectionReason: null,
        applicableRegimes: ['trending_up', 'trending_down'],
        metrics: { v8, v21, v50, slope8, spreadPct },
      };
    }

    if (tangled) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: 76,
        evidence: [`EMAs tightly converged (spread ${(spreadPct * 100).toFixed(4)}%), low directional stress`],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing'],
        metrics: { v8, v21, v50, slope8, spreadPct },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 58,
      evidence: ['EMA stack in transition between regimes'],
      rejectionReason: null,
      applicableRegimes: ['ranging_choppy'],
      metrics: { v8, v21, v50, slope8, spreadPct },
    };
  },
};
