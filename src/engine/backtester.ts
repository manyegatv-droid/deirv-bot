import type {
  BacktestSummary,
  GrowthRate,
  OpenContractState,
  RiskConfig,
  Tick,
} from '../shared/types';
import { DEFAULT_ENSEMBLE_WEIGHTS, DEFAULT_RISK_CONFIG } from './config';
import { evaluateAccumulatorQuotes } from './accumulator';
import { evaluateEarlySale } from './earlySale';
import { EnsembleEngine } from './ensemble';
import { MarketDataEngine } from './marketData';
import { classifyMarketRegime, runAllStrategies } from './strategies';

/**
 * Deterministic historical tick-replay backtester.
 * Simulates dynamic symmetric ACCU barriers anchored to each tick,
 * barrier breach losses (-100% stake), and conservative early-sale exits.
 * NOTE: Simulated barrier width approximates Deriv behavior for testing only —
 * never claim simulated results guarantee live trading performance.
 */
export function runBacktest(params: {
  symbol: string;
  ticks: Tick[];
  growthRate?: GrowthRate;
  startingBalance?: number;
  barrierHalfWidthPct?: number; // e.g. 0.08 means ±0.08% per tick
  riskConfig?: RiskConfig;
}): BacktestSummary {
  const {
    symbol,
    ticks,
    growthRate = 0.01,
    startingBalance = 1000,
    barrierHalfWidthPct,
    riskConfig = DEFAULT_RISK_CONFIG,
  } = params;

  const defaultBarrierByGr: Record<GrowthRate, number> = {
    0.01: 0.085,
    0.02: 0.068,
    0.03: 0.056,
    0.04: 0.046,
    0.05: 0.038,
  };
  const halfPct = barrierHalfWidthPct ?? defaultBarrierByGr[growthRate];

  const market = new MarketDataEngine(600, 10000);
  market.setConnected(true);
  const ensembleEngine = new EnsembleEngine(DEFAULT_ENSEMBLE_WEIGHTS, riskConfig.minEnsembleScore);

  let balance = startingBalance;
  let peakBalance = startingBalance;
  let maxDrawdownPct = 0;
  let consecutiveLosses = 0;
  let evaluationsRun = 0;
  let wins = 0;
  let losses = 0;
  let barrierBreaches = 0;
  let earlySells = 0;
  let totalTicksHeld = 0;
  let totalEntryScore = 0;

  let active: {
    entryIndex: number;
    state: OpenContractState;
  } | null = null;

  const trades: BacktestSummary['trades'] = [];

  for (let i = 0; i < ticks.length; i++) {
    const tick = ticks[i];
    market.ingestTick({ ...tick, receivedAt: tick.epoch * 1000 });

    if (i < 45) continue;

    const quality = market.assessQuality(symbol, tick.epoch * 1000);
    const windowTicks = market.getTicks(symbol);
    const prices = windowTicks.map((t) => t.quote);
    const regime = classifyMarketRegime(prices);

    if (active) {
      const c = active.state;
      const breached =
        (c.highBarrier !== null && tick.quote > c.highBarrier) ||
        (c.lowBarrier !== null && tick.quote < c.lowBarrier);

      c.tickCount += 1;
      c.currentSpot = tick.quote;
      c.lastUpdateTime = tick.epoch * 1000;

      if (breached) {
        const profit = -c.buyPrice;
        balance = Math.round((balance + profit) * 100) / 100;
        losses += 1;
        barrierBreaches += 1;
        consecutiveLosses += 1;
        totalTicksHeld += c.tickCount;
        trades.push({
          entryIndex: active.entryIndex,
          exitIndex: i,
          stake: c.buyPrice,
          profit,
          ticksHeld: c.tickCount,
          exitReason: 'BARRIER_BREACH',
          entryScore: c.entryEnsembleScore,
          regime: c.entryRegime,
        });
        active = null;
      } else {
        c.tickPassed += 1;
        const payout = c.buyPrice * Math.pow(1 + growthRate, c.tickPassed);
        c.bidPrice = Math.round(payout * 100) / 100;
        c.profit = Math.round((payout - c.buyPrice) * 100) / 100;
        c.profitPct = c.buyPrice > 0 ? (c.profit / c.buyPrice) * 100 : 0;
        c.isValidToSell = true;

        // Re-anchor symmetric barriers around current spot for next tick
        c.highBarrier = tick.quote * (1 + halfPct / 100);
        c.lowBarrier = tick.quote * (1 - halfPct / 100);

        const strategies = runAllStrategies({
          symbol,
          ticks: windowTicks,
          prices,
          candles10s: market.getCandles(symbol, 10),
          candles30s: market.getCandles(symbol, 30),
          candles60s: market.getCandles(symbol, 60),
          regime,
        });
        const ensemble = ensembleEngine.evaluate({
          symbol,
          regime,
          strategies,
          timestamp: tick.epoch * 1000,
        });

        const sale = evaluateEarlySale({
          contract: c,
          ensemble,
          dataQuality: quality,
          barrierApproachSpeed: Math.abs(tick.quote - (ticks[i - 1]?.quote ?? tick.quote)),
          riskConfig,
          nowMs: tick.epoch * 1000,
        });

        if (sale.shouldSell && sale.canSellNow) {
          balance = Math.round((balance + c.profit) * 100) / 100;
          if (c.profit >= 0) {
            wins += 1;
            consecutiveLosses = 0;
          } else {
            losses += 1;
            consecutiveLosses += 1;
          }
          earlySells += 1;
          totalTicksHeld += c.tickCount;
          trades.push({
            entryIndex: active.entryIndex,
            exitIndex: i,
            stake: c.buyPrice,
            profit: c.profit,
            ticksHeld: c.tickCount,
            exitReason: sale.action,
            entryScore: c.entryEnsembleScore,
            regime: c.entryRegime,
          });
          active = null;
        }
      }

      peakBalance = Math.max(peakBalance, balance);
      const ddPct = peakBalance > 0 ? ((peakBalance - balance) / peakBalance) * 100 : 0;
      maxDrawdownPct = Math.max(maxDrawdownPct, ddPct);
      continue;
    }

    // Hard stop simulation if risk limits breached
    if (
      consecutiveLosses >= riskConfig.maxConsecutiveLosses ||
      balance <= startingBalance * (1 - riskConfig.dailyLossLimitPct)
    ) {
      break;
    }

    // Evaluate entry every 3 ticks to avoid over-sampling
    if (i % 3 !== 0) continue;
    evaluationsRun += 1;

    const stake = Math.floor(balance * riskConfig.stakeTargetPct * 100) / 100;
    if (stake <= 0) break;

    const simQuote = {
      proposalId: `sim-${i}`,
      symbol,
      growthRate,
      stake,
      askPrice: stake,
      payout: null,
      currency: 'USD',
      spot: tick.quote,
      highBarrier: tick.quote * (1 + halfPct / 100),
      lowBarrier: tick.quote * (1 - halfPct / 100),
      barrierWidth: tick.quote * ((halfPct * 2) / 100),
      barrierDistancePct: halfPct,
      tickSizeBarrierPct: halfPct * 2,
      ticksStayedIn: null,
      maximumStake: 1000,
      maximumTicks: 100,
      minStake: 1,
      lastTickEpoch: tick.epoch,
      receivedAt: tick.epoch * 1000,
      rawValid: true,
      validationErrors: [],
    };

    const acc = evaluateAccumulatorQuotes({
      symbol,
      ticks: windowTicks,
      quotes: [simQuote],
      minBarrierSafetyScore: riskConfig.minBarrierSafetyScore,
      targetTakeProfitPct: riskConfig.takeProfitPct,
    });

    const strategies = runAllStrategies({
      symbol,
      ticks: windowTicks,
      prices,
      candles10s: market.getCandles(symbol, 10),
      candles30s: market.getCandles(symbol, 30),
      candles60s: market.getCandles(symbol, 60),
      regime,
      expectedBarrierPct: halfPct,
    });

    const ensemble = ensembleEngine.evaluate({
      symbol,
      regime,
      strategies,
      externalBarrierSafetyScore: acc.candidates[0]?.barrierSafetyScore ?? 0,
      timestamp: tick.epoch * 1000,
    });

    if (quality.isHealthy && acc.eligible && ensemble.eligible) {
      totalEntryScore += ensemble.score;
      active = {
        entryIndex: i,
        state: {
          contractId: `sim-c-${i}`,
          proposalId: simQuote.proposalId,
          clientOrderId: `sim-ord-${i}`,
          symbol,
          growthRate,
          currency: 'USD',
          buyPrice: stake,
          currentSpot: tick.quote,
          highBarrier: simQuote.highBarrier,
          lowBarrier: simQuote.lowBarrier,
          bidPrice: stake,
          profit: 0,
          profitPct: 0,
          tickCount: 0,
          tickPassed: 0,
          maximumTicks: 100,
          isValidToSell: false,
          isSold: false,
          status: 'open',
          entryTime: tick.epoch * 1000,
          lastUpdateTime: tick.epoch * 1000,
          sellUnavailableSince: null,
          sellAttemptCount: 0,
          lastSellError: null,
          emergencyMonitoring: false,
          entryEnsembleScore: ensemble.score,
          entryRegime: regime,
          entryVolatility: acc.shortTermVolatility,
        },
      };
    }
  }

  const totalTrades = trades.length;
  const netPnl = Math.round((balance - startingBalance) * 100) / 100;

  return {
    symbol,
    growthRate,
    ticksProcessed: ticks.length,
    evaluationsRun,
    tradesSimulated: totalTrades,
    wins,
    losses,
    barrierBreaches,
    earlySells,
    winRatePct: totalTrades > 0 ? Math.round((wins / totalTrades) * 1000) / 10 : 0,
    startingBalance,
    endingBalance: balance,
    netPnl,
    netPnlPct: startingBalance > 0 ? Math.round((netPnl / startingBalance) * 10000) / 100 : 0,
    maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
    avgTicksHeld: totalTrades > 0 ? Math.round((totalTicksHeld / totalTrades) * 10) / 10 : 0,
    avgEntryScore: totalTrades > 0 ? Math.round((totalEntryScore / totalTrades) * 10) / 10 : 0,
    disclaimer:
      'Backtest uses approximated symmetric barriers for strategy and risk validation only. Historical replay does NOT guarantee future or live trading performance.',
    trades,
  };
}
