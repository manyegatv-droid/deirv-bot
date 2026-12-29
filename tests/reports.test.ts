import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReportsBundle, csvCell, tradesToCsv } from '../src/engine/reports';
import type { TradeRecord } from '../src/shared/types';

test('csvCell neutralizes spreadsheet formula injection prefixes', () => {
  assert.equal(csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(csvCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(csvCell('-10'), "'-10");
  assert.equal(csvCell('@evil'), "'@evil");
  assert.equal(csvCell('normal,text'), '"normal,text"');
});

test('buildReportsBundle and tradesToCsv aggregate PnL accurately', () => {
  const t1: TradeRecord = {
    id: '1',
    contractId: 'c1',
    proposalId: 'p1',
    clientOrderId: 'o1',
    mode: 'demo',
    symbol: 'R_100',
    growthRate: 0.01,
    stake: 10,
    currency: 'USD',
    entryTime: Date.parse('2026-12-28T10:00:00Z'),
    exitTime: Date.parse('2026-12-28T10:01:00Z'),
    entrySpot: 1000,
    exitSpot: 1000.1,
    entryHighBarrier: 1002,
    entryLowBarrier: 998,
    profit: 2,
    profitPct: 20,
    outcome: 'win',
    exitAction: 'SELL_FOR_PROFIT',
    ticksPassed: 5,
    entryEnsemble: {
      score: 85,
      regime: 'ranging_calm',
      agreeingStrategies: ['Strat A'],
      avoidingStrategies: [],
      componentScores: {
        barrier_safety: 85,
        volatility_suitability: 85,
        momentum_tick_pressure: 85,
        mtf_alignment: 85,
        market_structure: 85,
        breakout_pullback: 85,
        reversal_exhaustion: 85,
      },
    },
    accumulatorSnapshot: { barrierDistancePct: 0.2, barrierSafetyScore: 85, survivalEstimate: 0.9, approachSpeed: 0.01 },
    exitReasons: ['=malicious_formula'],
    notes: [],
  };

  const bundle = buildReportsBundle([t1]);
  assert.equal(bundle.totals.trades, 1);
  assert.equal(bundle.totals.wins, 1);
  assert.equal(bundle.totals.netPnl, 2);
  const csv = tradesToCsv([t1]);
  assert.ok(csv.includes("'=malicious_formula"));
});
