import type { MarketRegime, StrategyResult } from '../../shared/types';
import type { StrategyContext, StrategyModule } from './types';
import { mtfTrendStrategy } from './s01_mtfTrend';
import { emaAlignmentStrategy } from './s02_emaAlignment';
import { pullbackStrategy } from './s03_pullback';
import { breakoutRetestStrategy } from './s04_breakoutRetest';
import { momentumAccelStrategy } from './s05_momentumAccel';
import { tickPressureStrategy } from './s06_tickPressure';
import { srRejectionStrategy } from './s07_srRejection';
import { marketStructureStrategy } from './s08_marketStructure';
import { volCompressionStrategy } from './s09_volCompression';
import { rangeBoundStrategy } from './s10_rangeBound';
import { exhaustionStrategy } from './s11_exhaustion';
import { volSpikeAvoidStrategy } from './s12_volSpikeAvoid';
import { absDeltas, emaSlope, mean, returns, rsi, stdDev, zScore } from '../indicators';

export const ALL_STRATEGIES: readonly StrategyModule[] = [
  mtfTrendStrategy,
  emaAlignmentStrategy,
  pullbackStrategy,
  breakoutRetestStrategy,
  momentumAccelStrategy,
  tickPressureStrategy,
  srRejectionStrategy,
  marketStructureStrategy,
  volCompressionStrategy,
  rangeBoundStrategy,
  exhaustionStrategy,
  volSpikeAvoidStrategy,
] as const;

export function classifyMarketRegime(prices: number[]): MarketRegime {
  if (prices.length < 30) return 'unknown';

  const deltas = absDeltas(prices.slice(-50));
  const baseline = deltas.slice(0, -5);
  const recentMax = Math.max(...deltas.slice(-5));
  if (baseline.length >= 10 && zScore(recentMax, baseline) >= 3.5) {
    return 'volatile_spike';
  }

  const rets = returns(prices.slice(-50));
  const recentVol = stdDev(rets.slice(-12));
  const baseVol = stdDev(rets.slice(0, -12));
  const volRatio = baseVol > 0 ? recentVol / baseVol : 1;

  if (volRatio > 1.6) return 'expanding';
  if (volRatio < 0.78) return 'compressing';

  const r = rsi(prices, 14);
  if (r >= 78 || r <= 22) return 'exhausting';

  const window = prices.slice(-30);
  const netMove = Math.abs(window[window.length - 1] - window[0]);
  const totalPath = absDeltas(window).reduce((a, b) => a + b, 0);
  const efficiency = totalPath > 0 ? netMove / totalPath : 0;
  const slope = emaSlope(prices.slice(-40), 12, 3);
  const avgStepPct = window[0] > 0 ? mean(absDeltas(window)) / window[0] : 0;

  if (efficiency >= 0.45) {
    return slope >= 0 ? 'trending_up' : 'trending_down';
  }

  if (avgStepPct > 0.0012) {
    return 'ranging_choppy';
  }

  return 'ranging_calm';
}

export function runAllStrategies(ctx: StrategyContext): StrategyResult[] {
  return ALL_STRATEGIES.map((strategy) => strategy.evaluate(ctx));
}
