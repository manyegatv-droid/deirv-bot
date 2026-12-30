import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type {
  AccumulatorEvaluation,
  AccumulatorQuote,
  BarrierEvaluation,
  BarrierReference,
  BarrierScalperConfig,
  ContractActivityItem,
  EnsembleDecision,
  ExecutionStatusSnapshot,
  GrowthRate,
  LatencyMetrics,
  OpenContractState,
  TradeRecord,
} from '../shared/types';
import { ALLOWED_GROWTH_RATES } from './config';
import { evaluateAccumulatorQuotes, parseAndValidateQuote } from './accumulator';
import { evaluateBarrierEntryCondition, validateBarrierProposal } from './barrierScalper';
import {
  evaluateAdaptiveEntry,
  STRATEGY_VERSION,
} from './strategyIntelligence';
import type { DerivClientError, DerivWsClient } from './derivClient';
import type { EnsembleEngine } from './ensemble';
import type { EngineLogger } from './logger';
import type { MarketDataEngine } from './marketData';
import type { RiskEngine } from './riskEngine';
import type { EngineStore } from './store';
import { classifyMarketRegime, runAllStrategies } from './strategies';

export type ActivityEventPayload = Omit<ContractActivityItem, 'id' | 'timestamp' | 'mode'>;

export interface LatencyPatchPayload extends Partial<LatencyMetrics> {
  proposalSentDelta?: number;
  proposalSkippedDelta?: number;
}

export interface EntryExecutionResult {
  entered: boolean;
  reason: string;
  ensemble: EnsembleDecision | null;
  accumulator: AccumulatorEvaluation | null;
  openContract: OpenContractState | null;
  trade: TradeRecord | null;
  didRequestProposals?: boolean;
  barrierEvaluation?: BarrierEvaluation | null;
  needsBarrierRefresh?: boolean;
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
  private readonly ensembleEngine: EnsembleEngine | null;
  private readonly riskEngine: RiskEngine;
  private readonly store: EngineStore;
  private readonly logger: EngineLogger;
  private readonly onStatus?: (status: ExecutionStatusSnapshot) => void;
  private readonly onActivity?: (event: ActivityEventPayload) => void;
  private readonly onLatency?: (patch: LatencyPatchPayload) => void;
  private inFlight = false;

  constructor(deps: {
    marketData: MarketDataEngine;
    ensembleEngine?: EnsembleEngine | null;
    riskEngine: RiskEngine;
    store: EngineStore;
    logger: EngineLogger;
    onStatus?: (status: ExecutionStatusSnapshot) => void;
    onActivity?: (event: ActivityEventPayload) => void;
    onLatency?: (patch: LatencyPatchPayload) => void;
  }) {
    this.marketData = deps.marketData;
    this.ensembleEngine = deps.ensembleEngine ?? null;
    this.riskEngine = deps.riskEngine;
    this.store = deps.store;
    this.logger = deps.logger;
    this.onStatus = deps.onStatus;
    this.onActivity = deps.onActivity;
    this.onLatency = deps.onLatency;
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
    minProposalIntervalMs?: number;
    lastProposalScanAt?: number;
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
        minProposalIntervalMs = 0,
        lastProposalScanAt = 0,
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

      if (!this.ensembleEngine) {
        const msg = 'Legacy ensemble engine disabled — use attemptBarrierEntry() for active trading';
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
        };
      }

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

