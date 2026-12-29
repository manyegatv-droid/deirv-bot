import crypto from 'node:crypto';
import type {
  AccumulatorEvaluation,
  AccumulatorQuote,
  EnsembleDecision,
  GrowthRate,
  OpenContractState,
  TradeRecord,
} from '../shared/types';
import { ALLOWED_GROWTH_RATES } from './config';
import { evaluateAccumulatorQuotes, parseAndValidateQuote } from './accumulator';
import type { DerivWsClient } from './derivClient';
import type { EnsembleEngine } from './ensemble';
import type { EngineLogger } from './logger';
import type { MarketDataEngine } from './marketData';
import type { RiskEngine } from './riskEngine';
import type { EngineStore } from './store';
import { classifyMarketRegime, runAllStrategies } from './strategies';

export interface EntryExecutionResult {
  entered: boolean;
  reason: string;
  ensemble: EnsembleDecision | null;
  accumulator: AccumulatorEvaluation | null;
  openContract: OpenContractState | null;
  trade: TradeRecord | null;
}

/**
 * Automated 12-step entry pipeline with strict idempotency protection
 * to prevent duplicate purchases on retries or network hiccups.
 */
export class EntryEngine {
  private readonly marketData: MarketDataEngine;
  private readonly ensembleEngine: EnsembleEngine;
  private readonly riskEngine: RiskEngine;
  private readonly store: EngineStore;
  private readonly logger: EngineLogger;
  private inFlight = false;

  constructor(deps: {
    marketData: MarketDataEngine;
    ensembleEngine: EnsembleEngine;
    riskEngine: RiskEngine;
    store: EngineStore;
    logger: EngineLogger;
  }) {
    this.marketData = deps.marketData;
    this.ensembleEngine = deps.ensembleEngine;
    this.riskEngine = deps.riskEngine;
    this.store = deps.store;
    this.logger = deps.logger;
  }

