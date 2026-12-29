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
import { MockDerivServer } from './mockDerivServer';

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

    // Failed sell test: MUST throw and NOT claim contract closed
    await assert.rejects(() => client.sellContract(first.openContract!.contractId, 0));
    assert.equal(mock.activeContracts.size, 1);

    client.disconnect();
  } finally {
    await mock.stop();
  }
});
