import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalLearningEngine } from '../src/engine/learningEngine';
import { DEFAULT_ENSEMBLE_WEIGHTS } from '../src/engine/config';
import type { Tick, TradeRecord } from '../src/shared/types';

function makeTrade(idx: number, win: boolean): TradeRecord {
  const now = Date.now() - idx * 60_000;
  return {
    id: `t-${idx}`,
    contractId: `c-${idx}`,
    proposalId: `p-${idx}`,
    clientOrderId: `o-${idx}`,
    mode: 'demo',
    symbol: 'R_100',
    growthRate: 0.01,
    stake: 10,
    currency: 'USD',
    entryTime: now,
    exitTime: now + 10_000,
    entrySpot: 1000,
    exitSpot: 1000.2,
    entryHighBarrier: 1002,
    entryLowBarrier: 998,
    profit: win ? 1.2 : -10,
    profitPct: win ? 12 : -100,
    outcome: win ? 'win' : 'loss',
    exitAction: win ? 'SELL_FOR_PROFIT' : 'BARRIER_BREACH',
    ticksPassed: 5,
    entryEnsemble: {
      score: win ? 88 : 81,
      regime: 'ranging_calm',
      agreeingStrategies: ['Multi-Timeframe Trend Alignment', 'Volatility-Spike Avoidance'],
      avoidingStrategies: [],
      componentScores: {
        barrier_safety: win ? 92 : 70,
        volatility_suitability: win ? 90 : 72,
        momentum_tick_pressure: 80,
        mtf_alignment: 82,
        market_structure: 80,
        breakout_pullback: 78,
        reversal_exhaustion: 75,
      },
    },
    accumulatorSnapshot: {
      barrierDistancePct: 0.2,
      barrierSafetyScore: 85,
      survivalEstimate: 0.88,
      approachSpeed: 0.02,
    },
    exitReasons: [win ? 'Target hit' : 'Barrier hit'],
    notes: [],
  };
}

test('LocalLearningEngine detects patterns & refuses adaptation under 20 trades', () => {
  const engine = new LocalLearningEngine();
  const base = 1700000000;
  const ticks: Tick[] = Array.from({ length: 80 }, (_, i) => ({
    symbol: 'R_100',
    epoch: base + i,
    quote: 1000 + Math.sin(i * 0.5) * 0.12,
    receivedAt: (base + i) * 1000,
  }));

  const report = engine.generateReport({
    symbol: 'R_100',
    ticks,
    trades: [makeTrade(1, true), makeTrade(2, false)],
    currentWeights: DEFAULT_ENSEMBLE_WEIGHTS,
  });

  assert.equal(report.weightRecommendation.eligible, false);
  assert.ok(report.engineType.includes('Zero Paid APIs'));
  assert.ok(report.patternAnalysis.sampleSize === 80);
});

test('LocalLearningEngine enforces hard safety floors on weight recommendations', () => {
  const engine = new LocalLearningEngine();
  const trades = Array.from({ length: 24 }, (_, i) => makeTrade(i, i % 3 !== 0));
  const rec = engine.recommendWeights(trades, DEFAULT_ENSEMBLE_WEIGHTS);
  assert.ok(rec.recommendedWeights.barrier_safety >= 20);
  assert.ok(rec.recommendedWeights.volatility_suitability >= 15);
  assert.ok(rec.safetyNote.includes('barrier_safety >= 20%'));
});
