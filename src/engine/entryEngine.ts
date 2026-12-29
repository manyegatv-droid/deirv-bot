import crypto from 'node:crypto';
import type {
  AccumulatorEvaluation,
  AccumulatorQuote,
  EnsembleDecision,
  ExecutionStatusSnapshot,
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

const KNOWN_BUY_REJECTION_CODES = new Set([
  'InvalidContractProposal',
  'ContractBuyValidationError',
  'PriceMoved',
  'InsufficientBalance',
  'InvalidToken',
  'OfferingsValidationError',
  'MarketIsClosed',
]);

/**
 * Automated 12-step entry pipeline with strict idempotency protection
 * and execution-uncertainty halting so network timeouts never duplicate orders.
 */
export class EntryEngine {
  private readonly marketData: MarketDataEngine;
  private readonly ensembleEngine: EnsembleEngine;
  private readonly riskEngine: RiskEngine;
  private readonly store: EngineStore;
  private readonly logger: EngineLogger;
  private readonly onStatus?: (status: ExecutionStatusSnapshot) => void;
  private inFlight = false;

  constructor(deps: {
    marketData: MarketDataEngine;
    ensembleEngine: EnsembleEngine;
    riskEngine: RiskEngine;
    store: EngineStore;
    logger: EngineLogger;
    onStatus?: (status: ExecutionStatusSnapshot) => void;
  }) {
    this.marketData = deps.marketData;
    this.ensembleEngine = deps.ensembleEngine;
    this.riskEngine = deps.riskEngine;
    this.store = deps.store;
    this.logger = deps.logger;
    this.onStatus = deps.onStatus;
  }

  private emitStatus(
    stage: ExecutionStatusSnapshot['stage'],
    message: string,
    extra: Partial<Omit<ExecutionStatusSnapshot, 'stage' | 'message' | 'updatedAt'>> = {}
  ): void {
    this.onStatus?.({
      stage,
      message,
      proposalId: extra.proposalId ?? null,
      growthRate: extra.growthRate ?? null,
      stake: extra.stake ?? null,
      barrierSafetyScore: extra.barrierSafetyScore ?? null,
      contractId: extra.contractId ?? null,
      updatedAt: Date.now(),
    });
  }

  async attemptEntry(params: {
    client: DerivWsClient;
    symbol: string;
    accountAuthorized: boolean;
    accountIsVirtual: boolean;
    demoVerified?: boolean;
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
        demoVerified = accountIsVirtual,
        currency,
        minSymbolStake,
        growthRatesToEvaluate = ALLOWED_GROWTH_RATES,
        dryRun = false,
      } = params;

      this.emitStatus('analyzing', `Analyzing market structure and 12 strategies on ${symbol}`);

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

      const preRisk = this.riskEngine.checkCanOpenTrade({
        dataQuality,
        minSymbolStake,
        accountAuthorized,
        accountIsVirtual,
        demoVerified,
      });

      const preliminaryEnsemble = this.ensembleEngine.evaluate({
        symbol,
        regime,
        strategies,
      });

      if (!dataQuality.isHealthy) {
        const msg = `Data unhealthy: ${dataQuality.reasons.join('; ')}`;
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: preliminaryEnsemble,
          accumulator: null,
          openContract: null,
          trade: null,
        };
      }

      if (!preRisk.allowed) {
        const msg = `Risk check blocked entry: ${preRisk.reasons.join('; ')}`;
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: preliminaryEnsemble,
          accumulator: null,
          openContract: null,
          trade: null,
        };
      }

      if (growthRatesToEvaluate.length === 0) {
        const msg = `No supported ACCU growth rates reported for ${symbol}`;
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: preliminaryEnsemble,
          accumulator: null,
          openContract: null,
          trade: null,
        };
      }

      // 4–6. Evaluate quotes across supported growth rates (conservative comparison)
      const stake = preRisk.plannedStake;
      const availableBalance = this.riskEngine.getSnapshot().accountBalance;
      const takeProfit = Number((stake * this.riskEngine.getConfig().takeProfitPct).toFixed(2));
      const rawQuotes: AccumulatorQuote[] = [];

      this.emitStatus('checking_proposals', `Requesting ACCU proposals for ${symbol} (${growthRatesToEvaluate.map((r) => `${(r * 100).toFixed(0)}%`).join(', ')})`, { stake });

      for (const gr of growthRatesToEvaluate) {
        try {
          const proposal = await client.requestAccumulatorProposal({
            symbol,
            amount: stake,
            currency,
            growthRate: gr,
            takeProfit: takeProfit > 0 ? takeProfit : undefined,
          });
          rawQuotes.push(
            parseAndValidateQuote(proposal, symbol, gr, stake, currency, minSymbolStake, availableBalance)
          );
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

      const bestCandidate = accumulator.selectedQuote
        ? accumulator.candidates.find((c) => c.quote.proposalId === accumulator.selectedQuote!.proposalId)
        : accumulator.candidates[0];

      // 7. Final ensemble score WITH actual barrier safety score
      const ensemble = this.ensembleEngine.evaluate({
        symbol,
        regime,
        strategies,
        externalBarrierSafetyScore: bestCandidate?.barrierSafetyScore ?? 0,
      });

      if (!accumulator.eligible || !accumulator.selectedQuote) {
        const msg = accumulator.rejectionReason || 'No eligible ACCU growth-rate quote';
        this.emitStatus('skipped', msg, { stake, barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null });
        return {
          entered: false,
          reason: msg,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      if (!ensemble.eligible) {
        const msg = `Ensemble blocked entry: ${ensemble.blockedBy.join('; ')}`;
        this.emitStatus('skipped', msg, {
          growthRate: accumulator.selectedQuote.growthRate,
          stake,
          barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null,
        });
        return {
          entered: false,
          reason: msg,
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
        demoVerified,
      });
      if (!finalRisk.allowed) {
        const msg = `Final risk gate blocked entry: ${finalRisk.reasons.join('; ')}`;
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      if (dryRun) {
        this.emitStatus('skipped', 'Dry-run passed all checks (no order submitted)', {
          growthRate: accumulator.selectedQuote.growthRate,
          stake: finalRisk.plannedStake,
          barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null,
        });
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
      this.emitStatus('validating', `Revalidating fresh ACCU proposal (${(chosenGr * 100).toFixed(0)}%)`, {
        growthRate: chosenGr,
        stake: finalRisk.plannedStake,
        barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null,
      });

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
        minSymbolStake,
        this.riskEngine.getSnapshot().accountBalance
      );
      if (!freshQuote.rawValid) {
        const msg = `Fresh proposal failed validation: ${freshQuote.validationErrors.join('; ')}`;
        this.emitStatus('skipped', msg, {
          proposalId: freshQuote.proposalId || null,
          growthRate: chosenGr,
          stake: finalRisk.plannedStake,
        });
        return {
          entered: false,
          reason: msg,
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
        const msg = `Duplicate order prevented (${clientOrderId})`;
        this.logger.warn('risk', msg);
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

      // 11. Execute purchase & handle API uncertainty conservatively
      const execMode = this.riskEngine.getSnapshot().tradingMode;
      this.emitStatus('buying', `Submitting ${execMode.toUpperCase()} ACCU buy for ${symbol} (${(chosenGr * 100).toFixed(0)}%)`, {
        proposalId: freshQuote.proposalId,
        growthRate: chosenGr,
        stake: finalRisk.plannedStake,
        barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null,
      });
      this.logger.info('trade', `Submitting ACCU buy for ${symbol} gr=${chosenGr} stake=${finalRisk.plannedStake} ${currency}`, {
        clientOrderId,
        proposalId: freshQuote.proposalId,
        score: ensemble.score,
      });

      let buyRes;
      try {
        buyRes = await client.buyContract(freshQuote.proposalId, freshQuote.askPrice);
      } catch (err) {
        const apiErr = err as Error & { derivCode?: string };
        const isDefinitiveReject = Boolean(apiErr.derivCode && KNOWN_BUY_REJECTION_CODES.has(apiErr.derivCode));
        if (!isDefinitiveReject) {
          // Network timeout or unknown outcome — HALT until portfolio reconciliation confirms!
          const uncertaintyMsg = `Buy response uncertain for ${clientOrderId}: ${apiErr.message}`;
          this.riskEngine.markExecutionUncertain(uncertaintyMsg);
          this.emitStatus('uncertainty_halt', uncertaintyMsg, {
            proposalId: freshQuote.proposalId,
            growthRate: chosenGr,
            stake: finalRisk.plannedStake,
          });
        } else {
          this.emitStatus('error', `Deriv rejected buy: ${apiErr.message}`, {
            proposalId: freshQuote.proposalId,
            growthRate: chosenGr,
            stake: finalRisk.plannedStake,
          });
        }
        this.logger.error('api', `ACCU buy failed for ${symbol}: ${apiErr.message}`);
        return {
          entered: false,
          reason: `Buy failed: ${apiErr.message}`,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
        };
      }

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
        maximumTicks: freshQuote.maximumTicks,
        isValidToSell: false,
        isSold: false,
        status: 'open',
        entryTime: now,
        lastUpdateTime: now,
        sellUnavailableSince: null,
        sellAttemptCount: 0,
        lastSellError: null,
        emergencyMonitoring: false,
        entryEnsembleScore: ensemble.score,
        entryRegime: regime,
        entryVolatility: accumulator.shortTermVolatility,
      };

      // 12. Record trade & complete decision evidence
      const trade: TradeRecord = {
        id: crypto.randomUUID(),
        contractId,
        proposalId: freshQuote.proposalId,
        clientOrderId,
        mode: execMode,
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
      this.riskEngine.setAccountBalance(buyRes.balance_after, currency);

      this.emitStatus('monitoring', `Opened demo ACCU contract #${contractId}`, {
        proposalId: freshQuote.proposalId,
        growthRate: chosenGr,
        stake: buyRes.buy_price,
        barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null,
        contractId,
      });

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
