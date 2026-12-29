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

test('enforces 1% daily loss limit and blocks manual restart once breached', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 1000,
  });

  risk.recordTradeOutcome(-10.5); // > 1% of 1000
  assert.equal(risk.getSnapshot().emergencyShutdown, true);
  const restart = risk.manualRestart();
  assert.equal(restart.ok, false);
});

test('blocks trading when min stake exceeds 0.25% budget or account is live without opt-in', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 200, // 0.25% = 0.50 < minStake 1.00
  });

  const budgetCheck = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(budgetCheck.allowed, false);
  assert.ok(budgetCheck.reasons.some((r) => r.includes('exceeds permitted risk budget')));

  const liveCheck = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 0.1,
    accountAuthorized: true,
    accountIsVirtual: false,
  });
  assert.equal(liveCheck.allowed, false);
  assert.ok(liveCheck.reasons.some((r) => r.includes('locked to demo mode')));
});

test('blocks opening a second simultaneous contract', () => {
  const logger = new EngineLogger();
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    initialBalance: 10000,
  });
  risk.setOpenContractsCount(1);
  const check = risk.checkCanOpenTrade({
    dataQuality: healthyData,
    minSymbolStake: 1,
    accountAuthorized: true,
    accountIsVirtual: true,
  });
  assert.equal(check.allowed, false);
  assert.ok(check.reasons.some((r) => r.includes('Maximum open contracts')));
});
