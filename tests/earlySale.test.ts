import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RISK_CONFIG } from '../src/engine/config';
import { evaluateEarlySale } from '../src/engine/earlySale';
import type { DataQualityReport, OpenContractState, Tick } from '../src/shared/types';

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
    maximumTicks: 100,
    isValidToSell: true,
    isSold: false,
    status: 'open',
    entryTime: now - 5000,
    lastUpdateTime: now,
    sellUnavailableSince: null,
    sellAttemptCount: 0,
    lastSellError: null,
    emergencyMonitoring: false,
    entryEnsembleScore: 84,
    entryRegime: 'ranging_calm',
    entryVolatility: 0.0001,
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

test('returns SELL_FOR_PROFIT when sale value reaches take profit target', () => {
  const d = evaluateEarlySale({
    contract: makeContract({ bidPrice: 11.3, profit: 1.3, profitPct: 13 }),
    ensemble: null,
    dataQuality: healthyData,
    barrierApproachSpeed: 0.05,
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(d.action, 'SELL_FOR_PROFIT');
  assert.equal(d.shouldSell, true);
  assert.equal(d.canSellNow, true);
  assert.equal(d.metrics.saleValue, 11.3);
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

test('returns SELL_TO_REDUCE_RISK on adverse tick momentum toward closer barrier', () => {
  const base = 1700000000;
  const ticks: Tick[] = [
    { symbol: 'R_100', epoch: base, quote: 1000.6, receivedAt: base * 1000 },
    { symbol: 'R_100', epoch: base + 1, quote: 1000.9, receivedAt: (base + 1) * 1000 },
    { symbol: 'R_100', epoch: base + 2, quote: 1001.2, receivedAt: (base + 2) * 1000 },
    { symbol: 'R_100', epoch: base + 3, quote: 1001.6, receivedAt: (base + 3) * 1000 },
  ];
  const d = evaluateEarlySale({
    contract: makeContract({ currentSpot: 1001.6, highBarrier: 1002, lowBarrier: 998 }),
    ensemble: null,
    dataQuality: healthyData,
    barrierApproachSpeed: 0.1,
    riskConfig: DEFAULT_RISK_CONFIG,
    recentTicks: ticks,
  });
  assert.equal(d.action, 'SELL_TO_REDUCE_RISK');
  assert.ok(d.reasons.some((r) => r.includes('Adverse tick momentum')));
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

test('returns CLOSE_AT_TIME_LIMIT when approaching maximum contract ticks', () => {
  const d = evaluateEarlySale({
    contract: makeContract({ tickPassed: 99, maximumTicks: 100 }),
    ensemble: null,
    dataQuality: healthyData,
    barrierApproachSpeed: 0.02,
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(d.action, 'CLOSE_AT_TIME_LIMIT');
  assert.ok(d.reasons.some((r) => r.includes('max ticks')));
});
