import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AccumulatorQuote,
  BarrierReference,
  DataQualityReport,
  OpenContractState,
  RiskSnapshot,
  Tick,
  TradeRecord,
} from '../src/shared/types';
import { DEFAULT_BARRIER_SCALPER_CONFIG, DEFAULT_RISK_CONFIG } from '../src/engine/config';
import {
  classifyAdaptiveRegime,
  DEFAULT_STRATEGY_WEIGHTS,
  evaluateAdaptiveEntry,
  evaluateAdaptiveExit,
  STRATEGY_VERSION,
} from '../src/engine/strategyIntelligence';
import {
  computeAnalyticsBundle,
  computeWalkForwardValidation,
} from '../src/engine/analytics';
import { lifecycleLabel, saleProceeds } from '../src/client/components/workstation/format';

function makeTicks(prices: number[], startEpoch = 1700000000): Tick[] {
  return prices.map((quote, i) => ({
    symbol: 'R_100',
    epoch: startEpoch + i,
    quote,
    receivedAt: (startEpoch + i) * 1000,
  }));
}

function makeHealthyDQ(tickCount = 40): DataQualityReport {
  return {
    isHealthy: true,
    isConnected: true,
    isStale: false,
    isDelayed: false,
    isAbnormal: false,
    tickCount,
    tickRatePerMin: 30,
    lastTickAgeMs: 400,
    avgIntervalMs: 2000,
    maxGapMs: 2500,
    abnormalJumpCount: 0,
    reasons: [],
  };
}

function makeRisk(overrides: Partial<RiskSnapshot> = {}): RiskSnapshot {
  return {
    tradingAllowed: true,
    emergencyShutdown: false,
    shutdownReason: null,
    executionUncertain: false,
    uncertaintyReason: null,
    demoVerified: true,
    tradingMode: 'demo',
    liveAuthorized: false,
    openContractsCount: 0,
    accountBalance: 10000,
    currency: 'USD',
    dailyStartingBalance: 10000,
    weeklyStartingBalance: 10000,
    dailyPnl: 0,
    dailyPnlPct: 0,
    weeklyPnl: 0,
    weeklyPnlPct: 0,
    consecutiveLosses: 0,
    plannedStake: 25,
    minSymbolStake: 1,
    maxStakeBudgetRiskNote: 'ok',
    activeBlocks: [],
    lastUpdated: Date.now(),
    ...overrides,
  };
}

function makeRef(spot = 100, half = 1.0): BarrierReference {
  return {
    symbol: 'R_100',
    growthRate: 0.01,
    proposalId: 'prop-ref-1',
    referenceSpot: spot,
    highBarrier: spot + half,
    lowBarrier: spot - half,
    halfCorridorAbs: half,
    barrierDistancePct: (half / spot) * 100,
    maximumTicks: 40,
    fetchedAt: Date.now(),
    source: 'deriv_public',
  };
}

function makeQuote(overrides: Partial<AccumulatorQuote> = {}): AccumulatorQuote {
  return {
    proposalId: 'prop-live-1',
    symbol: 'R_100',
    growthRate: 0.01,
    stake: 25,
    askPrice: 25,
    payout: 0,
    maximumPayout: 500,
    currency: 'USD',
    spot: 100,
    highBarrier: 101,
    lowBarrier: 99,
    barrierWidth: 2,
    barrierDistancePct: 1,
    tickSizeBarrierPct: 0.01,
    ticksStayedIn: [],
    maximumStake: 1000,
    maximumTicks: 40,
    minStake: 1,
    lastTickEpoch: 1700000040,
    receivedAt: Date.now(),
    rawValid: true,
    errorKind: 'none',
    validationErrors: [],
    ...overrides,
  };
}

function makeOpenContract(overrides: Partial<OpenContractState> = {}): OpenContractState {
  return {
    contractId: '9001',
    proposalId: 'prop-live-1',
    clientOrderId: 'ord-1',
    symbol: 'R_100',
    growthRate: 0.01,
    currency: 'USD',
    buyPrice: 20,
    currentSpot: 100.7,
    highBarrier: 101,
    lowBarrier: 99,
    bidPrice: 20.5,
    profit: 0.5,
    profitPct: 2.5,
    tickCount: 3,
    tickPassed: 3,
    maximumTicks: 40,
    isValidToSell: true,
    isSold: false,
    status: 'open',
    entryTime: Date.now() - 5000,
    lastUpdateTime: Date.now(),
    sellUnavailableSince: null,
    sellAttemptCount: 0,
    lastSellError: null,
    emergencyMonitoring: false,
    entryEnsembleScore: 72,
    entryRegime: 'ranging_calm',
    entryVolatility: 0.0002,
    lifecycleState: 'ACTIVE',
    ...overrides,
  };
}