  /**
   * Executes steps 1–12 safely. Caller supplies live Deriv client & account state.
   */
  async attemptEntry(params: {
    client: DerivWsClient;
    symbol: string;
    accountAuthorized: boolean;
    accountIsVirtual: boolean;
    currency: string;
    minSymbolStake: number | null;
    growthRatesToEvaluate?: readonly GrowthRate[];
    clientOrderId?: string;
    dryRun?: boolean;
  }): Promise<EntryExecutionResult> {
    if (this.inFlight) {
      return {
        entered: false,
        reason: 'Entry pipeline already in flight (duplicate guard)',
        ensemble: null,
        accumulator: null,
        openContract: null,
        trade: null,
      };
    }

    this.inFlight = true;
    try {
      const {
        client,
        symbol,
        accountAuthorized,
        accountIsVirtual,
        currency,
        minSymbolStake,
        growthRatesToEvaluate = ALLOWED_GROWTH_RATES,
        dryRun = false,
      } = params;

      // 1. Retrieve market data & verify health
      const dataQuality = this.marketData.assessQuality(symbol);
      const ticks = this.marketData.getTicks(symbol);
      const prices = ticks.map((t) => t.quote);

      // 2. Identify market regime
      const regime = classifyMarketRegime(prices);

      // 3. Run all 12 independent strategy modules
      const strategies = runAllStrategies({
        symbol,
        ticks,
        prices,
        candles10s: this.marketData.getCandles(symbol, 10),
        candles30s: this.marketData.getCandles(symbol, 30),
        candles60s: this.marketData.getCandles(symbol, 60),
        regime,
      });

      // Pre-risk check before spamming proposal quotes
      const preRisk = this.riskEngine.checkCanOpenTrade({
        dataQuality,
        minSymbolStake,
        accountAuthorized,
        accountIsVirtual,
      });

      const preliminaryEnsemble = this.ensembleEngine.evaluate({
        symbol,
        regime,
        strategies,
      });

      if (!dataQuality.isHealthy) {
        return {
          entered: false,
          reason: `Data unhealthy: ${dataQuality.reasons.join('; ')}`,
          ensemble: preliminaryEnsemble,
          accumulator: null,
          openContract: null,
          trade: null,
        };
      }

      if (!preRisk.allowed) {
        return {
          entered: false,
          reason: `Risk check blocked entry: ${preRisk.reasons.join('; ')}`,
          ensemble: preliminaryEnsemble,
          accumulator: null,
          openContract: null,
          trade: null,
        };
      }

      // 4–6. Evaluate quotes across growth rates (conservative comparison)
      const stake = preRisk.plannedStake;
      const takeProfit = Number((stake * this.riskEngine.getConfig().takeProfitPct).toFixed(2));
      const rawQuotes: AccumulatorQuote[] = [];

      for (const gr of growthRatesToEvaluate) {
        try {
          const proposal = await client.requestAccumulatorProposal({
            symbol,
            amount: stake,
            currency,
            growthRate: gr,
            takeProfit: takeProfit > 0 ? takeProfit : undefined,
          });
          rawQuotes.push(parseAndValidateQuote(proposal, symbol, gr, stake, currency, minSymbolStake));
        } catch (err) {
          this.logger.warn('api', `ACCU proposal failed for ${symbol} gr=${gr}: ${(err as Error).message}`);
        }
      }

      const accumulator = evaluateAccumulatorQuotes({
        symbol,
        ticks,
        quotes: rawQuotes,
        minBarrierSafetyScore: this.riskEngine.getConfig().minBarrierSafetyScore,
        targetTakeProfitPct: this.riskEngine.getConfig().takeProfitPct,
      });

      // 7. Calculate final ensemble agreement score WITH actual barrier safety score
      const bestCandidate = accumulator.selectedQuote
        ? accumulator.candidates.find((c) => c.quote.proposalId === accumulator.selectedQuote!.proposalId)
        : accumulator.candidates[0];

      const ensemble = this.ensembleEngine.evaluate({
        symbol,
        regime,
        strategies,
        externalBarrierSafetyScore: bestCandidate?.barrierSafetyScore ?? 0,
      });

      if (!accumulator.eligible || !accumulator.selectedQuote) {
        return {
          entered: false,
          reason: accumulator.rejectionReason || 'No eligible ACCU growth-rate quote',
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      if (!ensemble.eligible) {
        return {
          entered: false,
          reason: `Ensemble blocked entry: ${ensemble.blockedBy.join('; ')}`,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      // 8. Re-run hard risk checks
      const finalRisk = this.riskEngine.checkCanOpenTrade({
        dataQuality: this.marketData.assessQuality(symbol),
        minSymbolStake,
        accountAuthorized,
        accountIsVirtual,
      });
      if (!finalRisk.allowed) {
        return {
          entered: false,
          reason: `Final risk gate blocked entry: ${finalRisk.reasons.join('; ')}`,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      if (dryRun) {
        return {
          entered: false,
          reason: 'Dry-run mode — all entry checks passed without buying',
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      // 9. Request fresh contract proposal right before buy
      const chosenGr = accumulator.selectedQuote.growthRate;
      const freshProposal = await client.requestAccumulatorProposal({
        symbol,
        amount: finalRisk.plannedStake,
        currency,
        growthRate: chosenGr,
        takeProfit: takeProfit > 0 ? takeProfit : undefined,
      });

      // 10. Revalidate the fresh proposal
      const freshQuote = parseAndValidateQuote(
        freshProposal,
        symbol,
        chosenGr,
        finalRisk.plannedStake,
        currency,
        minSymbolStake
      );
      if (!freshQuote.rawValid) {
        return {
          entered: false,
          reason: `Fresh proposal failed validation: ${freshQuote.validationErrors.join('; ')}`,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      // Idempotency key guard — NEVER duplicate an order
      const clientOrderId =
        params.clientOrderId ||
        `apex-${symbol}-${chosenGr}-${Math.floor(Date.now() / 2000)}-${crypto.randomBytes(4).toString('hex')}`;
      if (!this.store.reserveClientOrderId(clientOrderId)) {
        this.logger.warn('risk', `Duplicate order prevented for clientOrderId=${clientOrderId}`);
        return {
          entered: false,
          reason: `Duplicate order prevented (${clientOrderId})`,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      // 11. Execute purchase
      this.logger.info('trade', `Submitting ACCU buy for ${symbol} gr=${chosenGr} stake=${finalRisk.plannedStake} ${currency}`, {
        clientOrderId,
        proposalId: freshQuote.proposalId,
        score: ensemble.score,
      });
      const buyRes = await client.buyContract(freshQuote.proposalId, freshQuote.askPrice);
      const contractId = String(buyRes.contract_id);
      const now = Date.now();

      const openContract: OpenContractState = {
        contractId,
        proposalId: freshQuote.proposalId,
        clientOrderId,
        symbol,
        growthRate: chosenGr,
        currency,
        buyPrice: buyRes.buy_price,
        currentSpot: freshQuote.spot,
        highBarrier: freshQuote.highBarrier,
        lowBarrier: freshQuote.lowBarrier,
        bidPrice: buyRes.buy_price,
        profit: 0,
        profitPct: 0,
        tickCount: 0,
        tickPassed: 0,
        isValidToSell: false,
        isSold: false,
        status: 'open',
        entryTime: now,
        lastUpdateTime: now,
        sellUnavailableSince: null,
        emergencyMonitoring: false,
        entryEnsembleScore: ensemble.score,
        entryRegime: regime,
      };

      // 12. Record trade & complete decision evidence
      const trade: TradeRecord = {
        id: crypto.randomUUID(),
        contractId,
        proposalId: freshQuote.proposalId,
        clientOrderId,
        mode: accountIsVirtual ? 'demo' : 'live',
        symbol,
        growthRate: chosenGr,
        stake: buyRes.buy_price,
        currency,
        entryTime: now,
        exitTime: null,
        entrySpot: freshQuote.spot,
        exitSpot: null,
        entryHighBarrier: freshQuote.highBarrier,
        entryLowBarrier: freshQuote.lowBarrier,
        profit: null,
        profitPct: null,
        outcome: 'open',
        exitAction: null,
        ticksPassed: 0,
        entryEnsemble: {
          score: ensemble.score,
          regime,
          agreeingStrategies: ensemble.agreeingStrategies,
          avoidingStrategies: ensemble.avoidingStrategies,
          componentScores: ensemble.componentScores,
        },
        accumulatorSnapshot: {
          barrierDistancePct: freshQuote.barrierDistancePct,
          barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? 0,
          survivalEstimate: bestCandidate?.survivalEstimate ?? 0,
          approachSpeed: accumulator.barrierApproachSpeed,
        },
        exitReasons: [],
        notes: [
          `Purchased via proposal ${freshQuote.proposalId}`,
          `Balance after buy: ${buyRes.balance_after} ${currency}`,
        ],
      };

      this.store.setOpenContract(openContract);
      this.store.upsertTrade(trade);
      this.riskEngine.setOpenContractsCount(1);

      return {
        entered: true,
        reason: `Opened ACCU contract #${contractId}`,
        ensemble,
        accumulator,
        openContract,
        trade,
      };
    } finally {
      this.inFlight = false;
    }
  }
}
