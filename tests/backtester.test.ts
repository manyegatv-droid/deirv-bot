import test from 'node:test';
import assert from 'node:assert/strict';
import { runBacktest } from '../src/engine/backtester';
import type { Tick } from '../src/shared/types';

test('historical tick replay runs cleanly on calm synthetic ticks with transparent disclaimer', () => {
  const base = 1700000000;
  const ticks: Tick[] = Array.from({ length: 180 }, (_, i) => ({
    symbol: 'R_100',
    epoch: base + i,
    quote: 1000 + Math.sin(i * 0.25) * 0.06,
    receivedAt: (base + i) * 1000,
  }));

  const summary = runBacktest({
    symbol: 'R_100',
    ticks,
    growthRate: 0.01,
    startingBalance: 1000,
    barrierHalfWidthPct: 0.12,
  });

  assert.equal(summary.ticksProcessed, 180);
  assert.ok(summary.evaluationsRun > 0);
  assert.ok(summary.disclaimer.includes('NOT guarantee'));
});

test('simulated barrier breach records exact -100% stake loss', () => {
  const base = 1700000000;
  const ticks: Tick[] = Array.from({ length: 100 }, (_, i) => ({
    symbol: 'R_100',
    epoch: base + i,
    quote: 1000 + Math.sin(i * 0.25) * 0.04,
    receivedAt: (base + i) * 1000,
  }));
  // Inject large jump mid-series to trigger barrier breach if a trade is active
  ticks[70].quote = 1015;
  ticks[71].quote = 1000;

  const summary = runBacktest({
    symbol: 'R_100',
    ticks,
    growthRate: 0.01,
    startingBalance: 1000,
    barrierHalfWidthPct: 0.1,
  });

  for (const t of summary.trades) {
    if (t.exitReason === 'BARRIER_BREACH') {
      assert.equal(t.profit, -t.stake);
    }
  }
});