      // Skip redundant Deriv proposal calls when hard blocking conditions are already active
      const hasHardPreliminaryBlock =
        preliminaryEnsemble.blockingStrategies.length > 0 ||
        regime === 'volatile_spike' ||
        preliminaryEnsemble.avoidingStrategies.length >= 3;
      if (hasHardPreliminaryBlock) {
        this.onLatency?.({ proposalSkippedDelta: 1 });
        const blockDetail =
          preliminaryEnsemble.blockedBy[0] ||
          (regime === 'volatile_spike'
            ? 'Market regime is volatile spike'
            : `${preliminaryEnsemble.avoidingStrategies.length} strategies signaling AVOID`);
        const msg = `Proposals skipped — ${blockDetail}`;
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: preliminaryEnsemble,
          accumulator: null,
          openContract: null,
          trade: null,
          didRequestProposals: false,
        };
      }

      if (minProposalIntervalMs > 0 && lastProposalScanAt > 0 && Date.now() - lastProposalScanAt < minProposalIntervalMs) {
        this.onLatency?.({ proposalSkippedDelta: 1 });
        return {
          entered: false,
          reason: 'Proposal scan throttled (minimum interval guard)',
          ensemble: preliminaryEnsemble,
          accumulator: null,
          openContract: null,
          trade: null,
          didRequestProposals: false,
        };
      }

      // 4–6. Evaluate quotes across supported growth rates (conservative comparison)
      const stake = preRisk.plannedStake;
      const availableBalance = this.riskEngine.getSnapshot().accountBalance;
      const takeProfit = Number((stake * this.riskEngine.getConfig().takeProfitPct).toFixed(2));
      const rawQuotes: AccumulatorQuote[] = [];
      let lastProposalError: string | null = null;
      let lastProposalErrorKind: string | null = null;

      this.emitStatus('checking_proposals', `Requesting ACCU proposals for ${symbol} (${growthRatesToEvaluate.map((r) => `${(r * 100).toFixed(0)}%`).join(', ')})`, { stake });

      const scanStart = performance.now();
      for (const gr of growthRatesToEvaluate) {
        this.onLatency?.({ proposalSentDelta: 1 });
        try {
          const proposal = await client.requestAccumulatorProposal({
            symbol,
            amount: stake,
            currency,
            growthRate: gr,
            takeProfit: takeProfit > 0 ? takeProfit : undefined,
            traceLabel: 'scan',
          });
          const quote = parseAndValidateQuote(
            proposal,
            symbol,
            gr,
            stake,
            currency,
            minSymbolStake,
            availableBalance
          );
          if (!quote.rawValid) {
            const errReason = quote.validationErrors.join('; ');
            this.logger.warn(
              'api',
              `ACCU proposal ${quote.errorKind === 'api_response' ? 'malformed response' : 'validation failed'} for ${symbol} gr=${gr}: ${errReason}`,
              {
                errorKind: quote.errorKind,
                proposalId: quote.proposalId || null,
                askPrice: quote.askPrice,
                payout: quote.payout,
                maximumPayout: quote.maximumPayout ?? null,
                spot: quote.spot,
                highBarrier: quote.highBarrier,
                lowBarrier: quote.lowBarrier,
              }
            );
            this.onActivity?.({
              status: 'proposal_rejected',
              symbol,
              contractId: null,
              proposalId: quote.proposalId || null,
              clientOrderId: null,
              growthRate: gr,
              stake,
              entryPrice: quote.spot > 0 ? quote.spot : null,
              sellPrice: null,
              unrealisedPnl: null,
              realisedPnl: null,
              currency,
              durationSec: null,
              barrierDistancePct: quote.barrierDistancePct > 0 ? quote.barrierDistancePct : null,
              momentumRatio: null,
              reason: errReason || 'Proposal validation failed',
              source: 'deriv_api',
            });
          } else {
            this.onActivity?.({
              status: 'proposal_valid',
              symbol,
              contractId: null,
              proposalId: quote.proposalId,
              clientOrderId: null,
              growthRate: gr,
              stake: quote.askPrice,
              entryPrice: quote.spot,
              sellPrice: null,
              unrealisedPnl: null,
              realisedPnl: null,
              currency,
              durationSec: null,
              barrierDistancePct: quote.barrierDistancePct,
              momentumRatio: null,
              reason: `Valid ACCU quote · barrier ${quote.barrierDistancePct.toFixed(4)}% · max ticks ${quote.maximumTicks ?? '—'}`,
              source: 'deriv_api',
            });
          }
          rawQuotes.push(quote);
        } catch (err) {
          const typedErr = err as DerivClientError;
          lastProposalErrorKind = typedErr.errorKind ?? 'api_error';
          lastProposalError = typedErr.message;
          this.logger.warn(
            'api',
            `ACCU proposal failed (${lastProposalErrorKind}) for ${symbol} gr=${gr}: ${typedErr.message}`
          );
          this.onActivity?.({
            status: 'proposal_error',
            symbol,
            contractId: null,
            proposalId: null,
            clientOrderId: null,
            growthRate: gr,
            stake,
            entryPrice: null,
            sellPrice: null,
            unrealisedPnl: null,
            realisedPnl: null,
            currency,
            durationSec: null,
            barrierDistancePct: null,
            momentumRatio: null,
            reason: `${lastProposalErrorKind}: ${typedErr.message}`,
            source: 'deriv_api',
          });
        }
      }

      const signalToProposalMs = Math.round((performance.now() - scanStart) * 100) / 100;
      this.onLatency?.({ signalToProposalMs });

      const accumulator = evaluateAccumulatorQuotes({
        symbol,
        ticks,
        quotes: rawQuotes,
        minBarrierSafetyScore: this.riskEngine.getConfig().minBarrierSafetyScore,
        targetTakeProfitPct: this.riskEngine.getConfig().takeProfitPct,
      });

      // Record barrier-safety/screening rejections on otherwise raw-valid proposals
      for (const candidate of accumulator.candidates) {
        if (candidate.quote.rawValid && candidate.rejected && candidate.rejectionReasons.length > 0) {
          this.onActivity?.({
            status: 'proposal_rejected',
            symbol,
            contractId: null,
            proposalId: candidate.quote.proposalId,
            clientOrderId: null,
            growthRate: candidate.quote.growthRate,
            stake: candidate.quote.askPrice,
            entryPrice: candidate.quote.spot,
            sellPrice: null,
            unrealisedPnl: null,
            realisedPnl: null,
            currency,
            durationSec: null,
            barrierDistancePct: candidate.quote.barrierDistancePct,
            momentumRatio: candidate.approachSpeedRatio,
            reason: candidate.rejectionReasons.join('; '),
            source: 'engine',
          });
        }
      }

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
        const msg =
          rawQuotes.length === 0 && lastProposalError
            ? `Proposal ${lastProposalErrorKind === 'invalid_response' ? 'response invalid' : 'API error'}: ${lastProposalError}`
            : accumulator.rejectionReason || 'No eligible ACCU growth-rate quote';
        this.emitStatus(
          rawQuotes.length === 0 && lastProposalErrorKind === 'invalid_response' ? 'error' : 'skipped',
          msg,
          { stake, barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null }
        );
        return {
          entered: false,
          reason: msg,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
          didRequestProposals: true,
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
          didRequestProposals: true,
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

      let freshProposal;
      this.onLatency?.({ proposalSentDelta: 1 });
      try {
        freshProposal = await client.requestAccumulatorProposal({
          symbol,
          amount: finalRisk.plannedStake,
          currency,
          growthRate: chosenGr,
          takeProfit: takeProfit > 0 ? takeProfit : undefined,
          traceLabel: 'fresh_pre_buy',
        });
      } catch (err) {
        const typedErr = err as DerivClientError;
        const kind = typedErr.errorKind ?? 'api_error';
        const msg = `Fresh proposal failed (${kind}): ${typedErr.message}`;
        this.logger.error('api', msg, {
          symbol,
          growthRate: chosenGr,
          stake: finalRisk.plannedStake,
          errorKind: kind,
          derivCode: typedErr.derivCode ?? null,
        });
        this.onActivity?.({
          status: 'proposal_error',
          symbol,
          contractId: null,
          proposalId: null,
          clientOrderId: null,
          growthRate: chosenGr,
          stake: finalRisk.plannedStake,
          entryPrice: null,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: null,
          momentumRatio: bestCandidate?.approachSpeedRatio ?? null,
          reason: msg,
          source: 'deriv_api',
        });
        this.emitStatus(kind === 'invalid_response' ? 'error' : 'skipped', msg, {
          growthRate: chosenGr,
          stake: finalRisk.plannedStake,
          barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null,
        });
        return {
          entered: false,
          reason: msg,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
          didRequestProposals: true,
        };
      }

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
        const msg = `Fresh proposal failed (${freshQuote.errorKind ?? 'validation'}): ${freshQuote.validationErrors.join('; ')}`;
        this.logger.warn('api', msg, {
          proposalId: freshQuote.proposalId || null,
          errorKind: freshQuote.errorKind ?? 'validation',
          askPrice: freshQuote.askPrice,
          payout: freshQuote.payout,
          maximumPayout: freshQuote.maximumPayout ?? null,
          spot: freshQuote.spot,
          highBarrier: freshQuote.highBarrier,
          lowBarrier: freshQuote.lowBarrier,
        });
        this.onActivity?.({
          status: 'proposal_rejected',
          symbol,
          contractId: null,
          proposalId: freshQuote.proposalId || null,
          clientOrderId: null,
          growthRate: chosenGr,
          stake: finalRisk.plannedStake,
          entryPrice: freshQuote.spot > 0 ? freshQuote.spot : null,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: freshQuote.barrierDistancePct > 0 ? freshQuote.barrierDistancePct : null,
          momentumRatio: bestCandidate?.approachSpeedRatio ?? null,
          reason: msg,
          source: 'deriv_api',
        });
        this.emitStatus(freshQuote.errorKind === 'api_response' ? 'error' : 'skipped', msg, {
          proposalId: freshQuote.proposalId || null,
          growthRate: chosenGr,
          stake: finalRisk.plannedStake,
          barrierSafetyScore: bestCandidate?.barrierSafetyScore ?? null,
        });
        return {
          entered: false,
          reason: msg,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
          didRequestProposals: true,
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

      this.onActivity?.({
        status: 'buy_pending',
        symbol,
        contractId: null,
        proposalId: freshQuote.proposalId,
        clientOrderId,
        growthRate: chosenGr,
        stake: finalRisk.plannedStake,
        entryPrice: freshQuote.spot,
        sellPrice: null,
        unrealisedPnl: null,
        realisedPnl: null,
        currency,
        durationSec: null,
        barrierDistancePct: freshQuote.barrierDistancePct,
        momentumRatio: bestCandidate?.approachSpeedRatio ?? null,
        reason: `Submitting ${execMode.toUpperCase()} buy order (ensemble ${ensemble.score.toFixed(1)}/100)`,
        source: 'engine',
      });

      const buyStart = performance.now();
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
        this.onActivity?.({
          status: 'buy_failed',
          symbol,
          contractId: null,
          proposalId: freshQuote.proposalId,
          clientOrderId,
          growthRate: chosenGr,
          stake: finalRisk.plannedStake,
          entryPrice: freshQuote.spot,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: freshQuote.barrierDistancePct,
          momentumRatio: bestCandidate?.approachSpeedRatio ?? null,
          reason: isDefinitiveReject ? `Deriv rejected buy: ${apiErr.message}` : `Uncertain buy outcome: ${apiErr.message}`,
          source: 'deriv_api',
        });
        this.logger.error('api', `ACCU buy failed for ${symbol}: ${apiErr.message}`);
        return {
          entered: false,
          reason: `Buy failed: ${apiErr.message}`,
          ensemble,
          accumulator,
          openContract: null,
          trade: null,
          didRequestProposals: true,
        };
      }
      const proposalToBuyMs = Math.round((performance.now() - buyStart) * 100) / 100;
      this.onLatency?.({ proposalToBuyMs });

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

      this.onActivity?.({
        status: 'buy_confirmed',
        symbol,
        contractId,
        proposalId: freshQuote.proposalId,
        clientOrderId,
        growthRate: chosenGr,
        stake: buyRes.buy_price,
        entryPrice: freshQuote.spot,
        sellPrice: null,
        unrealisedPnl: 0,
        realisedPnl: null,
        currency,
        durationSec: 0,
        barrierDistancePct: freshQuote.barrierDistancePct,
        momentumRatio: bestCandidate?.approachSpeedRatio ?? null,
        reason: `Deriv confirmed ${execMode.toUpperCase()} ACCU purchase #${contractId} (${proposalToBuyMs.toFixed(1)} ms)`,
        source: 'deriv_api',
      });

      this.emitStatus('monitoring', `Opened ${execMode.toUpperCase()} ACCU contract #${contractId}`, {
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
        didRequestProposals: true,
      };
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Simplified, fast Accumulator barrier scalping entry pipeline.
   * ZERO 12-strategy scoring — uses ONLY live tick position relative to the actual ACCU barrier,
   * strict fresh proposal validation, conservative RiskEngine protections, and Deriv confirmation.
   */
  async attemptBarrierEntry(params: {
    client: DerivWsClient;
    symbol: string;
    reference: BarrierReference | null;
    scalperConfig: BarrierScalperConfig;
    accountAuthorized: boolean;
    accountIsVirtual: boolean;
    demoVerified?: boolean;
    currency: string;
    minSymbolStake: number | null;
    maxSymbolStake?: number | null;
    clientOrderId?: string;
    dryRun?: boolean;
    hasPendingSellOrReconciliation?: boolean;
  }): Promise<EntryExecutionResult> {
    if (this.inFlight) {
      return {
        entered: false,
        reason: 'Entry pipeline already in flight (duplicate guard)',
        ensemble: null,
        accumulator: null,
        openContract: null,
        trade: null,
        barrierEvaluation: null,
      };
    }

    this.inFlight = true;
    try {
      const {
        client,
        symbol,
        reference,
        scalperConfig,
        accountAuthorized,
        accountIsVirtual,
        demoVerified = accountIsVirtual,
        currency,
        minSymbolStake,
        maxSymbolStake = null,
        dryRun = false,
      } = params;

      const dataQuality = this.marketData.assessQuality(symbol);
      const recentTicks = this.marketData.getTicks(symbol, 60);
      const latestTick = recentTicks[recentTicks.length - 1] ?? null;

      if (!dataQuality.isHealthy || !latestTick) {
        const msg = !latestTick
          ? `Waiting for live ticks on ${symbol}`
          : `Data unhealthy: ${dataQuality.reasons.join('; ')}`;
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: null,
        };
      }

      const preRisk = this.riskEngine.checkCanOpenTrade({
        dataQuality,
        minSymbolStake,
        maxSymbolStake,
        accountAuthorized,
        accountIsVirtual,
        demoVerified,
      });

      if (!preRisk.allowed) {
        const msg = `Risk check blocked entry: ${preRisk.reasons.join('; ')}`;
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: null,
        };
      }

      // 1. Check tick price against actual ACCU reference barriers (distinguishes entry zone vs breach)
      const evalRes = evaluateBarrierEntryCondition({
        spot: latestTick.quote,
        reference,
        config: scalperConfig,
        recentTicks,
      });

      if (evalRes.isBreached) {
        this.onActivity?.({
          status: 'barrier_breach',
          symbol,
          contractId: null,
          proposalId: reference?.proposalId ?? null,
          clientOrderId: null,
          growthRate: scalperConfig.growthRate,
          stake: preRisk.plannedStake,
          entryPrice: latestTick.quote,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: 0,
          momentumRatio: evalRes.approachSpeedRatio,
          reason: evalRes.reason,
          source: 'engine',
        });
        this.emitStatus('skipped', evalRes.reason, { growthRate: scalperConfig.growthRate, stake: preRisk.plannedStake });
        return {
          entered: false,
          reason: evalRes.reason,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          needsBarrierRefresh: true,
        };
      }

      if (!evalRes.shouldAttemptEntry) {
        this.onLatency?.({ proposalSkippedDelta: 1 });
        this.emitStatus('idle', evalRes.reason, {
          growthRate: scalperConfig.growthRate,
          stake: preRisk.plannedStake,
        });
        return {
          entered: false,
          reason: evalRes.reason,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: false,
        };
      }

      // 1b. Adaptive Strategy Intelligence 2.0 independent hard safety filters (before requesting proposal)
      const preIntel = evaluateAdaptiveEntry({
        symbol,
        ticks: recentTicks,
        dataQuality,
        reference,
        scalperConfig,
        riskSnapshot: this.riskEngine.getSnapshot(minSymbolStake, dataQuality, maxSymbolStake),
        riskConfig: this.riskEngine.getConfig(),
        recentTrades: this.store.getTrades(20),
        hasOpenContract: Boolean(this.store.getState().openContract && !this.store.getState().openContract?.isSold),
        hasPendingSellOrReconciliation: Boolean(params.hasPendingSellOrReconciliation || this.store.getPendingSell()),
      });
      if (preIntel.hardRejections.length > 0) {
        const msg = `Strategy safety filter blocked entry: ${preIntel.hardRejections.map((r) => r.label).join(', ')} — ${preIntel.hardRejections[0].reason}`;
        this.onLatency?.({ proposalSkippedDelta: 1 });
        this.emitStatus('skipped', msg, {
          growthRate: scalperConfig.growthRate,
          stake: preRisk.plannedStake,
          barrierSafetyScore: preIntel.components.barrierSafety,
        });
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: false,
        };
      }

      // 2. Entry zone reached (NOT breached) — emit barrier_touch & request fresh ACCU proposal
      this.onActivity?.({
        status: 'barrier_touch',
        symbol,
        contractId: null,
        proposalId: reference?.proposalId ?? null,
        clientOrderId: null,
        growthRate: scalperConfig.growthRate,
        stake: preRisk.plannedStake,
        entryPrice: latestTick.quote,
        sellPrice: null,
        unrealisedPnl: null,
        realisedPnl: null,
        currency,
        durationSec: null,
        barrierDistancePct: evalRes.minBarrierDistPct,
        momentumRatio: evalRes.approachSpeedRatio,
        reason: evalRes.reason,
        source: 'engine',
      });

      const stake = preRisk.plannedStake;
      const takeProfit = Number((stake * this.riskEngine.getConfig().takeProfitPct).toFixed(2));
      this.emitStatus('checking_proposals', `Entry zone (${evalRes.direction}) — requesting fresh ACCU proposal (${(scalperConfig.growthRate * 100).toFixed(0)}%)`, {
        growthRate: scalperConfig.growthRate,
        stake,
      });

      const proposalStart = performance.now();
      this.onLatency?.({ proposalSentDelta: 1 });
      let freshProposal;
      try {
        freshProposal = await client.requestAccumulatorProposal({
          symbol,
          amount: stake,
          currency,
          growthRate: scalperConfig.growthRate,
          takeProfit: takeProfit > 0 ? takeProfit : undefined,
          traceLabel: 'fresh_pre_buy',
        });
      } catch (err) {
        const typedErr = err as DerivClientError;
        const kind = typedErr.errorKind ?? 'api_error';
        const msg = `Fresh proposal failed (${kind}): ${typedErr.message}`;
        this.logger.warn('api', msg, {
          symbol,
          growthRate: scalperConfig.growthRate,
          stake,
          errorKind: kind,
        });
        this.onActivity?.({
          status: 'proposal_error',
          symbol,
          contractId: null,
          proposalId: null,
          clientOrderId: null,
          growthRate: scalperConfig.growthRate,
          stake,
          entryPrice: latestTick.quote,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: evalRes.minBarrierDistPct,
          momentumRatio: evalRes.approachSpeedRatio,
          reason: msg,
          source: 'deriv_api',
        });
        this.emitStatus(kind === 'invalid_response' ? 'error' : 'skipped', msg, {
          growthRate: scalperConfig.growthRate,
          stake,
        });
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: true,
        };
      }

      const signalToProposalMs = Math.round((performance.now() - proposalStart) * 100) / 100;
      this.onLatency?.({ signalToProposalMs });

      // 3. Strictly validate fresh proposal terms & verify live spot does NOT breach fresh barriers
      const currentTick = this.marketData.getLatestTick(symbol) ?? latestTick;
      const validation = validateBarrierProposal({
        proposal: freshProposal,
        symbol,
        growthRate: scalperConfig.growthRate,
        requestedStake: stake,
        currency,
        minStake: minSymbolStake,
        maxStake: maxSymbolStake,
        availableBalance: this.riskEngine.getSnapshot().accountBalance,
        liveSpot: currentTick.quote,
        strictExactStake: this.riskEngine.getStakeSettings().stakeMode === 'manual',
        config: scalperConfig,
      });

      const { quote } = validation;
      if (!validation.valid) {
        const msg = `Proposal rejected: ${validation.reasons.join('; ')}`;
        this.onActivity?.({
          status: 'proposal_rejected',
          symbol,
          contractId: null,
          proposalId: quote.proposalId || null,
          clientOrderId: null,
          growthRate: scalperConfig.growthRate,
          stake,
          entryPrice: quote.spot > 0 ? quote.spot : currentTick.quote,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: quote.barrierDistancePct > 0 ? quote.barrierDistancePct : null,
          momentumRatio: evalRes.approachSpeedRatio,
          reason: msg,
          source: 'deriv_api',
        });
        this.emitStatus('skipped', msg, {
          proposalId: quote.proposalId || null,
          growthRate: scalperConfig.growthRate,
          stake,
        });
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: true,
          needsBarrierRefresh: true,
        };
      }

      // 3b. Re-verify adaptive hard safety filters against the fresh Deriv proposal
      const freshIntel = evaluateAdaptiveEntry({
        symbol,
        ticks: this.marketData.getTicks(symbol, 60),
        dataQuality: this.marketData.assessQuality(symbol),
        reference,
        scalperConfig,
        riskSnapshot: this.riskEngine.getSnapshot(minSymbolStake, this.marketData.assessQuality(symbol), maxSymbolStake),
        riskConfig: this.riskEngine.getConfig(),
        recentTrades: this.store.getTrades(20),
        proposal: quote,
        hasOpenContract: Boolean(this.store.getState().openContract && !this.store.getState().openContract?.isSold),
        hasPendingSellOrReconciliation: Boolean(params.hasPendingSellOrReconciliation || this.store.getPendingSell()),
      });
      if (freshIntel.hardRejections.length > 0) {
        const msg = `Fresh proposal blocked by safety filter: ${freshIntel.hardRejections[0].label} — ${freshIntel.hardRejections[0].reason}`;
        this.onActivity?.({
          status: 'proposal_rejected',
          symbol,
          contractId: null,
          proposalId: quote.proposalId || null,
          clientOrderId: null,
          growthRate: quote.growthRate,
          stake: quote.askPrice,
          entryPrice: quote.spot,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: quote.barrierDistancePct,
          momentumRatio: evalRes.approachSpeedRatio,
          reason: msg,
          source: 'engine',
        });
        this.emitStatus('skipped', msg, {
          proposalId: quote.proposalId || null,
          growthRate: quote.growthRate,
          stake: quote.askPrice,
          barrierSafetyScore: freshIntel.components.barrierSafety,
        });
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: true,
          needsBarrierRefresh: true,
        };
      }

      this.onActivity?.({
        status: 'proposal_valid',
        symbol,
        contractId: null,
        proposalId: quote.proposalId,
        clientOrderId: null,
        growthRate: quote.growthRate,
        stake: quote.askPrice,
        entryPrice: quote.spot,
        sellPrice: null,
        unrealisedPnl: null,
        realisedPnl: null,
        currency,
        durationSec: null,
        barrierDistancePct: quote.barrierDistancePct,
        momentumRatio: evalRes.approachSpeedRatio,
        reason: `Valid fresh proposal (${evalRes.direction}) · barriers ${quote.lowBarrier.toFixed(4)} / ${quote.highBarrier.toFixed(4)} · ${signalToProposalMs.toFixed(1)} ms`,
        source: 'deriv_api',
      });

      // 4. Final risk check right before buy
      const finalRisk = this.riskEngine.checkCanOpenTrade({
        dataQuality: this.marketData.assessQuality(symbol),
        minSymbolStake,
        maxSymbolStake,
        accountAuthorized,
        accountIsVirtual,
        demoVerified,
      });
      if (!finalRisk.allowed) {
        const msg = `Final risk gate blocked buy: ${finalRisk.reasons.join('; ')}`;
        this.emitStatus('skipped', msg, {
          proposalId: quote.proposalId,
          growthRate: quote.growthRate,
          stake: quote.askPrice,
        });
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: true,
        };
      }

      if (dryRun) {
        this.emitStatus('skipped', 'Dry-run passed barrier scalping checks (no order submitted)', {
          proposalId: quote.proposalId,
          growthRate: quote.growthRate,
          stake: quote.askPrice,
        });
        return {
          entered: false,
          reason: 'Dry-run mode — barrier entry checks passed without buying',
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: true,
        };
      }

      // 5. Idempotency protection — NEVER duplicate an order
      const clientOrderId =
        params.clientOrderId ||
        `apex-bs-${symbol}-${quote.growthRate}-${Math.floor(Date.now() / 1500)}-${crypto.randomBytes(4).toString('hex')}`;
      if (!this.store.reserveClientOrderId(clientOrderId)) {
        const msg = `Duplicate order prevented (${clientOrderId})`;
        this.logger.warn('risk', msg);
        this.emitStatus('skipped', msg);
        return {
          entered: false,
          reason: msg,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: true,
        };
      }

      // 6. Execute confirmed Deriv buy
      const execMode = this.riskEngine.getSnapshot().tradingMode;
      this.emitStatus('buying', `Submitting ${execMode.toUpperCase()} barrier scalp buy (${evalRes.direction})`, {
        proposalId: quote.proposalId,
        growthRate: quote.growthRate,
        stake: quote.askPrice,
      });

      this.onActivity?.({
        status: 'buy_pending',
        symbol,
        contractId: null,
        proposalId: quote.proposalId,
        clientOrderId,
        growthRate: quote.growthRate,
        stake: quote.askPrice,
        entryPrice: quote.spot,
        sellPrice: null,
        unrealisedPnl: null,
        realisedPnl: null,
        currency,
        durationSec: null,
        barrierDistancePct: quote.barrierDistancePct,
        momentumRatio: evalRes.approachSpeedRatio,
        reason: `Submitting ${execMode.toUpperCase()} ACCU buy (${evalRes.direction} barrier entry zone)`,
        source: 'engine',
      });

      const buyStart = performance.now();
      let buyRes;
      try {
        buyRes = await client.buyContract(quote.proposalId, quote.askPrice);
      } catch (err) {
        const apiErr = err as Error & { derivCode?: string };
        const isDefinitiveReject = Boolean(apiErr.derivCode && KNOWN_BUY_REJECTION_CODES.has(apiErr.derivCode));
        if (!isDefinitiveReject) {
          const uncertaintyMsg = `Buy response uncertain for ${clientOrderId}: ${apiErr.message}`;
          this.riskEngine.markExecutionUncertain(uncertaintyMsg);
          this.emitStatus('uncertainty_halt', uncertaintyMsg, {
            proposalId: quote.proposalId,
            growthRate: quote.growthRate,
            stake: quote.askPrice,
          });
        } else {
          this.emitStatus('error', `Deriv rejected buy: ${apiErr.message}`, {
            proposalId: quote.proposalId,
            growthRate: quote.growthRate,
            stake: quote.askPrice,
          });
        }
        this.onActivity?.({
          status: 'buy_failed',
          symbol,
          contractId: null,
          proposalId: quote.proposalId,
          clientOrderId,
          growthRate: quote.growthRate,
          stake: quote.askPrice,
          entryPrice: quote.spot,
          sellPrice: null,
          unrealisedPnl: null,
          realisedPnl: null,
          currency,
          durationSec: null,
          barrierDistancePct: quote.barrierDistancePct,
          momentumRatio: evalRes.approachSpeedRatio,
          reason: isDefinitiveReject
            ? `Deriv rejected buy: ${apiErr.message}`
            : `Uncertain buy outcome: ${apiErr.message}`,
          source: 'deriv_api',
        });
        this.logger.error('api', `Barrier scalp buy failed for ${symbol}: ${apiErr.message}`);
        return {
          entered: false,
          reason: `Buy failed: ${apiErr.message}`,
          ensemble: null,
          accumulator: null,
          openContract: null,
          trade: null,
          barrierEvaluation: evalRes,
          didRequestProposals: true,
        };
      }

      const proposalToBuyMs = Math.round((performance.now() - buyStart) * 100) / 100;
      this.onLatency?.({ proposalToBuyMs });

      const contractId = String(buyRes.contract_id);
      const now = Date.now();

      const openContract: OpenContractState = {
        contractId,
        proposalId: quote.proposalId,
        clientOrderId,
        symbol,
        growthRate: quote.growthRate,
        currency,
        buyPrice: buyRes.buy_price,
        currentSpot: quote.spot,
        highBarrier: quote.highBarrier,
        lowBarrier: quote.lowBarrier,
        bidPrice: null, // Wait for real Deriv sell_price / bid_price offer
        profit: 0,
        profitPct: 0,
        tickCount: 0,
        tickPassed: 0,
        maximumTicks: quote.maximumTicks,
        isValidToSell: false,
        isSold: false,
        status: 'open',
        entryTime: now,
        lastUpdateTime: now,
        sellUnavailableSince: null,
        sellAttemptCount: 0,
        lastSellError: null,
        emergencyMonitoring: false,
        entryEnsembleScore: freshIntel.entryScore,
        entryRegime: freshIntel.adaptiveRegime === 'trending' ? 'trending_up' : freshIntel.adaptiveRegime === 'ranging' ? 'ranging_calm' : 'volatile_spike',
        entryVolatility: freshIntel.volatility.shortTerm,
        strategyVersion: STRATEGY_VERSION,
        entryScore: freshIntel.entryScore,
        entryDirection: evalRes.direction,
        entryAdaptiveRegime: freshIntel.adaptiveRegime,
        entryMovementDirection: freshIntel.momentum.movementDirection,
        entryComponents: freshIntel.components,
      };

      const trade: TradeRecord = {
        id: crypto.randomUUID(),
        contractId,
        proposalId: quote.proposalId,
        clientOrderId,
        mode: execMode,
        symbol,
        growthRate: quote.growthRate,
        stake: buyRes.buy_price,
        currency,
        entryTime: now,
        exitTime: null,
        entrySpot: quote.spot,
        exitSpot: null,
        entryHighBarrier: quote.highBarrier,
        entryLowBarrier: quote.lowBarrier,
        profit: null,
        profitPct: null,
        outcome: 'open',
        exitAction: null,
        ticksPassed: 0,
        entryEnsemble: {
          score: freshIntel.entryScore,
          regime: freshIntel.adaptiveRegime === 'trending' ? 'trending_up' : freshIntel.adaptiveRegime === 'ranging' ? 'ranging_calm' : 'volatile_spike',
          agreeingStrategies: [`apex_2_${evalRes.direction}`, freshIntel.adaptiveRegime],
          avoidingStrategies: [],
          componentScores: {
            barrier_safety: freshIntel.components.barrierSafety,
            volatility_suitability: freshIntel.components.volatilitySuitability,
            momentum_tick_pressure: freshIntel.components.momentumQuality,
            mtf_alignment: freshIntel.components.regimeSuitability,
            market_structure: freshIntel.components.priceStability,
            breakout_pullback: freshIntel.components.proposalQuality,
            reversal_exhaustion: 0,
          },
        },
        accumulatorSnapshot: {
          barrierDistancePct: quote.barrierDistancePct,
          barrierSafetyScore: freshIntel.components.barrierSafety,
          survivalEstimate: 0,
          approachSpeed: evalRes.approachSpeed,
        },
        exitReasons: [],
        notes: [
          `APEX 2.0 adaptive entry (${evalRes.direction} zone, ${evalRes.corridorPositionPct?.toFixed(1) ?? '—'}% buffer, regime=${freshIntel.adaptiveRegime}, score=${freshIntel.entryScore.toFixed(1)}/100)`,
          `Purchased via proposal ${quote.proposalId}`,
          `Balance after buy: ${buyRes.balance_after} ${currency}`,
        ],
        strategyVersion: STRATEGY_VERSION,
        entryScore: freshIntel.entryScore,
        entryDirection: evalRes.direction,
        entryAdaptiveRegime: freshIntel.adaptiveRegime,
        entryMovementDirection: freshIntel.momentum.movementDirection,
        entryComponents: freshIntel.components,
        entryVolatility: freshIntel.volatility.shortTerm,
      };

      this.store.setOpenContract(openContract);
      this.store.upsertTrade(trade);
      this.riskEngine.setOpenContractsCount(1);
      this.riskEngine.setAccountBalance(buyRes.balance_after, currency);

      this.onActivity?.({
        status: 'buy_confirmed',
        symbol,
        contractId,
        proposalId: quote.proposalId,
        clientOrderId,
        growthRate: quote.growthRate,
        stake: buyRes.buy_price,
        entryPrice: quote.spot,
        sellPrice: null,
        unrealisedPnl: 0,
        realisedPnl: null,
        currency,
        durationSec: 0,
        barrierDistancePct: quote.barrierDistancePct,
        momentumRatio: evalRes.approachSpeedRatio,
        reason: `Deriv confirmed ${execMode.toUpperCase()} ACCU purchase #${contractId} (${evalRes.direction} entry, ${proposalToBuyMs.toFixed(1)} ms)`,
        source: 'deriv_api',
      });

      this.emitStatus('monitoring', `Monitoring ${execMode.toUpperCase()} ACCU #${contractId} (${evalRes.direction} entry)`, {
        proposalId: quote.proposalId,
        growthRate: quote.growthRate,
        stake: buyRes.buy_price,
        contractId,
      });

      return {
        entered: true,
        reason: `Opened ACCU contract #${contractId}`,
        ensemble: null,
        accumulator: null,
        openContract,
        trade,
        barrierEvaluation: evalRes,
        didRequestProposals: true,
      };
    } finally {
      this.inFlight = false;
    }
  }
}
