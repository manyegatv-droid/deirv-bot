import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApexTradingOrchestrator } from '../src/engine/trader';
import { EngineStore } from '../src/engine/store';
import type { OpenContractState, TradeRecord } from '../src/shared/types';
import { MockDerivServer } from './mockDerivServer';

function makeOpenContract(contractId: string, overrides: Partial<OpenContractState> = {}): OpenContractState {
  const now = Date.now();
  return {
    contractId,
    proposalId: `prop-${contractId}`,
    clientOrderId: `ord-${contractId}`,
    symbol: 'R_100',
    growthRate: 0.01,
    currency: 'USD',
    buyPrice: 20,
    currentSpot: 1000.5,
    highBarrier: 1002.5,
    lowBarrier: 997.5,
    bidPrice: 23,
    profit: 3,
    profitPct: 15,
    tickCount: 5,
    tickPassed: 5,
    maximumTicks: 100,
    isValidToSell: true,
    isSold: false,
    status: 'open',
    entryTime: now - 4000,
    lastUpdateTime: now,
    sellUnavailableSince: null,
    sellAttemptCount: 0,
    lastSellError: null,
    emergencyMonitoring: false,
    entryEnsembleScore: 0,
    entryRegime: 'unknown',
    entryVolatility: null,
    lifecycleState: 'ACTIVE',
    ...overrides,
  };
}

function makeOpenTrade(contractId: string, buyPrice = 20): TradeRecord {
  return {
    id: `trade-${contractId}`,
    contractId,
    proposalId: `prop-${contractId}`,
    clientOrderId: `ord-${contractId}`,
    mode: 'demo',
    symbol: 'R_100',
    growthRate: 0.01,
    stake: buyPrice,
    currency: 'USD',
    entryTime: Date.now() - 4000,
    exitTime: null,
    entrySpot: 1000,
    exitSpot: null,
    entryHighBarrier: 1002.5,
    entryLowBarrier: 997.5,
    profit: null,
    profitPct: null,
    outcome: 'open',
    exitAction: null,
    ticksPassed: 0,
    entryEnsemble: {
      score: 0,
      regime: 'unknown',
      agreeingStrategies: ['barrier_scalper_upper'],
      avoidingStrategies: [],
      componentScores: {
        barrier_safety: 0,
        volatility_suitability: 0,
        momentum_tick_pressure: 0,
        mtf_alignment: 0,
        market_structure: 0,
        breakout_pullback: 0,
        reversal_exhaustion: 0,
      },
    },
    accumulatorSnapshot: {
      barrierDistancePct: 0.25,
      barrierSafetyScore: 0,
      survivalEstimate: 0,
      approachSpeed: 0.05,
    },
    exitReasons: [],
    notes: [],
  };
}

async function createStartedOrchestrator(
  mock: MockDerivServer,
  tmpDir: string,
  seed?: (store: EngineStore) => void
): Promise<ApexTradingOrchestrator> {
  if (seed) {
    const store = new EngineStore(tmpDir, 'engine-state.json');
    seed(store);
  }
  const url = await mock.start();
  const orchestrator = new ApexTradingOrchestrator({
    derivWsUrl: url,
    derivAuthMode: 'legacy_ws',
    derivDemoApiToken: 'demo-token-sell-test',
    derivLiveApiToken: '',
    allowLiveTrading: false,
    defaultSymbol: 'R_100',
    enabledSymbols: ['R_100'],
    dataDir: tmpDir,
  });
  await orchestrator.start();
  return orchestrator;
}