function makeClosedTrade(idx: number, pnl: number, opts: Partial<TradeRecord> = {}): TradeRecord {
  const baseTs = 1700000000000 + idx * 60000;
  return {
    id: `t-${idx}`,
    contractId: `${1000 + idx}`,
    proposalId: `p-${idx}`,
    clientOrderId: `c-${idx}`,
    mode: 'demo',
    symbol: 'R_100',
    growthRate: 0.01,
    stake: 20,
    currency: 'USD',
    entryTime: baseTs,
    exitTime: baseTs + 10000,
    entrySpot: 100,
    exitSpot: 100.2,
    entryHighBarrier: 101,
    entryLowBarrier: 99,
    profit: pnl,
    profitPct: (pnl / 20) * 100,
    outcome: pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven',
    exitAction: pnl >= 0 ? 'SELL_FOR_PROFIT' : 'BARRIER_BREACH',
    ticksPassed: 5,
    entryEnsemble: {
      score: 70,
      regime: 'ranging_calm',
      agreeingStrategies: ['apex_2_upper'],
      avoidingStrategies: [],
      componentScores: {
        barrier_safety: 70,
        volatility_suitability: 75,
        momentum_tick_pressure: 65,
        mtf_alignment: 70,
        market_structure: 70,
        breakout_pullback: 70,
        reversal_exhaustion: 0,
      },
    },
    accumulatorSnapshot: {
      barrierDistancePct: 0.8,
      barrierSafetyScore: 70,
      survivalEstimate: 0,
      approachSpeed: 0.0002,
    },
    exitReasons: [],
    notes: [],
    strategyVersion: STRATEGY_VERSION,
    entryDirection: idx % 2 === 0 ? 'upper' : 'lower',
    entryAdaptiveRegime: idx % 3 === 0 ? 'trending' : 'ranging',
    ...opts,
  };
}

test('strategyIntelligence: classifies balanced oscillating ticks as ranging', () => {
  const prices = Array.from({ length: 40 }, (_, i) => 100 + Math.sin(i * 0.9) * 0.015);
  const res = classifyAdaptiveRegime(makeTicks(prices));
  assert.equal(res.regime, 'ranging');
  assert.notEqual(res.volatilityState, 'spike');
});

test('strategyIntelligence: classifies steady directional drift as trending', () => {
  const prices = Array.from({ length: 40 }, (_, i) => 100 + i * 0.025);
  const res = classifyAdaptiveRegime(makeTicks(prices));
  assert.equal(res.regime, 'trending');
  assert.ok(res.driftPct > 0);
});

test('strategyIntelligence: classifies abrupt volatility spike as unstable', () => {
  const prices = [
    ...Array.from({ length: 30 }, (_, i) => 100 + (i % 2 === 0 ? 0.005 : -0.005)),
    100.3, 99.6, 100.45, 99.4, 100.5, 99.3, 100.6, 99.2, 100.7, 99.1,
  ];
  const res = classifyAdaptiveRegime(makeTicks(prices));
  assert.equal(res.regime, 'unstable');
  assert.equal(res.volatilityState, 'spike');
});

test('strategyIntelligence: returns 6 bounded components and non-probability disclaimer', () => {
  const prices = Array.from({ length: 35 }, (_, i) => 100 + Math.sin(i * 0.8) * 0.01);
  prices[prices.length - 1] = 100.72;
  const snap = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks(prices),
    dataQuality: makeHealthyDQ(35),
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk(),
    riskConfig: DEFAULT_RISK_CONFIG,
    proposal: makeQuote({ spot: 100.72 }),
  });

  assert.match(snap.scoreDisclaimer, /NOT a win probability/i);
  const weightSum = Object.values(DEFAULT_STRATEGY_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.equal(weightSum, 100);
  for (const val of Object.values(snap.components)) {
    assert.ok(val >= 0 && val <= 100);
  }
  assert.ok(snap.entryScore >= 0 && snap.entryScore <= 100);
  assert.equal(snap.hardFilters.length, 10);
});

