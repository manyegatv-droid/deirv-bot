import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ENSEMBLE_WEIGHTS, DEFAULT_RISK_CONFIG } from '../src/engine/config';
import { DerivWsClient } from '../src/engine/derivClient';
import { EnsembleEngine } from '../src/engine/ensemble';
import { EntryEngine } from '../src/engine/entryEngine';
import { EngineLogger } from '../src/engine/logger';
import { MarketDataEngine } from '../src/engine/marketData';
import { RiskEngine } from '../src/engine/riskEngine';
import { EngineStore } from '../src/engine/store';
import { ApexTradingOrchestrator } from '../src/engine/trader';
import { MockDerivServer } from './mockDerivServer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('integration: Deriv WS flow, duplicate-order prevention, portfolio reconciliation & failed sell safety', async () => {
  const mock = new MockDerivServer({ failSell: true, isVirtual: 1, balance: 10000, barrierHalfWidthPct: 0.25 });
  const url = await mock.start();

  try {
    const logger = new EngineLogger();
    const store = new EngineStore();
    const marketData = new MarketDataEngine(400, 10000);
    const ensembleEngine = new EnsembleEngine(DEFAULT_ENSEMBLE_WEIGHTS, 70);
    const riskEngine = new RiskEngine({
      config: { ...DEFAULT_RISK_CONFIG, minEnsembleScore: 70, minBarrierSafetyScore: 60 },
      logger,
      store,
      initialBalance: 10000,
      currency: 'USD',
    });

    const client = new DerivWsClient({
      wsUrl: url,
      appId: '1089',
      logger,
      events: {
        onStatus: (s) => marketData.setConnected(s === 'connected'),
      },
    });

    await client.connect();
    const auth = await client.authorize('demo-token');
    assert.equal(auth.is_virtual, 1);

    const history = await client.getTicksHistory('R_100', 80);
    marketData.ingestHistory('R_100', history.times, history.prices, Date.now());
    assert.equal(marketData.assessQuality('R_100').isHealthy, true);

    const entryEngine = new EntryEngine({
      marketData,
      ensembleEngine,
      riskEngine,
      store,
      logger,
    });

    // Execute first entry with fixed idempotency key
    const first = await entryEngine.attemptEntry({
      client,
      symbol: 'R_100',
      accountAuthorized: true,
      accountIsVirtual: true,
      currency: 'USD',
      minSymbolStake: 1,
      growthRatesToEvaluate: [0.01, 0.02],
      clientOrderId: 'fixed-order-key-001',
    });
    assert.equal(first.entered, true, first.reason);
    assert.equal(mock.buyCount, 1);

    // Retry with SAME idempotency key — MUST be blocked (no duplicate purchase)
    riskEngine.setOpenContractsCount(0); // Simulate stale count on retry race
    const dup = await entryEngine.attemptEntry({
      client,
      symbol: 'R_100',
      accountAuthorized: true,
      accountIsVirtual: true,
      currency: 'USD',
      minSymbolStake: 1,
      growthRatesToEvaluate: [0.01],
      clientOrderId: 'fixed-order-key-001',
    });
    assert.equal(dup.entered, false);
    assert.ok(dup.reason.includes('Duplicate order prevented'));
    assert.equal(mock.buyCount, 1);

    // Reconnect reconciliation: portfolio still shows active contract
    client.disconnect();
    await client.connect();
    const portfolio = await client.getPortfolio();
    assert.equal(portfolio.length, 1);
    assert.equal(String(portfolio[0].contract_id), first.openContract!.contractId);
    assert.equal(portfolio[0].symbol, 'R_100');

    // Failed sell test: MUST throw and NOT claim contract closed
    await assert.rejects(() => client.sellContract(first.openContract!.contractId, 0));
    assert.equal(mock.activeContracts.size, 1);

    client.disconnect();
  } finally {
    await mock.stop();
  }
});

