import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RISK_CONFIG } from '../src/engine/config';
import { EngineLogger } from '../src/engine/logger';
import { RiskEngine } from '../src/engine/riskEngine';
import type { DataQualityReport } from '../src/shared/types';

const healthyData: DataQualityReport = {
  isHealthy: true,
  isConnected: true,
  isStale: false,
  isDelayed: false,
  isAbnormal: false,
  tickCount: 100,
  tickRatePerMin: 60,
  lastTickAgeMs: 200,
  avgIntervalMs: 1000,
  maxGapMs: 1200,
  abnormalJumpCount: 0,
  reasons: [],
};

test('computes 0.25% stake target and never uses martingale after a loss', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 10000,
    currency: 'USD',
  });
  risk.setDemoVerified(true);

  const stakeBefore = risk.computePlannedStake();
  assert.equal(stakeBefore, 25); // 0.25% of 10,000

  risk.recordTradeOutcome(-25);
  risk.setAccountBalance(9975);
  const stakeAfterLoss = risk.computePlannedStake();
  assert.ok(stakeAfterLoss <= stakeBefore, 'Stake must NEVER increase after a loss');
});

test('triggers emergency shutdown after 2 consecutive losses and requires manual restart', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 10000,
  });
  risk.setDemoVerified(true);

  risk.recordTradeOutcome(-10);
  assert.equal(risk.getSnapshot().emergencyShutdown, false);
  risk.recordTradeOutcome(-10);
  assert.equal(risk.getSnapshot().emergencyShutdown, true);

  const check = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(check.allowed, false);

  const restarted = risk.manualRestart();
  assert.equal(restarted.ok, true);
  assert.equal(risk.getSnapshot().emergencyShutdown, false);
});

test('enforces 1% daily and 3% weekly loss limits and blocks manual restart once breached', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 1000,
  });
  risk.setDemoVerified(true);

  risk.recordTradeOutcome(-10.5); // > 1% of 1000
  assert.equal(risk.getSnapshot().emergencyShutdown, true);
  assert.equal(risk.manualRestart().ok, false);

  const weeklyRisk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 1000,
  });
  weeklyRisk.setDemoVerified(true);
  // 3 losses across 3 days totaling -31 (-3.1%)
  weeklyRisk.recordTradeOutcome(-9, new Date('2026-12-28T10:00:00Z'));
  weeklyRisk.recordTradeOutcome(-10, new Date('2026-12-29T10:00:00Z'));
  weeklyRisk.recordTradeOutcome(-12, new Date('2026-12-30T10:00:00Z'));
  assert.equal(weeklyRisk.getSnapshot().emergencyShutdown, true);
  assert.equal(weeklyRisk.manualRestart().ok, false);
});

test('blocks trading when min stake exceeds 0.25% budget, demo unverified, or account is live', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 200, // 0.25% = 0.50 < minStake 1.00
  });

  // Unverified demo check
  const unverifiedCheck = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 0.1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(unverifiedCheck.allowed, false);
  assert.ok(unverifiedCheck.reasons.some((r) => r.includes('DEMO account verification required')));

  risk.setDemoVerified(true);

  const budgetCheck = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(budgetCheck.allowed, false);
  assert.ok(budgetCheck.reasons.some((r) => r.includes('exceeds permitted risk budget')));

  // Permanent live lock even if authorizeLiveTrading is called with old confirm phrase
  const liveAttempt = risk.authorizeLiveTrading(true, 'I_AUTHORIZE_LIVE_TRADING');
  assert.equal(liveAttempt.ok, false);

  const liveCheck = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 0.1,
    accountAuthorized: true,
    accountIsVirtual: false,
  });
  assert.equal(liveCheck.allowed, false);
  assert.ok(liveCheck.reasons.some((r) => r.includes('Real-money account rejected in DEMO mode')));
});

test('blocks trading and manual restart during execution uncertainty halt', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 10000,
  });
  risk.setDemoVerified(true);
  risk.markExecutionUncertain('Buy response timeout');

  assert.equal(risk.manualRestart().ok, false);
  const check = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(check.allowed, false);
  assert.ok(check.reasons.some((r) => r.includes('uncertainty')));

  risk.clearExecutionUncertainty();
  assert.equal(risk.isExecutionUncertain(), false);
});

test('blocks opening a second simultaneous contract and blocks stale data', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 10000,
  });
  risk.setDemoVerified(true);
  risk.setOpenContractsCount(1);
  const check = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(check.allowed, false);
  assert.ok(check.reasons.some((r) => r.includes('Maximum open contracts')));

  risk.setOpenContractsCount(0);
  const staleCheck = risk.checkCanOpenTrade({
    dataQuality: { ...healthyData, isHealthy: false, isStale: true, reasons: ['Tick feed stale'] },
    minSymbolStake: 1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(staleCheck.allowed, false);
  assert.ok(staleCheck.reasons.some((r) => r.includes('Market data unreliable')));
});