test('sellLifecycle: successful sale records txn ID, proceeds, PnL once, and accurate counters', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    pocProfitOverride: 0.1,
    pocBidPriceOverride: 20.1,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-ok-'));
  mock.activeContracts.set('C-OK', { symbol: 'R_100', buy_price: 20, spot: 1000.2, high: 1002.5, low: 997.5 });
  const orchestrator = await createStartedOrchestrator(mock, tmpDir, (store) => {
    store.setOpenContract(makeOpenContract('C-OK'));
    store.upsertTrade(makeOpenTrade('C-OK', 20));
  });

  try {
    const res = await orchestrator.triggerManualSell('demo');
    assert.equal(res.ok, true, res.message);
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.openContract, null);
    assert.equal(payload.demo.activitySummary.activeContracts, 0);
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
    assert.equal(payload.demo.activitySummary.confirmedSales, 1);
    assert.equal(payload.demo.activitySummary.rejectedSells, 0);
    assert.equal(payload.demo.activitySummary.timedOutSells, 0);
    assert.equal(payload.demo.activitySummary.awaitingReconciliation, 0);
    assert.equal(payload.demo.activitySummary.closedContracts, 1);
    assert.equal(payload.demo.activitySummary.realisedPnl, 3);
    const trade = payload.demo.recentTrades.find((t) => t.contractId === 'C-OK');
    assert.equal(trade?.sellTransactionId, 'SELL-1');
    assert.equal(trade?.lifecycleState, 'CLOSED');
    assert.equal(trade?.settlementSource, 'confirmed_sell');
    assert.equal(orchestrator.getSlotStore('demo').getPendingSell(), null);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: rejected sale clears pendingSells, increments rejectedSells, and keeps contract monitored', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    sellErrorCode: 'InvalidSellContractProposal',
    sellErrorMessage: 'Resale temporarily unavailable',
    pocProfitOverride: 0.1,
    pocBidPriceOverride: 20.1,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-rej-'));
  mock.activeContracts.set('C-REJ', { symbol: 'R_100', buy_price: 20, spot: 1000.2, high: 1002.5, low: 997.5 });
  const orchestrator = await createStartedOrchestrator(mock, tmpDir, (store) => {
    store.setOpenContract(makeOpenContract('C-REJ'));
    store.upsertTrade(makeOpenTrade('C-REJ', 20));
  });

  try {
    const res = await orchestrator.triggerManualSell('demo');
    assert.equal(res.ok, false);
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
    assert.equal(payload.demo.activitySummary.confirmedSales, 0);
    assert.equal(payload.demo.activitySummary.rejectedSells, 1);
    assert.equal(payload.demo.activitySummary.closedContracts, 0);
    assert.equal(payload.demo.activitySummary.activeContracts, 1);
    assert.equal(payload.demo.openContract?.contractId, 'C-REJ');
    assert.equal(payload.demo.openContract?.emergencyMonitoring, true);
    assert.equal(orchestrator.getSlotStore('demo').getPendingSell(), null);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: ContractNotFound reconciles via statement instead of assuming sale or full loss', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    sellErrorCode: 'ContractNotFound',
    sellErrorMessage: 'This contract was not found among your open positions.',
    failPocErrorCode: 'InvalidContractID',
    statementTransactions: [
      {
        contract_id: 'C-CNF',
        transaction_id: 'TXN-STMT-1',
        action_type: 'sell',
        amount: 21.2,
        balance_after: 10001.2,
      },
    ],
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-cnf-'));
  const orchestrator = await createStartedOrchestrator(mock, tmpDir);

  try {
    // Seed active contract after startup so startup reconcile sees it via statement only during sell
    const store = orchestrator.getSlotStore('demo');
    const c = makeOpenContract('C-CNF', { buyPrice: 20 });
    store.setOpenContract(c);
    store.upsertTrade(makeOpenTrade('C-CNF', 20));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (orchestrator as any).slots.demo.openContract = c;

    const res = await orchestrator.triggerManualSell('demo');
    assert.equal(res.ok, false);
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.activitySummary.rejectedSells, 1);
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
    assert.equal(payload.demo.activitySummary.awaitingReconciliation, 0);
    assert.equal(payload.demo.activitySummary.closedContracts, 1);
    // Real statement payout was 21.20 - 20.00 = +1.20 (NOT fabricated -20.00 loss!)
    assert.equal(payload.demo.activitySummary.realisedPnl, 1.2);
    const trade = payload.demo.recentTrades.find((t) => t.contractId === 'C-CNF');
    assert.equal(trade?.settlementSource, 'statement_reconciled');
    assert.equal(trade?.sellTransactionId, 'TXN-STMT-1');
    assert.equal(payload.demo.openContract, null);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: unresolved ContractNotFound stays awaitingReconciliation and NEVER fabricates loss', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    sellErrorCode: 'ContractNotFound',
    sellErrorMessage: 'This contract was not found among your open positions.',
    failPocErrorCode: 'InvalidContractID',
    statementTransactions: [],
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-cnf-unres-'));
  const orchestrator = await createStartedOrchestrator(mock, tmpDir);

  try {
    const store = orchestrator.getSlotStore('demo');
    const c = makeOpenContract('C-UNRES', { buyPrice: 20 });
    store.setOpenContract(c);
    store.upsertTrade(makeOpenTrade('C-UNRES', 20));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (orchestrator as any).slots.demo.openContract = c;

    const res = await orchestrator.triggerManualSell('demo');
    assert.equal(res.ok, false);
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.activitySummary.closedContracts, 0);
    assert.equal(payload.demo.activitySummary.realisedPnl, 0);
    assert.equal(payload.demo.activitySummary.awaitingReconciliation, 1);
    assert.equal(orchestrator.getSlotRiskEngine('demo').getSnapshot().executionUncertain, true);
    assert.equal(payload.demo.openContract?.awaitingReconciliation, true);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: network timeout marks SELL_TIMED_OUT and reconciles before retrying', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    dropSellResponse: true,
    failPocErrorCode: 'Timeout',
    statementTransactions: [],
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-to-'));
  const orchestrator = await createStartedOrchestrator(mock, tmpDir);

  try {
    // Force short request timeout on the authClient for fast deterministic testing
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const slot = (orchestrator as any).slots.demo;
    slot.authClient.requestTimeoutMs = 150;
    const c = makeOpenContract('C-TO', { buyPrice: 20 });
    slot.store.setOpenContract(c);
    slot.store.upsertTrade(makeOpenTrade('C-TO', 20));
    slot.openContract = c;

    const first = await orchestrator.triggerManualSell('demo');
    assert.equal(first.ok, false);
    assert.equal(mock.sellCount, 1);

    // Retry while awaiting reconciliation must NOT submit a second blind sell request
    const second = await orchestrator.triggerManualSell('demo');
    assert.equal(second.ok, false);
    assert.equal(mock.sellCount, 1, 'Must NOT blindly retry sell after timeout before reconciliation');

    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.activitySummary.timedOutSells, 1);
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
    assert.equal(payload.demo.activitySummary.awaitingReconciliation, 1);
    assert.equal(payload.demo.activitySummary.closedContracts, 0);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: duplicate concurrent sell requests are blocked by per-contract in-flight lock', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    sellDelayMs: 250,
    pocProfitOverride: 0.1,
    pocBidPriceOverride: 20.1,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-dup-'));
  mock.activeContracts.set('C-DUP', { symbol: 'R_100', buy_price: 20, spot: 1000.2, high: 1002.5, low: 997.5 });
  const orchestrator = await createStartedOrchestrator(mock, tmpDir, (store) => {
    store.setOpenContract(makeOpenContract('C-DUP'));
    store.upsertTrade(makeOpenTrade('C-DUP', 20));
  });

  try {
    const [r1, r2, r3] = await Promise.all([
      orchestrator.triggerManualSell('demo'),
      orchestrator.triggerManualSell('demo'),
      orchestrator.triggerManualSell('demo'),
    ]);
    assert.equal(mock.sellCount, 1, 'Exactly one sell request must reach Deriv');
    const successes = [r1, r2, r3].filter((r) => r.ok).length;
    assert.equal(successes, 1);
    assert.ok([r1, r2, r3].some((r) => r.message.includes('already pending')));
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.activitySummary.confirmedSales, 1);
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: contract expiring during sell request settles once and clears pending sell', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10000,
    emitSettledDuringSell: true,
    sellDelayMs: 120,
    sellErrorCode: 'ContractNotFound',
    sellErrorMessage: 'Already settled',
    pocProfitOverride: 0.1,
    pocBidPriceOverride: 20.1,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-exp-'));
  mock.activeContracts.set('C-EXP', { symbol: 'R_100', buy_price: 20, spot: 1000.2, high: 1002.5, low: 997.5 });
  const orchestrator = await createStartedOrchestrator(mock, tmpDir, (store) => {
    store.setOpenContract(makeOpenContract('C-EXP'));
    store.upsertTrade(makeOpenTrade('C-EXP', 20));
  });

  try {
    await orchestrator.triggerManualSell('demo');
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.openContract, null);
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
    assert.equal(payload.demo.activitySummary.settledContracts, 1);
    assert.equal(payload.demo.activitySummary.closedContracts, 1);
    assert.equal(payload.demo.activitySummary.realisedPnl, -20);
    assert.equal(orchestrator.getSlotStore('demo').getPendingSell(), null);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: restart while a sell is pending reconciles authoritatively from statement', async () => {
  const mock = new MockDerivServer({
    isVirtual: 1,
    balance: 10002,
    failPocErrorCode: 'InvalidContractID',
    statementTransactions: [
      {
        contract_id: 'C-RST',
        transaction_id: 'TXN-RST-1',
        action_type: 'sell',
        amount: 22,
        balance_after: 10002,
      },
    ],
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-rst-'));
  const orchestrator = await createStartedOrchestrator(mock, tmpDir, (store) => {
    store.setOpenContract(
      makeOpenContract('C-RST', { lifecycleState: 'SELL_PENDING', sellRequestId: 'req-rst-1' })
    );
    store.upsertTrade(makeOpenTrade('C-RST', 20));
    store.setPendingSell({
      contractId: 'C-RST',
      sellRequestId: 'req-rst-1',
      action: 'SELL_FOR_PROFIT',
      reasons: ['Interrupted by restart'],
      requestedAt: Date.now() - 5000,
      status: 'SELL_PENDING',
      lastError: null,
      lastErrorCode: null,
    });
  });

  try {
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.openContract, null);
    assert.equal(payload.demo.activitySummary.confirmedSales, 1);
    assert.equal(payload.demo.activitySummary.pendingSells, 0);
    assert.equal(payload.demo.activitySummary.awaitingReconciliation, 0);
    assert.equal(payload.demo.activitySummary.closedContracts, 1);
    assert.equal(payload.demo.activitySummary.realisedPnl, 2);
    assert.equal(orchestrator.getSlotStore('demo').getPendingSell(), null);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: duplicate confirmation events & repeated signals count each contract once', async () => {
  const mock = new MockDerivServer({ isVirtual: 1, balance: 10000 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-dupconf-'));
  const orchestrator = await createStartedOrchestrator(mock, tmpDir);

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orch = orchestrator as any;
    const slot = orch.slots.demo;
    slot.openContract = makeOpenContract('C-CONF');
    slot.store.setOpenContract(slot.openContract);
    slot.store.upsertTrade(makeOpenTrade('C-CONF', 20));

    // Emit 3 repeated early_sale_signal events for the same contract
    for (let i = 0; i < 3; i++) {
      orch.recordActivity(slot, {
        status: 'early_sale_signal',
        symbol: 'R_100',
        contractId: 'C-CONF',
        proposalId: 'prop-C-CONF',
        clientOrderId: 'ord-C-CONF',
        growthRate: 0.01,
        stake: 20,
        entryPrice: 20,
        sellPrice: 21,
        unrealisedPnl: 1,
        realisedPnl: null,
        currency: 'USD',
        durationSec: 2 + i,
        barrierDistancePct: 0.02,
        momentumRatio: 0.2,
        reason: 'repeated signal',
        source: 'engine',
      });
    }

    // Fire duplicate settlement/confirmation updates
    const soldPoc = {
      contract_id: 'C-CONF',
      underlying_symbol: 'R_100',
      buy_price: 20,
      sell_price: 21.5,
      profit: 1.5,
      is_sold: 1,
      is_valid_to_sell: 0,
      status: 'sold' as const,
      tick_passed: 4,
      tick_count: 4,
      currency: 'USD',
      growth_rate: 0.01,
    };
    orch.handleOpenContractUpdate(slot, soldPoc);
    orch.handleOpenContractUpdate(slot, soldPoc);
    orch.handleOpenContractUpdate(slot, soldPoc);

    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.activitySummary.earlySaleSignals, 1);
    assert.equal(payload.demo.activitySummary.closedContracts, 1);
    assert.equal(payload.demo.activitySummary.settledContracts, 1);
    assert.equal(payload.demo.activitySummary.realisedPnl, 1.5);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: late confirmation reconciles cleanly without wiping a newer active contract', async () => {
  const mock = new MockDerivServer({ isVirtual: 1, balance: 10000 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-late-'));
  const orchestrator = await createStartedOrchestrator(mock, tmpDir);

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orch = orchestrator as any;
    const slot = orch.slots.demo;

    // Seed old contract closed and newer contract C-NEW currently active
    slot.store.upsertTrade(makeOpenTrade('C-OLD', 20));
    slot.openContract = makeOpenContract('C-NEW');
    slot.store.setOpenContract(slot.openContract);
    slot.store.upsertTrade(makeOpenTrade('C-NEW', 20));

    // Late confirmation for C-OLD arrives
    orch.finalizeContractClosed(slot, {
      contractId: 'C-OLD',
      symbol: 'R_100',
      proposalId: 'prop-C-OLD',
      clientOrderId: 'ord-C-OLD',
      growthRate: 0.01,
      currency: 'USD',
      buyPrice: 20,
      soldFor: 21,
      profit: 1,
      exitSpot: 1000.2,
      ticksPassed: 3,
      entryTime: Date.now() - 5000,
      statusLabel: 'sold',
      exitAction: 'SELL_FOR_PROFIT',
      reasons: ['Late Deriv confirmation'],
      settledBy: 'confirmed_sell',
      settlementSource: 'confirmed_sell',
      transactionId: 'TXN-LATE-1',
    });

    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.openContract?.contractId, 'C-NEW', 'Must NOT wipe newer active contract');
    assert.equal(payload.demo.activitySummary.activeContracts, 1);
    assert.equal(payload.demo.activitySummary.confirmedSales, 1);
    assert.equal(payload.demo.activitySummary.realisedPnl, 1);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sellLifecycle: reconciliation clears stale already-settled local contract via POC', async () => {
  const mock = new MockDerivServer({ isVirtual: 1, balance: 10000 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sl-stale-'));
  mock.settledContracts.set('C-STALE', {
    symbol: 'R_100',
    buy_price: 20,
    spot: 1000.1,
    high: 1002.5,
    low: 997.5,
    status: 'won',
    profit: 2.5,
    sell_price: 22.5,
  });
  const orchestrator = await createStartedOrchestrator(mock, tmpDir, (store) => {
    store.setOpenContract(makeOpenContract('C-STALE'));
    store.upsertTrade(makeOpenTrade('C-STALE', 20));
  });

  try {
    const payload = orchestrator.getActivityPayload();
    assert.equal(payload.demo.openContract, null);
    assert.equal(payload.demo.activitySummary.activeContracts, 0);
    assert.equal(payload.demo.activitySummary.settledContracts, 1);
    assert.equal(payload.demo.activitySummary.closedContracts, 1);
    assert.equal(payload.demo.activitySummary.realisedPnl, 2.5);
  } finally {
    orchestrator.stop();
    await mock.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