test('integration: failed fresh proposal does not duplicate orders, alter risk state, or stick in validating stage', async () => {
  // Scan checks 1 growth rate (call #1 succeeds), then fresh pre-buy proposal (call #2 fails)
  const mock = new MockDerivServer({
    failProposalOnCall: 2,
    isVirtual: 1,
    balance: 10000,
    barrierHalfWidthPct: 0.25,
  });
  const url = await mock.start();

  try {
    const logger = new EngineLogger();
    const store = new EngineStore();
    const marketData = new MarketDataEngine(400, 10000);
    const ensembleEngine = new EnsembleEngine(DEFAULT_ENSEMBLE_WEIGHTS, 70);
    const riskEngine = new RiskEngine({
      config: { ...DEFAULT_RISK_CONFIG, minEnsembleScore: 70, minBarrierSafetyScore: 60 },
      logger,
      store,
      initialBalance: 10000,
      currency: 'USD',
    });

    let lastStage = 'idle';
    const client = new DerivWsClient({
      wsUrl: url,
      appId: '1089',
      logger,
      events: {
        onStatus: (s) => marketData.setConnected(s === 'connected'),
      },
    });

    await client.connect();
    await client.authorize('demo-token');
    const history = await client.getTicksHistory('R_100', 80);
    marketData.ingestHistory('R_100', history.times, history.prices, Date.now());

    const entryEngine = new EntryEngine({
      marketData,
      ensembleEngine,
      riskEngine,
      store,
      logger,
      onStatus: (st) => {
        lastStage = st.stage;
      },
    });

    const res = await entryEngine.attemptEntry({
      client,
      symbol: 'R_100',
      accountAuthorized: true,
      accountIsVirtual: true,
      currency: 'USD',
      minSymbolStake: 1,
      growthRatesToEvaluate: [0.01],
      clientOrderId: 'should-not-be-reserved',
    });

    assert.equal(res.entered, false);
    assert.ok(res.reason.includes('Fresh proposal failed'));
    assert.equal(lastStage, 'skipped');
    assert.equal(mock.buyCount, 0);
    assert.equal(store.hasClientOrderId('should-not-be-reserved'), false);
    const riskSnap = riskEngine.getSnapshot();
    assert.equal(riskSnap.openContractsCount, 0);
    assert.equal(riskSnap.executionUncertain, false);
    assert.equal(riskSnap.consecutiveLosses, 0);
    assert.equal(riskSnap.dailyPnl, 0);

    // Ensure sanitized proposal trace logged and OTP keys are always scrubbed
    logger.info('api', 'otp check', { otp: 'SECRET_OTP_12345', nested: { sessionOtp: 'ANOTHER_OTP' } });
    const logs = logger.getRecent(50);
    assert.ok(logs.some((l) => l.message.includes('ACCU proposal trace (scan)')));
    for (const entry of logs) {
      const serialized = JSON.stringify(entry);
      assert.equal(serialized.includes('SECRET_OTP_12345'), false);
      assert.equal(serialized.includes('ANOTHER_OTP'), false);
    }

    client.disconnect();
  } finally {
    await mock.stop();
  }
});

