import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ENSEMBLE_WEIGHTS } from '../src/engine/config';
import { EnsembleEngine } from '../src/engine/ensemble';
import { ALL_STRATEGIES, classifyMarketRegime, runAllStrategies } from '../src/engine/strategies';
import { MarketDataEngine } from '../src/engine/marketData';

test('default ensemble weights match exact 25/20/15/15/10/10/5 spec', () => {
  assert.deepEqual(DEFAULT_ENSEMBLE_WEIGHTS, {
    barrier_safety: 25,
    volatility_suitability: 20,
    momentum_tick_pressure: 15,
    mtf_alignment: 15,
    market_structure: 10,
    breakout_pullback: 10,
    reversal_exhaustion: 5,
  });
});

test('ensemble blocks entry whenever any strategy emits BLOCK even with high score', () => {
  const md = new MarketDataEngine(200, 10000);
  md.setConnected(true);
  const prices = Array.from({ length: 80 }, (_, i) => 1000 + Math.sin(i * 0.3) * 0.05);
  prices.forEach((p, i) => md.ingestTick({ symbol: 'R_100', epoch: 1700000000 + i, quote: p, receivedAt: (1700000000 + i) * 1000 }));
  const ticks = md.getTicks('R_100');
  const strategies = runAllStrategies({
    symbol: 'R_100',
    ticks,
    prices,
    candles10s: md.getCandles('R_100', 10),
    candles30s: md.getCandles('R_100', 30),
    candles60s: md.getCandles('R_100', 60),
    regime: classifyMarketRegime(prices),
  });
  // Force one strategy to BLOCK
  strategies[11] = { ...strategies[11], direction: 'BLOCK', confidence: 0, rejectionReason: 'Forced spike block' };
  const ensemble = new EnsembleEngine(DEFAULT_ENSEMBLE_WEIGHTS, 80);
  const decision = ensemble.evaluate({
    symbol: 'R_100',
    regime: 'ranging_calm',
    strategies,
    externalBarrierSafetyScore: 95,
  });
  assert.equal(decision.eligible, false);
  assert.equal(decision.blockingStrategies.length, 1);
  assert.ok(decision.disclaimer.includes('NOT a probability of profit'));
});

test('ensemble requires minimum 80/100 score and protects safety weight floors', () => {
  const engine = new EnsembleEngine(DEFAULT_ENSEMBLE_WEIGHTS, 80);
  const updated = engine.updateWeights({ barrier_safety: 1, volatility_suitability: 1 });
  assert.ok(updated.barrier_safety >= 15); // Floor preserved after normalization
  assert.ok(updated.volatility_suitability >= 12);
  assert.equal(ALL_STRATEGIES.length, 12);
});
