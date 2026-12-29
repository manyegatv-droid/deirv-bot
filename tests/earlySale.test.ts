import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RISK_CONFIG } from '../src/engine/config';
import { evaluateEarlySale } from '../src/engine/earlySale';
import type { DataQualityReport, OpenContractState } from '../src/shared/types';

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
    contractId: 'C-1',
    proposalId: 'P-1',
    clientOrderId: 'O-1',
    symbol: 'R_100',
    growthRate: 0.01,
    currency: 'USD',
    buyPrice: 10,
    currentSpot: 1000,
    highBarrier: 1002,
    lowBarrier: 998,
    bidPrice: 10.2,
    profit: 0.2,
    profitPct: 2,
    tickCount: 2,
    tickPassed: 2,
    isValidToSell: true,
    isSold: false,
    status: 'open',
    entryTime: now - 5000,
    lastUpdateTime: now,
    sellUnavailableSince: null,
    emergencyMonitoring: false,
    entryEnsembleScore: 84,
    entryRegime: 'ranging_calm',
    ...overrides,
  };
}

test('returns HOLD when contract is healthy and within target bounds', () => {
  const d = evaluateEarlySale({
    contract: makeContract(),
    ensemble: null,
    dataQuality: healthyData,
    barrierApproachSpeed: 0.05,
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(d.action, 'HOLD');
  assert.equal(d.shouldSell, false);
});

test('returns SELL_FOR_PROFIT when take profit percentage reached', () => {
  const d = evaluateEarlySale({
    contract: makeContract({ profit: 1.3, profitPct: 13 }),
    ensemble: null,
    dataQuality: healthyData,
    barrierApproachSpeed: 0.05,
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(d.action, 'SELL_FOR_PROFIT');
  assert.equal(d.shouldSell, true);
  assert.equal(d.canSellNow, true);
});

test('returns EMERGENCY_EXIT and flags unavailable selling when feed disconnects', () => {
  const d = evaluateEarlySale({
    contract: makeContract({ isValidToSell: false }),
    ensemble: null,
    dataQuality: { ...healthyData, isHealthy: false, isConnected: false, reasons: ['Disconnected'] },
    barrierApproachSpeed: 0.1,
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(d.action, 'EMERGENCY_EXIT');
  assert.equal(d.shouldSell, true);
  assert.equal(d.canSellNow, false);
  assert.ok(d.reasons.some((r) => r.includes('emergency monitoring active')));
});

test('returns SELL_TO_REDUCE_RISK when spot approaches barrier dangerously close', () => {
  const d = evaluateEarlySale({
    contract: makeContract({ currentSpot: 1001.98 }),
    ensemble: null,
    dataQuality: healthyData,
    barrierApproachSpeed: 0.05,
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(d.action, 'SELL_TO_REDUCE_RISK');
  assert.equal(d.urgency, 'critical');
});

test('returns CLOSE_AT_TIME_LIMIT when holding time exceeds maxHoldSeconds', () => {
  const now = Date.now();
  const d = evaluateEarlySale({
    contract: makeContract({ entryTime: now - 150000 }),
    ensemble: null,
    dataQuality: healthyData,
    barrierApproachSpeed: 0.02,
    riskConfig: DEFAULT_RISK_CONFIG,
    nowMs: now,
  });
  assert.equal(d.action, 'CLOSE_AT_TIME_LIMIT');
});
