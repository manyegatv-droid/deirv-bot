import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_STRATEGIES, classifyMarketRegime } from '../src/engine/strategies';
import { MarketDataEngine } from '../src/engine/marketData';
import type { StrategyContext } from '../src/engine/strategies/types';

function makeContext(prices: number[]): StrategyContext {
  const md = new MarketDataEngine(600, 10000);
  md.setConnected(true);
  const baseEpoch = 1700000000;
  for (let i = 0; i < prices.length; i++) {
    md.ingestTick({
      symbol: 'R_100',
      epoch: baseEpoch + i,
      quote: prices[i],
      receivedAt: (baseEpoch + i) * 1000,
    });
  }
  const ticks = md.getTicks('R_100');
  return {
    symbol: 'R_100',
    ticks,
    prices,
    candles10s: md.getCandles('R_100', 10),
    candles30s: md.getCandles('R_100', 30),
    candles60s: md.getCandles('R_100', 60),
    regime: classifyMarketRegime(prices),
    expectedBarrierPct: 0.1,
  };
}

test('exactly 12 independent strategy modules are registered', () => {
  assert.equal(ALL_STRATEGIES.length, 12);
  const uniqueIds = new Set(ALL_STRATEGIES.map((s) => s.id));
  assert.equal(uniqueIds.size, 12);
});

for (const strategy of ALL_STRATEGIES) {
  test(`strategy ${strategy.id} returns valid structured signal on calm range`, () => {
    const calmPrices = Array.from({ length: 80 }, (_, i) => 1000 + Math.sin(i * 0.35) * 0.08);
    const res = strategy.evaluate(makeContext(calmPrices));
    assert.equal(res.id, strategy.id);
    assert.ok(['FAVORABLE', 'NEUTRAL', 'AVOID', 'BLOCK'].includes(res.direction));
    assert.ok(res.confidence >= 0 && res.confidence <= 100);
    assert.ok(Array.isArray(res.evidence) && res.evidence.length > 0);
    assert.ok(Array.isArray(res.applicableRegimes) && res.applicableRegimes.length > 0);
  });
}

test('volatility-spike avoidance strategy blocks sharp single-tick jump', () => {
  const prices = Array.from({ length: 60 }, (_, i) => 1000 + Math.sin(i * 0.4) * 0.05);
  prices.push(1008.5); // Massive spike
  const spikeStrategy = ALL_STRATEGIES.find((s) => s.id === 's12_vol_spike_avoid')!;
  const res = spikeStrategy.evaluate(makeContext(prices));
  assert.equal(res.direction, 'BLOCK');
  assert.equal(res.confidence, 0);
  assert.ok(res.rejectionReason);
});

test('exhaustion strategy flags extreme RSI reading as AVOID', () => {
  const prices = Array.from({ length: 40 }, (_, i) => 1000 + i * 0.8);
  const exhaust = ALL_STRATEGIES.find((s) => s.id === 's11_exhaustion')!;
  const res = exhaust.evaluate(makeContext(prices));
  assert.equal(res.direction, 'AVOID');
});