test('strategyIntelligence: high score never overrides hard safety filter rejections', () => {
  const calmPrices = Array.from({ length: 35 }, (_, i) => 100 + Math.sin(i * 0.7) * 0.008);

  const stale = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks(calmPrices),
    dataQuality: { ...makeHealthyDQ(35), isStale: true, isHealthy: false },
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk(),
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(stale.decision, 'REJECTED');
  assert.ok(stale.hardRejections.some((r) => r.id === 'feed_health'));

  const openPos = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks(calmPrices),
    dataQuality: makeHealthyDQ(35),
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk({ openContractsCount: 1 }),
    riskConfig: DEFAULT_RISK_CONFIG,
    hasOpenContract: true,
  });
  assert.equal(openPos.decision, 'REJECTED');
  assert.ok(openPos.hardRejections.some((r) => r.id === 'position_limit'));

  const staleProp = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks(calmPrices),
    dataQuality: makeHealthyDQ(35),
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk(),
    riskConfig: DEFAULT_RISK_CONFIG,
    proposal: makeQuote({ receivedAt: Date.now() - 8000 }),
  });
  assert.equal(staleProp.decision, 'REJECTED');
  assert.ok(staleProp.hardRejections.some((r) => r.id === 'proposal_validity'));

  const badEcon = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks(calmPrices),
    dataQuality: makeHealthyDQ(35),
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk(),
    riskConfig: DEFAULT_RISK_CONFIG,
    proposal: makeQuote({ maximumTicks: 3 }),
  });
  assert.equal(badEcon.decision, 'REJECTED');
  assert.ok(badEcon.hardRejections.some((r) => r.id === 'contract_economics'));

  const reconBlock = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks(calmPrices),
    dataQuality: makeHealthyDQ(35),
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk(),
    riskConfig: DEFAULT_RISK_CONFIG,
    hasPendingSellOrReconciliation: true,
  });
  assert.equal(reconBlock.decision, 'REJECTED');
  assert.ok(reconBlock.hardRejections.some((r) => r.id === 'reconciliation_health'));

  const riskBlock = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks(calmPrices),
    dataQuality: makeHealthyDQ(35),
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk({ activeBlocks: ['Daily loss limit reached (-1.05%)'] }),
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(riskBlock.decision, 'REJECTED');
  assert.ok(riskBlock.hardRejections.some((r) => r.id === 'risk_limits'));

  const tightBarrier = evaluateAdaptiveEntry({
    symbol: 'R_100',
    ticks: makeTicks([...calmPrices.slice(0, -1), 100.95]),
    dataQuality: makeHealthyDQ(35),
    reference: makeRef(100, 1),
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    riskSnapshot: makeRisk(),
    riskConfig: DEFAULT_RISK_CONFIG,
  });
  assert.equal(tightBarrier.decision, 'REJECTED');
  assert.ok(tightBarrier.hardRejections.some((r) => r.id === 'barrier_safety'));
});

test('strategyIntelligence: adaptive exit requires isValidToSell and attaches approach metadata', () => {
  const prices = Array.from({ length: 30 }, (_, i) => 100.1 + i * 0.015);
  const locked = evaluateAdaptiveExit({
    contract: makeOpenContract({ isValidToSell: false, bidPrice: 20.5 }),
    dataQuality: makeHealthyDQ(30),
    riskConfig: DEFAULT_RISK_CONFIG,
    scalperConfig: DEFAULT_BARRIER_SCALPER_CONFIG,
    recentTicks: makeTicks(prices),
  });
  assert.equal(locked.canSellNow, false);
  assert.notEqual(locked.metrics.volatilityExpansionRatio, null);
  assert.ok(locked.metrics.approachDirection !== undefined);
});

test('analytics: chronological walk-forward split passes zero-leakage check', () => {
  const trades = Array.from({ length: 20 }, (_, i) =>
    makeClosedTrade(i, i % 4 === 0 ? -5 : 2.5)
  );
  const wf = computeWalkForwardValidation(trades, 0.7, 1000);
  assert.equal(wf.eligible, true);
  assert.equal(wf.leakageCheckPassed, true);
  assert.equal(wf.inSample.trades, 14);
  assert.equal(wf.outOfSample.trades, 6);
});

test('analytics: isolates DEMO and LIVE and computes expectancy, profit factor, and drawdown', () => {
  const trades = [
    makeClosedTrade(0, 2, { mode: 'demo' }),
    makeClosedTrade(1, 4, { mode: 'demo' }),
    makeClosedTrade(2, -3, { mode: 'demo' }),
    makeClosedTrade(3, -1, { mode: 'demo' }),
    makeClosedTrade(4, 100, { mode: 'live' }),
  ];

  const demo = computeAnalyticsBundle({ mode: 'demo', trades, startingBalanceRef: 1000 });
  assert.equal(demo.totalClosedTrades, 4);
  assert.equal(demo.netPnl, 2);
  assert.equal(demo.expectancy, 0.5);
  assert.equal(demo.profitFactor, 1.5);
  assert.equal(demo.maxDrawdown, 4);
  assert.equal(demo.maxConsecutiveLosses, 2);
  assert.equal(demo.byStrategyVersion[0].version, STRATEGY_VERSION);

  const live = computeAnalyticsBundle({ mode: 'live', trades, startingBalanceRef: 1000 });
  assert.equal(live.totalClosedTrades, 1);
  assert.equal(live.netPnl, 100);
});

test('workstation: lifecycleLabel and saleProceeds map display data accurately', () => {
  assert.equal(lifecycleLabel('SELL_PENDING', false), 'SELL PENDING');
  assert.equal(lifecycleLabel('ACTIVE', true), 'AWAITING RECONCILIATION');
  assert.equal(saleProceeds(makeClosedTrade(0, 0.5, { stake: 20 })), 20.5);
  assert.equal(saleProceeds(makeClosedTrade(1, 0, { outcome: 'open', profit: null })), null);
});
