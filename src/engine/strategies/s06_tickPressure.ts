import type { StrategyModule } from './types';
import { clamp } from '../indicators';

/**
 * 6. Tick-pressure analysis.
 * Measures directional imbalance and consecutive same-direction runs over recent ticks.
 * Long one-sided runs tend to exhaust or push quickly toward one barrier.
 */
export const tickPressureStrategy: StrategyModule = {
  id: 's06_tick_pressure',
  name: 'Tick-Pressure Analysis',
  category: 'momentum_tick_pressure',
  evaluate(ctx) {
    const prices = ctx.prices.slice(-21);
    if (prices.length < 15) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'NEUTRAL',
        confidence: 40,
        evidence: ['Insufficient ticks for tick-pressure analysis'],
        rejectionReason: 'Insufficient history',
        applicableRegimes: ['ranging_calm', 'trending_up', 'trending_down'],
        metrics: { count: prices.length },
      };
    }

    let up = 0;
    let down = 0;
    let currentRun = 1;
    let maxRun = 1;
    let prevSign = 0;

    for (let i = 1; i < prices.length; i++) {
      const diff = prices[i] - prices[i - 1];
      const sign = diff > 0 ? 1 : diff < 0 ? -1 : 0;
      if (sign > 0) up++;
      if (sign < 0) down++;
      if (sign !== 0 && sign === prevSign) {
        currentRun++;
        maxRun = Math.max(maxRun, currentRun);
      } else {
        currentRun = 1;
      }
      if (sign !== 0) prevSign = sign;
    }

    const total = Math.max(1, up + down);
    const imbalance = Math.abs(up - down) / total;

    if (maxRun >= 7 || imbalance > 0.72) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'AVOID',
        confidence: 26,
        evidence: [
          `Extreme one-sided tick pressure (imbalance ${(imbalance * 100).toFixed(0)}%, max run ${maxRun})`,
        ],
        rejectionReason: 'One-sided tick burst elevates barrier risk',
        applicableRegimes: ['expanding', 'volatile_spike'],
        metrics: { up, down, imbalance, maxRun },
      };
    }

    if (imbalance <= 0.42 && maxRun <= 4) {
      return {
        id: this.id,
        name: this.name,
        category: this.category,
        direction: 'FAVORABLE',
        confidence: clamp(Math.round(88 - imbalance * 28), 74, 88),
        evidence: [
          `Balanced two-sided tick flow (${up} up / ${down} down, max run ${maxRun})`,
        ],
        rejectionReason: null,
        applicableRegimes: ['ranging_calm', 'compressing'],
        metrics: { up, down, imbalance, maxRun },
      };
    }

    return {
      id: this.id,
      name: this.name,
      category: this.category,
      direction: 'NEUTRAL',
      confidence: 62,
      evidence: [`Moderate tick pressure (${up} up / ${down} down, max run ${maxRun})`],
      rejectionReason: null,
      applicableRegimes: ['trending_up', 'trending_down', 'ranging_calm'],
      metrics: { up, down, imbalance, maxRun },
    };
  },
};
