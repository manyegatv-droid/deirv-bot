import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApexTradingOrchestrator } from '../src/engine/trader';
import { EngineLogger } from '../src/engine/logger';
import { parseAndValidateQuote } from '../src/engine/accumulator';
import { MockDerivServer } from './mockDerivServer';

test('demo hardening: public feed + auth demo verification + rejected live account + restart reconciliation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-hardening-'));
  const mockDemo = new MockDerivServer({ isVirtual: 1, balance: 10000, barrierHalfWidthPct: 0.25 });
  const demoUrl = await mockDemo.start();

  try {
    const engine = new ApexTradingOrchestrator({
      derivWsUrl: demoUrl,
      derivAuthMode: 'legacy_ws',
      derivAppId: '1089',
      derivApiToken: 'secret_demo_token_XYZ987',
      dataDir: tmpDir,
    });

    await engine.start();
    const snap = engine.getSnapshot();
    assert.equal(snap.connection.status, 'connected');
    assert.equal(snap.account.authConnectionStatus, 'connected');
    assert.equal(snap.account.demoVerificationStatus, 'verified_demo');
    assert.equal(snap.account.isVirtual, true);
    assert.equal(snap.account.loginId, 'VRTC999001');
    assert.equal(snap.tradingMode, 'demo');
    assert.equal(snap.liveAuthorized, false);

    // Ensure token never leaked into any log entry
    const logs = engine.logger.getRecent(100);
    for (const entry of logs) {
      assert.equal(entry.message.includes('secret_demo_token_XYZ987'), false);
      assert.equal(JSON.stringify(entry.data || {}).includes('secret_demo_token_XYZ987'), false);
    }

    // Exactly-once closed contract accounting guard
    assert.equal(engine.store.markContractClosed('CONTRACT-ONCE-1'), true);
    assert.equal(engine.store.markContractClosed('CONTRACT-ONCE-1'), false);

    // Persist an open contract + uncertainty halt and verify restart preserves both
    engine.store.setOpenContract({
      contractId: 'C-PERSIST',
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
      entryTime: Date.now(),
      lastUpdateTime: Date.now(),
      sellUnavailableSince: null,
      sellAttemptCount: 0,
      lastSellError: null,
      emergencyMonitoring: false,
      entryEnsembleScore: 85,
      entryRegime: 'ranging_calm',
      entryVolatility: 0.0001,
    });
    engine.riskEngine.markExecutionUncertain('Simulated timeout');
    engine.stop();

    const restarted = new ApexTradingOrchestrator({
      derivWsUrl: demoUrl,
      derivAuthMode: 'legacy_ws',
      derivAppId: '1089',
      derivApiToken: 'secret_demo_token_XYZ987',
      dataDir: tmpDir,
    });
    assert.equal(restarted.riskEngine.isExecutionUncertain(), true);
    assert.equal(restarted.getSnapshot().openContract?.contractId, 'C-PERSIST');
    restarted.stop();
  } finally {
    await mockDemo.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('demo hardening: rejects real-money account token permanently and locks automation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-live-reject-'));
  const mockLive = new MockDerivServer({ isVirtual: 0, balance: 500 });
  const liveUrl = await mockLive.start();

  try {
    const engine = new ApexTradingOrchestrator({
      derivWsUrl: liveUrl,
      derivAuthMode: 'legacy_ws',
      derivAppId: '1089',
      derivApiToken: 'live_token_should_be_rejected_123',
      dataDir: tmpDir,
    });
    await engine.start();

    const snap = engine.getSnapshot();
    assert.equal(snap.account.demoVerificationStatus, 'rejected_live');
    assert.equal(snap.account.authorized, false);
    assert.equal(snap.risk.emergencyShutdown, true);
    assert.equal(engine.setAutomationEnabled(true).ok, false);

    engine.stop();
  } finally {
    await mockLive.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('demo hardening: public feed works without any token and locks Auto Trading', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-public-only-'));
  const mock = new MockDerivServer({ isVirtual: 1 });
  const url = await mock.start();

  try {
    const engine = new ApexTradingOrchestrator({
      derivWsUrl: url,
      derivAppId: '1089',
      derivApiToken: '',
      dataDir: tmpDir,
    });
    await engine.start();

    const snap = engine.getSnapshot();
    assert.equal(snap.connection.status, 'connected');
    assert.equal(snap.account.demoVerificationStatus, 'no_token');
    assert.equal(engine.setAutomationEnabled(true).ok, false);

    engine.stop();
  } finally {
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('demo hardening: logger scrubs registered secrets and quote validator checks payout & balance', () => {
  const logger = new EngineLogger();
  logger.registerSecret('SUPER_SECRET_DERIV_TOKEN_999');
  logger.error('api', 'Auth failed using SUPER_SECRET_DERIV_TOKEN_999', {
    nested: { raw: 'token was SUPER_SECRET_DERIV_TOKEN_999' },
    list: ['ok', 'SUPER_SECRET_DERIV_TOKEN_999'],
  });
  const entry = logger.getRecent(1)[0];
  assert.ok(!entry.message.includes('SUPER_SECRET_DERIV_TOKEN_999'));
  assert.ok(!JSON.stringify(entry.data).includes('SUPER_SECRET_DERIV_TOKEN_999'));

  const badPayout = parseAndValidateQuote(
    {
      id: 'p-bad',
      ask_price: 10,
      payout: 8,
      spot: 1000,
      contract_details: { high_barrier: 1002, low_barrier: 998 },
    },
    'R_100',
    0.01,
    10,
    'USD',
    1,
    100
  );
  assert.equal(badPayout.rawValid, false);
  assert.ok(badPayout.validationErrors.some((e) => e.includes('payout')));

  const overBalance = parseAndValidateQuote(
    {
      id: 'p-bal',
      ask_price: 50,
      spot: 1000,
      contract_details: { high_barrier: 1002, low_barrier: 998 },
    },
    'R_100',
    0.01,
    50,
    'USD',
    1,
    20
  );
  assert.equal(overBalance.rawValid, false);
  assert.ok(overBalance.validationErrors.some((e) => e.includes('available account balance')));
});
