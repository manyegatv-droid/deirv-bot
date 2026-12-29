import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAccumulatorQuotes, parseAndValidateQuote } from '../src/engine/accumulator';
import type { Tick } from '../src/shared/types';

function makeCalmTicks(count = 80): Tick[] {
  const base = 1700000000;
  return Array.from({ length: count }, (_, i) => ({
    symbol: 'R_100',
    epoch: base + i,
    quote: 1000 + Math.sin(i * 0.3) * 0.04,
    receivedAt: (base + i) * 1000,
  }));
}

test('rejects proposal missing high/low barriers', () => {
  const q = parseAndValidateQuote(
    { id: 'p1', ask_price: 5, spot: 1000, contract_details: {} },
    'R_100',
    0.01,
    5,
    'USD',
    1
  );
  assert.equal(q.rawValid, false);
  assert.ok(q.validationErrors.some((e) => e.includes('barrier')));
});

test('rejects proposal when spot is outside barriers', () => {
  const q = parseAndValidateQuote(
    {
      id: 'p2',
      ask_price: 5,
      spot: 1005,
      contract_details: { high_barrier: 1002, low_barrier: 998 },
    },
    'R_100',
    0.01,
    5,
    'USD',
    1
  );
  assert.equal(q.rawValid, false);
});

test('prefers safer lower growth rate over highest growth rate when evaluating quotes', () => {
  const ticks = makeCalmTicks();
  const qLow = parseAndValidateQuote(
    {
      id: 'p-1pct',
      ask_price: 2.5,
      spot: 1000,
      contract_details: { high_barrier: 1002.2, low_barrier: 997.8 },
    },
    'R_100',
    0.01,
    2.5,
    'USD',
    1
  );
  const qHigh = parseAndValidateQuote(
    {
      id: 'p-5pct',
      ask_price: 2.5,
      spot: 1000,
      contract_details: { high_barrier: 1000.4, low_barrier: 999.6 },
    },
    'R_100',
    0.05,
    2.5,
    'USD',
    1
  );

  const evalRes = evaluateAccumulatorQuotes({
    symbol: 'R_100',
    ticks,
    quotes: [qHigh, qLow],
    minBarrierSafetyScore: 70,
  });

  assert.equal(evalRes.eligible, true);
  assert.equal(evalRes.selectedQuote?.growthRate, 0.01);
});