test('integration: orchestrator barrier scalper full lifecycle populates activity ledger, latency metrics, and isolates DEMO/LIVE', async () => {
  const mock = new MockDerivServer({
    failSell: false,
    isVirtual: 1,
    isValidToSell: 1,
    balance: 10000,
    barrierHalfWidthPct: 0.25, // high=1002.5, low=997.5 around 1000
    tickQuote: 1001.8, // 0.7 from 1002.5 = 28% of half-corridor (valid entry zone: 12%..35%)
    proposalSpot: 1000,
  });
  const url = await mock.start();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-lifecycle-'));

  const orchestrator = new ApexTradingOrchestrator({
    derivWsUrl: url,
    derivAuthMode: 'legacy_ws',
    derivDemoApiToken: 'demo-token-lifecycle',
    derivLiveApiToken: '',
    allowLiveTrading: false,
    defaultSymbol: 'R_100',
    enabledSymbols: ['R_100'],
    dataDir: tmpDir,
    risk: {
      ...DEFAULT_RISK_CONFIG,
      minEnsembleScore: 80,
      minBarrierSafetyScore: 70,
    },
  });

  try {
    await orchestrator.start();

    const snapBefore = orchestrator.getSnapshot();
    assert.equal(snapBefore.accounts.demo.verificationStatus, 'verified_demo');
    assert.equal(snapBefore.dataQuality.isHealthy, true);
    assert.equal(snapBefore.barrierScalper?.engineMode, 'barrier_scalper');
    assert.equal(snapBefore.barrierScalper?.evaluation?.state, 'entry_zone_upper');

    const autoRes = orchestrator.setAutomationEnabled(true, 'demo');
    assert.equal(autoRes.ok, true, autoRes.message);

    // Wait for barrier_touch -> Proposal -> Buy -> Monitor -> sell_evaluated -> Early Sell -> Confirmed Sale -> Journal
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      const payload = orchestrator.getActivityPayload();
      if (payload.demo.activitySummary.confirmedSales >= 1 && payload.demo.activitySummary.closedContracts >= 1) {
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    const payload = orchestrator.getActivityPayload();
    assert.ok(payload.demo.activitySummary.proposalsEvaluated >= 1, 'Expected evaluated proposals');
    assert.ok(payload.demo.activitySummary.proposalsValid >= 1, 'Expected valid proposals');
    assert.ok(payload.demo.activitySummary.confirmedBuys >= 1, 'Expected confirmed buy');
    assert.ok(payload.demo.activitySummary.earlySaleSignals >= 1, 'Expected early sale signal');
    assert.ok(payload.demo.activitySummary.confirmedSales >= 1, 'Expected confirmed sale');
    assert.ok(payload.demo.activitySummary.closedContracts >= 1, 'Expected closed contract');
    assert.equal(payload.demo.activitySummary.pendingBuys, 0);
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
    assert.ok(payload.demo.activitySummary.realisedPnl > 0, 'Expected positive realised PnL');

    // Latency metrics populated with real measured values
    assert.ok(payload.demo.latency.signalToProposalMs !== null);
    assert.ok(payload.demo.latency.proposalToBuyMs !== null);
    assert.ok(payload.demo.latency.tickToExitDecisionMs !== null);
    assert.ok(payload.demo.latency.exitDecisionToConfirmedSaleMs !== null);
    assert.ok(payload.demo.latency.avgEvalCycleMs !== null);
    assert.ok(payload.demo.latency.proposalRequestsTotal >= 1);

    // Verify activity feed records expected barrier-scalper lifecycle statuses
    const statuses = new Set(payload.demo.activity.map((i) => i.status));
    assert.ok(statuses.has('barrier_touch'));
    assert.ok(statuses.has('proposal_valid'));
    assert.ok(statuses.has('buy_pending'));
    assert.ok(statuses.has('buy_confirmed'));
    assert.ok(statuses.has('sell_evaluated'));
    assert.ok(statuses.has('early_sale_signal'));
    assert.ok(statuses.has('sell_pending'));
    assert.ok(statuses.has('sell_confirmed'));
    assert.ok(statuses.has('closed'));

    // LIVE slot must stay completely isolated with zero activity/buys/sales
    assert.equal(payload.live.activity.length, 0);
    assert.equal(payload.live.activitySummary.confirmedBuys, 0);
    assert.equal(payload.live.activitySummary.confirmedSales, 0);
    assert.equal(payload.live.activitySummary.closedContracts, 0);
    assert.equal(payload.live.latency.proposalRequestsTotal, 0);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: barrier breach NEVER triggers a buy', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    barrierHalfWidthPct: 0.25, // high=1002.5, low=997.5
    tickQuote: 1003.1, // BREACHED above 1002.5
    proposalSpot: 1000,
  });
  const url = await mock.start();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-breach-'));

  const orchestrator = new ApexTradingOrchestrator({
    derivWsUrl: url,
    derivAuthMode: 'legacy_ws',
    derivDemoApiToken: 'demo-token-breach',
    derivLiveApiToken: '',
    allowLiveTrading: false,
    defaultSymbol: 'R_100',
    enabledSymbols: ['R_100'],
    dataDir: tmpDir,
  });

  try {
    await orchestrator.start();
    const autoRes = orchestrator.setAutomationEnabled(true, 'demo');
    assert.equal(autoRes.ok, true, autoRes.message);
    await new Promise((r) => setTimeout(r, 2400));

    assert.equal(mock.buyCount, 0, 'Must NEVER buy on a breached barrier');
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.activitySummary.confirmedBuys, 0);
    assert.ok(payload.demo.activity.some((i) => i.status === 'barrier_breach'));
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: hard volatile spike skips redundant proposal requests', async () => {
  const mock = new MockDerivServer({ isVirtual: 1, balance: 10000, barrierHalfWidthPct: 0.25 });
  const url = await mock.start();

  try {
    const logger = new EngineLogger();
    const store = new EngineStore();
    const marketData = new MarketDataEngine(400, 10000);
    const ensembleEngine = new EnsembleEngine(DEFAULT_ENSEMBLE_WEIGHTS, 80);
    const riskEngine = new RiskEngine({
      config: DEFAULT_RISK_CONFIG,
      logger,
      store,
      initialBalance: 10000,
      currency: 'USD',
    });

    const client = new DerivWsClient({
      wsUrl: url,
      appId: '1089',
      logger,
      events: {
        onStatus: (s) => marketData.setConnected(s === 'connected'),
      },
    });
    await client.connect();
    await client.authorize('demo-token');

    // Feed calm baseline followed by a huge volatility spike so s12 blocks / regime=volatile_spike
    const nowSec = Math.floor(Date.now() / 1000);
    const times: number[] = [];
    const prices: number[] = [];
    for (let i = 90; i >= 1; i--) {
      times.push(nowSec - i);
      const p = i <= 6 ? 1000 + (i % 2 === 0 ? 18 : -18) : 1000 + Math.sin(i * 0.2) * 0.05;
      prices.push(p);
    }
    marketData.ingestHistory('R_100', times, prices, Date.now());

    let skippedCount = 0;
    const entryEngine = new EntryEngine({
      marketData,
      ensembleEngine,
      riskEngine,
      store,
      logger,
      onLatency: (patch) => {
        if (patch.proposalSkippedDelta) skippedCount += patch.proposalSkippedDelta;
      },
    });

    const res = await entryEngine.attemptEntry({
      client,
      symbol: 'R_100',
      accountAuthorized: true,
      accountIsVirtual: true,
      currency: 'USD',
      minSymbolStake: 1,
      growthRatesToEvaluate: [0.01, 0.02, 0.03],
    });

    assert.equal(res.entered, false);
    assert.equal(res.didRequestProposals, false);
    assert.equal(skippedCount, 1);
    assert.equal(mock.proposalCount, 0);

    client.disconnect();
  } finally {
    await mock.stop();
  }
});
