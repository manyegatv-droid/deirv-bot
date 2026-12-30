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

test('accepts real Deriv Options API ACCU proposal with payout: 0 and parses tick_size_barrier_percentage string', () => {
  const q = parseAndValidateQuote(
    {
      id: '2e632b87-6550-4954-98d8-97a68f3eb58c',
      ask_price: 23.95,
      payout: 0,
      spot: 328.46,
      contract_details: {
        barrier_spot_distance: '0.200',
        high_barrier: '328.660',
        low_barrier: '328.260',
        maximum_payout: 6000,
        maximum_stake: '1000.00',
        maximum_ticks: 250,
        minimum_stake: '1.00',
        tick_size_barrier: 0.000606152908,
        tick_size_barrier_percentage: '0.06062%',
        ticks_stayed_in: [1, 7, 36],
      },
      validation_params: {
        max_payout: '6000.00',
        max_ticks: 250,
        stake: { max: '1000.00', min: '1.00' },
        take_profit: { max: '5976.05', min: '0.01' },
      },
    },
    'R_100',
    0.01,
    23.95,
    'USD',
    null,
    9580
  );

  assert.equal(q.rawValid, true, q.validationErrors.join('; '));
  assert.equal(q.errorKind, 'none');
  assert.equal(q.payout, null);
  assert.equal(q.maximumPayout, 6000);
  assert.equal(q.tickSizeBarrierPct, 0.06062);
  assert.equal(q.maximumStake, 1000);
  assert.equal(q.minStake, 1);
  assert.equal(q.maximumTicks, 250);
  assert.ok(q.barrierDistancePct > 0.05);
});

test('distinguishes malformed payout / maximum_payout API response errors from validation errors', () => {
  const negPayout = parseAndValidateQuote(
    {
      id: 'p-neg',
      ask_price: 10,
      payout: -5,
      spot: 1000,
      contract_details: { high_barrier: 1002, low_barrier: 998 },
    },
    'R_100',
    0.01,
    10,
    'USD',
    1
  );
  assert.equal(negPayout.rawValid, false);
  assert.equal(negPayout.errorKind, 'api_response');

  const lowMaxPayout = parseAndValidateQuote(
    {
      id: 'p-max',
      ask_price: 25,
      payout: 0,
      spot: 1000,
      contract_details: { high_barrier: 1002, low_barrier: 998, maximum_payout: 20 },
    },
    'R_100',
    0.01,
    25,
    'USD',
    1
  );
  assert.equal(lowMaxPayout.rawValid, false);
  assert.equal(lowMaxPayout.errorKind, 'validation');
  assert.ok(lowMaxPayout.validationErrors.some((e) => e.includes('maximum_payout')));

  const belowProposalMinStake = parseAndValidateQuote(
    {
      id: 'p-min',
      ask_price: 0.5,
      payout: 0,
      spot: 1000,
      contract_details: { high_barrier: 1002, low_barrier: 998, minimum_stake: '1.00' },
    },
    'R_100',
    0.01,
    0.5,
    'USD',
    null
  );
  assert.equal(belowProposalMinStake.rawValid, false);
  assert.equal(belowProposalMinStake.errorKind, 'validation');
  assert.ok(belowProposalMinStake.validationErrors.some((e) => e.includes('minimum stake')));
});
