import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_BARRIER_SCALPER_CONFIG, DEFAULT_RISK_CONFIG } from '../src/engine/config';
import { validateBarrierProposal } from '../src/engine/barrierScalper';
import { EngineLogger } from '../src/engine/logger';
import { RiskEngine } from '../src/engine/riskEngine';
import { EngineStore } from '../src/engine/store';
import type { DataQualityReport } from '../src/shared/types';

function healthyDq(): DataQualityReport {
  return {
    isHealthy: true,
    isConnected: true,
    isStale: false,
    isDelayed: false,
    isAbnormal: false,
    tickCount: 60,
    tickRatePerMin: 60,
    lastTickAgeMs: 400,
    avgIntervalMs: 1000,
    maxGapMs: 1500,
    abnormalJumpCount: 0,
    reasons: [],
  };
}

test('manual stake: rejects invalid, zero, negative, >2 decimals, below min, above max, over balance, and over risk budget without modifying stored stake', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-stake-'));
  const logger = new EngineLogger(tmpDir);
  const store = new EngineStore(tmpDir, 'engine-state.json');
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG, // 1% daily, 3% weekly
    logger,
    store,
    tradingMode: 'demo',
    initialBalance: 1000, // dailyRemaining = 10, weeklyRemaining = 30
    currency: 'USD',
  });
  risk.setDemoVerified(true);

  const limits = { minSymbolStake: 1, maxSymbolStake: 500, symbol: 'R_100' };

  // Save a valid exact manual stake of 5.25
  const validSave = risk.setStakeSettings({ stakeMode: 'manual', manualStake: 5.25, ...limits });
  assert.equal(validSave.ok, true);
  assert.equal(validSave.settings.manualStake, 5.25);
  assert.equal(validSave.auditEntry?.effectiveStake, 5.25);

  const badCases: unknown[] = [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 5.123, 0.5, 501, 1500, 15];
  for (const bad of badCases) {
    const res = risk.setStakeSettings({
      stakeMode: 'manual',
      manualStake: bad as number,
      ...limits,
    });
    assert.equal(res.ok, false, `Expected stake ${String(bad)} to be rejected`);
    assert.ok(res.reasons.length >= 1, `Expected rejection reason for ${String(bad)}`);
    // Must NEVER silently alter previously saved stake
    assert.equal(risk.computePlannedStake(), 5.25);
    assert.equal(risk.getStakeSettings().manualStake, 5.25);
  }
});

test('manual stake: persists across restarts and records audit log entries per mode (DEMO/LIVE isolated)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-stake-persist-'));
  const logger = new EngineLogger(tmpDir);

  const demoStore1 = new EngineStore(tmpDir, 'engine-state.json');
  const liveStore1 = new EngineStore(tmpDir, 'engine-state-live.json');
  const demoRisk1 = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    store: demoStore1,
    tradingMode: 'demo',
    initialBalance: 5000,
    currency: 'USD',
  });
  const liveRisk1 = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    store: liveStore1,
    tradingMode: 'live',
    initialBalance: 2000,
    currency: 'USD',
  });

  assert.equal(
    demoRisk1.setStakeSettings({
      stakeMode: 'manual',
      manualStake: 12.5,
      minSymbolStake: 1,
      maxSymbolStake: 500,
      symbol: 'R_100',
      hasOpenContract: true,
    }).ok,
    true
  );
  assert.equal(
    liveRisk1.setStakeSettings({
      stakeMode: 'manual',
      manualStake: 3.75,
      minSymbolStake: 1,
      maxSymbolStake: 500,
      symbol: 'R_100',
    }).ok,
    true
  );

  // Simulate process restart by re-instantiating stores & risk engines
  const demoStore2 = new EngineStore(tmpDir, 'engine-state.json');
  const liveStore2 = new EngineStore(tmpDir, 'engine-state-live.json');
  const demoRisk2 = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    store: demoStore2,
    tradingMode: 'demo',
    initialBalance: 5000,
    currency: 'USD',
  });
  const liveRisk2 = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    store: liveStore2,
    tradingMode: 'live',
    initialBalance: 2000,
    currency: 'USD',
  });

  assert.equal(demoRisk2.getStakeSettings().stakeMode, 'manual');
  assert.equal(demoRisk2.computePlannedStake(), 12.5);
  assert.equal(liveRisk2.getStakeSettings().stakeMode, 'manual');
  assert.equal(liveRisk2.computePlannedStake(), 3.75);

  const demoAudit = demoStore2.getStakeAuditLog(10);
  assert.equal(demoAudit.length, 1);
  assert.equal(demoAudit[0].nextManualStake, 12.5);
  assert.ok(demoAudit[0].note.includes('open contract unchanged'));

  const liveAudit = liveStore2.getStakeAuditLog(10);
  assert.equal(liveAudit.length, 1);
  assert.equal(liveAudit[0].nextManualStake, 3.75);
});

test('manual stake: checkCanOpenTrade blocks when persisted stake exceeds remaining daily budget after a loss', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-stake-budget-'));
  const logger = new EngineLogger(tmpDir);
  const store = new EngineStore(tmpDir, 'engine-state.json');
  const risk = new RiskEngine({
    config: DEFAULT_RISK_CONFIG,
    logger,
    store,
    tradingMode: 'demo',
    initialBalance: 1000, // 1% daily = 10
    currency: 'USD',
  });
  risk.setDemoVerified(true);

  assert.equal(
    risk.setStakeSettings({
      stakeMode: 'manual',
      manualStake: 8,
      minSymbolStake: 1,
      maxSymbolStake: 500,
      symbol: 'R_100',
    }).ok,
    true
  );

  // Record a -5 loss -> daily remaining drops to 5 -> stake of 8 must be blocked verbatim
  risk.recordTradeOutcome(-5);
  const check = risk.checkCanOpenTrade({
    dataQuality: healthyDq(),
    minSymbolStake: 1,
    maxSymbolStake: 500,
    accountAuthorized: true,
    accountIsVirtual: true,
    demoVerified: true,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.plannedStake, 8); // Never silently lowered!
  assert.ok(check.reasons.some((r) => r.includes('remaining daily loss budget')));
});

test('manual stake: validateBarrierProposal rejects ask_price mismatch under strictExactStake', () => {
  const res = validateBarrierProposal({
    proposal: {
      id: 'prop-exact-1',
      ask_price: 10.5,
      payout: 0,
      spot: 1000,
      contract_details: {
        high_barrier: '1002.5',
        low_barrier: '997.5',
        maximum_stake: 500,
        maximum_ticks: 50,
      },
    },
    symbol: 'R_100',
    growthRate: 0.01,
    requestedStake: 10,
    currency: 'USD',
    minStake: 1,
    maxStake: 500,
    availableBalance: 1000,
    liveSpot: 1000.2,
    strictExactStake: true,
    config: DEFAULT_BARRIER_SCALPER_CONFIG,
  });
  assert.equal(res.valid, false);
  assert.ok(res.reasons.some((r) => r.includes('does not match configured exact stake')));
});
