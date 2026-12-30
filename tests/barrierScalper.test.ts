import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_BARRIER_SCALPER_CONFIG, DEFAULT_RISK_CONFIG } from '../src/engine/config';
import {
  evaluateBarrierEntryCondition,
  evaluateBarrierExit,
  validateBarrierProposal,
} from '../src/engine/barrierScalper';
import type { BarrierReference, DataQualityReport, OpenContractState } from '../src/shared/types';

const ref: BarrierReference = {
  symbol: 'R_100',
  growthRate: 0.01,
  proposalId: 'prop-ref-1',
  referenceSpot: 1000,
  highBarrier: 1002,
  lowBarrier: 998,
  halfCorridorAbs: 2,
  barrierDistancePct: 0.2,
  maximumTicks: 250,
  fetchedAt: Date.now(),
  source: 'deriv_public',
};

const healthyData: DataQualityReport = {
  isHealthy: true,
  isConnected: true,
  isStale: false,
  isDelayed: false,
  isAbnormal: false,
  tickCount: 80,
  tickRatePerMin: 60,
  lastTickAgeMs: 100,
  avgIntervalMs: 1000,
  maxGapMs: 1100,
  abnormalJumpCount: 0,
  reasons: [],
};

function makeContract(overrides: Partial<OpenContractState> = {}): OpenContractState {
  const now = Date.now();
  return {
    contractId: 'C-BS-1',
    proposalId: 'P-BS-1',
    clientOrderId: 'O-BS-1',
    symbol: 'R_100',
    growthRate: 0.01,
    currency: 'USD',
    buyPrice: 20,
    currentSpot: 1000,
    highBarrier: 1002,
    lowBarrier: 998,
    bidPrice: 20.4,
    profit: 0.4,
    profitPct: 2,
    tickCount: 2,
    tickPassed: 2,
    maximumTicks: 250,
    isValidToSell: true,
    isSold: false,
    status: 'open',
    entryTime: now - 2000,
    lastUpdateTime: now,
    sellUnavailableSince: null,
    sellAttemptCount: 0,
    lastSellError: null,
    emergencyMonitoring: false,
    entryEnsembleScore: 0,
    entryRegime: 'unknown',
    entryVolatility: null,
    ...overrides,
  };
}

test('barrierScalper: neutral corridor does not trigger entry', () => {
  const res = evaluateBarrierEntryCondition({
    spot: 1000.2,
    reference: ref,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(res.state, 'inside_neutral');
  assert.equal(res.shouldAttemptEntry, false);
  assert.equal(res.isBreached, false);
});

test('barrierScalper: entry zone near upper and lower barriers triggers proposal validation', () => {
  const up = evaluateBarrierEntryCondition({
    spot: 1001.5, // 0.5 away from 1002 = 25% of half-corridor (between 12% and 35%)
    reference: ref,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(up.state, 'entry_zone_upper');
  assert.equal(up.direction, 'upper');
  assert.equal(up.shouldAttemptEntry, true);
  assert.equal(up.isBreached, false);

  const down = evaluateBarrierEntryCondition({
    spot: 998.5, // 0.5 away from 998 = 25% of half-corridor
    reference: ref,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(down.state, 'entry_zone_lower');
  assert.equal(down.direction, 'lower');
  assert.equal(down.shouldAttemptEntry, true);
  assert.equal(down.isBreached, false);
});

test('barrierScalper: strictly distinguishes too-close buffer and barrier breaches (NEVER enters)', () => {
  const tooClose = evaluateBarrierEntryCondition({
    spot: 1001.9, // 0.1 away = 5% < 12% buffer
    reference: ref,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(tooClose.state, 'too_close_to_barrier');
  assert.equal(tooClose.shouldAttemptEntry, false);
  assert.equal(tooClose.isBreached, false);

  const breachUp = evaluateBarrierEntryCondition({
    spot: 1002.1,
    reference: ref,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(breachUp.state, 'breached_upper');
  assert.equal(breachUp.shouldAttemptEntry, false);
  assert.equal(breachUp.isBreached, true);

  const breachDown = evaluateBarrierEntryCondition({
    spot: 997.9,
    reference: ref,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(breachDown.state, 'breached_lower');
  assert.equal(breachDown.shouldAttemptEntry, false);
  assert.equal(breachDown.isBreached, true);
});

test('barrierScalper: rejects fresh proposal if live spot breaches quoted barrier or payout invalid', () => {
  const breached = validateBarrierProposal({
    proposal: {
      id: 'prop-1',
      ask_price: 20,
      payout: 0,
      spot: 1000,
      contract_details: {
        high_barrier: '1002',
        low_barrier: '998',
        maximum_payout: 6000,
        minimum_stake: '1.00',
      },
    },
    symbol: 'R_100',
    growthRate: 0.01,
    requestedStake: 20,
    currency: 'USD',
    minStake: 1,
    availableBalance: 1000,
    liveSpot: 1002.05,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(breached.valid, false);
  assert.ok(breached.reasons.some((r) => r.includes('breaches fresh proposal barriers')));

  const valid = validateBarrierProposal({
    proposal: {
      id: 'prop-2',
      ask_price: 20,
      payout: 0,
      spot: 1000,
      contract_details: {
        high_barrier: '1002',
        low_barrier: '998',
        maximum_payout: 6000,
        minimum_stake: '1.00',
      },
    },
    symbol: 'R_100',
    growthRate: 0.01,
    requestedStake: 20,
    currency: 'USD',
    minStake: 1,
    availableBalance: 1000,
    liveSpot: 1000.4,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.reasons.length, 0);
});

test('barrierScalper: exit uses real sell_price vs buy_price and enforces isValidToSell gate', () => {
  // No sell_price offer -> HOLD, cannot sell
  const noOffer = evaluateBarrierExit({
    contract: makeContract({ bidPrice: null, profit: 1, profitPct: 5 }),
    dataQuality: healthyData,
    riskConfig: DEFAULT_RISK_CONFIG,
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(noOffer.action, 'HOLD');
  assert.equal(noOffer.canSellNow, false);

  // Positive offer exists, BUT contract not sellable -> canSellNow is false
  const notSellable = evaluateBarrierExit({
    contract: makeContract({ bidPrice: 23, isValidToSell: false }),
    dataQuality: healthyData,
    riskConfig: DEFAULT_RISK_CONFIG,
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(notSellable.canSellNow, false);

  // Real positive net profit (+2%) with spot inside exit barrier proximity -> SELL_FOR_PROFIT
  const scalpProfit = evaluateBarrierExit({
    contract: makeContract({ bidPrice: 20.4, currentSpot: 1001.4 }), // 0.6 away = 30% <= 40%
    dataQuality: healthyData,
    riskConfig: DEFAULT_RISK_CONFIG,
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(scalpProfit.action, 'SELL_FOR_PROFIT');
  assert.equal(scalpProfit.shouldSell, true);
  assert.equal(scalpProfit.canSellNow, true);
  assert.equal(scalpProfit.metrics.netProfit, 0.4);

  // Exit cost wipes out apparent gain -> HOLD (never claims profit)
  const wipedByCost = evaluateBarrierExit({
    contract: makeContract({ bidPrice: 20.4, currentSpot: 1001.4 }),
    dataQuality: healthyData,
    riskConfig: DEFAULT_RISK_CONFIG,
    scalperConfig: { ...DEFAULT_BARRIER_SCALPER_CONFIG, estimatedExitCost: 0.5 },
  });
  assert.equal(wipedByCost.action, 'HOLD');
  assert.equal(wipedByCost.metrics.netProfit, -0.1);
});
