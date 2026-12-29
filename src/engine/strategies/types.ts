import type { Candle, MarketRegime, StrategyResult, Tick } from '../../shared/types';

export interface StrategyContext {
  symbol: string;
  ticks: Tick[];
  prices: number[];
  candles10s: Candle[];
  candles30s: Candle[];
  candles60s: Candle[];
  regime: MarketRegime;
  expectedBarrierPct?: number; // Estimated barrier half-width % for relative safety checks
}

export interface StrategyModule {
  id: string;
  name: string;
  category: StrategyResult['category'];
  evaluate(ctx: StrategyContext): StrategyResult;
}
