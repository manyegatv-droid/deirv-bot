import type {
  AccumulatorQuote,
  BarrierDirection,
  BarrierEvaluation,
  BarrierReference,
  BarrierScalperConfig,
  DataQualityReport,
  EarlySaleAction,
  EarlySaleDecision,
  OpenContractState,
  RiskConfig,
  Tick,
} from '../shared/types';
import { parseAndValidateQuote } from './accumulator';
import type { DerivProposalData } from './derivClient';

function computeApproachSpeed(recentTicks: Tick[]): number {
  const tail = recentTicks.slice(-6);
  if (tail.length < 2) return 0;
  const dt = Math.max(1, tail[tail.length - 1].epoch - tail[0].epoch);
  let totalDisp = 0;
  for (let i = 1; i < tail.length; i++) {
    totalDisp += Math.abs(tail[i].quote - tail[i - 1].quote);
  }
  return totalDisp / dt;
}

/**
 * Evaluates live tick price against the current Accumulator reference barrier corridor.
 * Strictly distinguishes:
 *  - Entry zone (inside the corridor, near upper/lower barrier, safe to validate a proposal)
 *  - Too close to barrier (inside, but below minimum breach buffer — skip)
 *  - Breached (at or outside high/low barrier — NEVER enter)
 */
export function evaluateBarrierEntryCondition(params: {
  spot: number;
  reference: BarrierReference | null;
  config: BarrierScalperConfig;
  recentTicks?: Tick[];
}): BarrierEvaluation {
  const { spot, reference, config, recentTicks = [] } = params;
  const approachSpeed = computeApproachSpeed(recentTicks);

  if (
    !reference ||
    !Number.isFinite(spot) ||
    spot <= 0 ||
    reference.highBarrier <= reference.lowBarrier ||
    reference.halfCorridorAbs <= 0
  ) {
    return {
      state: 'no_reference',
      direction: 'none',
      shouldAttemptEntry: false,
      isBreached: false,
      spot,
      highBarrier: reference?.highBarrier ?? null,
      lowBarrier: reference?.lowBarrier ?? null,
      distToUpperAbs: null,
      distToLowerAbs: null,
      minBarrierDistAbs: null,
      minBarrierDistPct: null,
      corridorPositionPct: null,
      approachSpeed: Math.round(approachSpeed * 100000) / 100000,
      approachSpeedRatio: 0,
      reason: 'Awaiting valid ACCU reference barrier quote from Deriv',
    };
  }

  const { highBarrier, lowBarrier, halfCorridorAbs } = reference;
  const distToUpperAbs = highBarrier - spot;
  const distToLowerAbs = spot - lowBarrier;
  const approachSpeedRatio = Math.round((approachSpeed / halfCorridorAbs) * 1000) / 1000;

  // Hard breach checks — NEVER treat a breach as an entry opportunity
  if (spot >= highBarrier) {
    return {
      state: 'breached_upper',
      direction: 'upper',
      shouldAttemptEntry: false,
      isBreached: true,
      spot,
      highBarrier,
      lowBarrier,
      distToUpperAbs: Math.round(distToUpperAbs * 100000) / 100000,
      distToLowerAbs: Math.round(distToLowerAbs * 100000) / 100000,
      minBarrierDistAbs: 0,
      minBarrierDistPct: 0,
      corridorPositionPct: 0,
      approachSpeed: Math.round(approachSpeed * 100000) / 100000,
      approachSpeedRatio,
      reason: `Upper barrier breached (${spot.toFixed(4)} >= ${highBarrier.toFixed(4)}) — skipping entry and refreshing barrier`,
    };
  }

  if (spot <= lowBarrier) {
    return {
      state: 'breached_lower',
      direction: 'lower',
      shouldAttemptEntry: false,
      isBreached: true,
      spot,
      highBarrier,
      lowBarrier,
      distToUpperAbs: Math.round(distToUpperAbs * 100000) / 100000,
      distToLowerAbs: Math.round(distToLowerAbs * 100000) / 100000,
      minBarrierDistAbs: 0,
      minBarrierDistPct: 0,
      corridorPositionPct: 0,
      approachSpeed: Math.round(approachSpeed * 100000) / 100000,
      approachSpeedRatio,
      reason: `Lower barrier breached (${spot.toFixed(4)} <= ${lowBarrier.toFixed(4)}) — skipping entry and refreshing barrier`,
    };
  }

  const closerToUpper = distToUpperAbs <= distToLowerAbs;
  const direction: BarrierDirection = closerToUpper ? 'upper' : 'lower';
  const minBarrierDistAbs = Math.min(distToUpperAbs, distToLowerAbs);
  const minBarrierDistPct = (minBarrierDistAbs / spot) * 100;
  // 0% = touching barrier, 100% = dead center of corridor
  const corridorPositionPct = Math.min(100, (minBarrierDistAbs / halfCorridorAbs) * 100);

  if (corridorPositionPct < config.minBreachBufferPct) {
    return {
      state: 'too_close_to_barrier',
      direction,
      shouldAttemptEntry: false,
      isBreached: false,
      spot,
      highBarrier,
      lowBarrier,
      distToUpperAbs: Math.round(distToUpperAbs * 100000) / 100000,
      distToLowerAbs: Math.round(distToLowerAbs * 100000) / 100000,
      minBarrierDistAbs: Math.round(minBarrierDistAbs * 100000) / 100000,
      minBarrierDistPct: Math.round(minBarrierDistPct * 10000) / 10000,
      corridorPositionPct: Math.round(corridorPositionPct * 10) / 10,
      approachSpeed: Math.round(approachSpeed * 100000) / 100000,
      approachSpeedRatio,
      reason: `Spot too close to ${direction} barrier (${corridorPositionPct.toFixed(1)}% of half-corridor < ${config.minBreachBufferPct}% safety buffer)`,
    };
  }

  if (corridorPositionPct <= config.entryZonePct) {
    return {
      state: direction === 'upper' ? 'entry_zone_upper' : 'entry_zone_lower',
      direction,
      shouldAttemptEntry: true,
      isBreached: false,
      spot,
      highBarrier,
      lowBarrier,
      distToUpperAbs: Math.round(distToUpperAbs * 100000) / 100000,
      distToLowerAbs: Math.round(distToLowerAbs * 100000) / 100000,
      minBarrierDistAbs: Math.round(minBarrierDistAbs * 100000) / 100000,
      minBarrierDistPct: Math.round(minBarrierDistPct * 10000) / 10000,
      corridorPositionPct: Math.round(corridorPositionPct * 10) / 10,
      approachSpeed: Math.round(approachSpeed * 100000) / 100000,
      approachSpeedRatio,
      reason: `Entry zone reached near ${direction} barrier (${corridorPositionPct.toFixed(1)}% from barrier; buffer >= ${config.minBreachBufferPct}%) — validating fresh proposal`,
    };
  }

  return {
    state: 'inside_neutral',
    direction,
    shouldAttemptEntry: false,
    isBreached: false,
    spot,
    highBarrier,
    lowBarrier,
    distToUpperAbs: Math.round(distToUpperAbs * 100000) / 100000,
    distToLowerAbs: Math.round(distToLowerAbs * 100000) / 100000,
    minBarrierDistAbs: Math.round(minBarrierDistAbs * 100000) / 100000,
    minBarrierDistPct: Math.round(minBarrierDistPct * 10000) / 10000,
    corridorPositionPct: Math.round(corridorPositionPct * 10) / 10,
    approachSpeed: Math.round(approachSpeed * 100000) / 100000,
    approachSpeedRatio,
    reason: `Inside neutral corridor (${corridorPositionPct.toFixed(1)}% from ${direction} barrier; waiting for <= ${config.entryZonePct}%)`,
  };
}

/**
 * Strictly validates a fresh Deriv ACCU proposal for barrier scalping before buy.
 * Ensures proposal terms are valid and neither the proposal spot nor live spot breaches the barriers.
 */
export function validateBarrierProposal(params: {
  proposal: DerivProposalData;
  symbol: string;
  growthRate: BarrierScalperConfig['growthRate'];
  requestedStake: number;
  currency: string;
  minStake: number | null;
  maxStake?: number | null;
  availableBalance: number | null;
  liveSpot?: number | null;
  strictExactStake?: boolean;
  config: BarrierScalperConfig;
}): {
  quote: AccumulatorQuote;
  valid: boolean;
  reasons: string[];
  minBarrierDistPct: number;
} {
  const quote = parseAndValidateQuote(
    params.proposal,
    params.symbol,
    params.growthRate,
    params.requestedStake,
    params.currency,
    params.minStake,
    params.availableBalance
  );

  const reasons = [...quote.validationErrors];

  if (
    params.maxStake !== null &&
    params.maxStake !== undefined &&
    params.requestedStake > params.maxStake
  ) {
    const msg = `Requested stake (${params.requestedStake}) exceeds symbol maximum stake (${params.maxStake})`;
    if (!reasons.includes(msg)) reasons.push(msg);
  }

  if (params.strictExactStake && quote.askPrice > 0 && Math.abs(quote.askPrice - params.requestedStake) > 0.009) {
    reasons.push(
      `Deriv ask price (${quote.askPrice.toFixed(2)} ${params.currency}) does not match configured exact stake (${params.requestedStake.toFixed(2)} ${params.currency})`
    );
  }

  if (quote.rawValid && quote.barrierWidth > 0) {
    const halfCorridor = quote.barrierWidth / 2;
    const spotToCheck =
      params.liveSpot !== undefined && params.liveSpot !== null && Number.isFinite(params.liveSpot)
        ? params.liveSpot
        : quote.spot;

    if (spotToCheck >= quote.highBarrier || spotToCheck <= quote.lowBarrier) {
      reasons.push(
        `Live spot (${spotToCheck.toFixed(4)}) breaches fresh proposal barriers [${quote.lowBarrier.toFixed(4)}, ${quote.highBarrier.toFixed(4)}]`
      );
    } else {
      const minDist = Math.min(quote.highBarrier - spotToCheck, spotToCheck - quote.lowBarrier);
      const bufferPct = (minDist / halfCorridor) * 100;
      if (bufferPct < params.config.minBreachBufferPct) {
        reasons.push(
          `Fresh proposal buffer too tight (${bufferPct.toFixed(1)}% < ${params.config.minBreachBufferPct}% minimum)`
        );
      }
    }
  }

  return {
    quote,
    valid: reasons.length === 0,
    reasons,
    minBarrierDistPct: quote.barrierDistancePct,
  };
}

/**
 * Simple, fast barrier-scalping exit evaluator.
 * - Uses ONLY actual Deriv sell_price/bid_price and buy_price (never assumes profit from tick moves).
 * - Requires Deriv is_valid_to_sell === true and a real sell offer before recommending SELL.
 * - Exits on positive net profit whenever target or risk-adjusted barrier conditions justify closing.
 */
export function evaluateBarrierExit(params: {
  contract: OpenContractState;
  dataQuality: DataQualityReport;
  riskConfig: RiskConfig;
  scalperConfig: BarrierScalperConfig;
  recentTicks?: Tick[];
  nowMs?: number;
}): EarlySaleDecision {
  const {
    contract,
    dataQuality,
    riskConfig,
    scalperConfig,
    recentTicks = [],
    nowMs = Date.now(),
  } = params;

  const heldSeconds = Math.max(0, (nowMs - contract.entryTime) / 1000);
  const saleValue =
    contract.bidPrice !== null && Number.isFinite(contract.bidPrice) && contract.bidPrice >= 0
      ? contract.bidPrice
      : null;
  const exitCost = Math.max(0, scalperConfig.estimatedExitCost || 0);
  const actualOfferAvailable = saleValue !== null && contract.isValidToSell && !contract.isSold;

  const netProfit =
    saleValue !== null && contract.buyPrice > 0
      ? Math.round((saleValue - contract.buyPrice - exitCost) * 100) / 100
      : Math.round((contract.profit - exitCost) * 100) / 100;
  const netProfitPct = contract.buyPrice > 0 ? netProfit / contract.buyPrice : 0;

  let upperDistPct: number | null = null;
  let lowerDistPct: number | null = null;
  let minBarrierDistPct: number | null = null;
  let corridorPositionPct: number | null = null;
  let closerToUpper = true;
  const approachSpeed = computeApproachSpeed(recentTicks);
  let approachSpeedRatio = 0;

  if (contract.highBarrier !== null && contract.lowBarrier !== null && contract.currentSpot > 0) {
    const upperDist = contract.highBarrier - contract.currentSpot;
    const lowerDist = contract.currentSpot - contract.lowBarrier;
    const halfCorridor = Math.max(0.000001, (contract.highBarrier - contract.lowBarrier) / 2);
    closerToUpper = upperDist <= lowerDist;
    upperDistPct = (upperDist / contract.currentSpot) * 100;
    lowerDistPct = (lowerDist / contract.currentSpot) * 100;
    minBarrierDistPct = Math.min(upperDistPct, lowerDistPct);
    const minDistAbs = Math.max(0.000001, Math.min(upperDist, lowerDist));
    corridorPositionPct = Math.max(0, Math.min(100, (minDistAbs / halfCorridor) * 100));
    approachSpeedRatio = approachSpeed / minDistAbs;
  }

  let adverseVelocityRatio = 0;
  if (recentTicks.length >= 4 && contract.highBarrier !== null && contract.lowBarrier !== null) {
    const tail = recentTicks.slice(-4);
    const netMove = tail[tail.length - 1].quote - tail[0].quote;
    const towardBarrier = (closerToUpper && netMove > 0) || (!closerToUpper && netMove < 0);
    if (towardBarrier) {
      const dt = Math.max(1, tail[tail.length - 1].epoch - tail[0].epoch);
      const minDistAbs = Math.max(
        0.000001,
        closerToUpper
          ? contract.highBarrier - contract.currentSpot
          : contract.currentSpot - contract.lowBarrier
      );
      adverseVelocityRatio = Math.abs(netMove) / dt / minDistAbs;
    }
  }

  const reasons: string[] = [];
  let action: EarlySaleAction = 'HOLD';
  let urgency: EarlySaleDecision['urgency'] = 'low';

  // 1. Feed disconnected / stale / abnormal jump while holding contract
  if (!dataQuality.isConnected || dataQuality.isStale || dataQuality.isAbnormal) {
    action = 'EMERGENCY_EXIT';
    urgency = 'critical';
    reasons.push(`Data feed degraded during open contract: ${dataQuality.reasons.join('; ')}`);
  }
  // 2. Hard take-profit target reached on a real sell offer
  else if (actualOfferAvailable && netProfit > 0 && netProfitPct >= riskConfig.takeProfitPct) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'high';
    reasons.push(
      `Real sell offer ${saleValue!.toFixed(2)} ${contract.currency} reaches target (+${netProfit.toFixed(2)}, ${(netProfitPct * 100).toFixed(2)}%)`
    );
  }
  // 3. Barrier breach danger — cut risk immediately if sellable
  else if (
    (minBarrierDistPct !== null && minBarrierDistPct <= 0.005) ||
    (corridorPositionPct !== null && corridorPositionPct <= 15) ||
    approachSpeedRatio >= 0.9 ||
    adverseVelocityRatio >= 0.55
  ) {
    action = 'SELL_TO_REDUCE_RISK';
    urgency = 'critical';
    reasons.push(
      `Barrier risk elevated (dist=${minBarrierDistPct?.toFixed(4) ?? '—'}%, corridor=${corridorPositionPct?.toFixed(1) ?? '—'}%, speedRatio=${approachSpeedRatio.toFixed(2)})`
    );
  }
  // 4. Max ticks or max holding time limit
  else if (
    contract.maximumTicks !== null &&
    contract.maximumTicks > 5 &&
    contract.tickPassed >= contract.maximumTicks - 2
  ) {
    action = 'CLOSE_AT_TIME_LIMIT';
    urgency = 'high';
    reasons.push(`Approaching contract max ticks (${contract.tickPassed}/${contract.maximumTicks})`);
  } else if (heldSeconds >= riskConfig.maxHoldSeconds) {
    action = 'CLOSE_AT_TIME_LIMIT';
    urgency = 'high';
    reasons.push(`Max hold time reached (${heldSeconds.toFixed(0)}s >= ${riskConfig.maxHoldSeconds}s)`);
  }
  // 5. Risk-adjusted barrier scalp exit on ANY positive net profit offer once justified
  else if (
    actualOfferAvailable &&
    netProfit > 0 &&
    netProfitPct >= scalperConfig.minScalpNetProfitPct &&
    ((corridorPositionPct !== null && corridorPositionPct <= scalperConfig.exitBarrierProximityPct) ||
      approachSpeedRatio >= 0.35 ||
      adverseVelocityRatio >= 0.25 ||
      heldSeconds >= 4)
  ) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'medium';
    reasons.push(
      `Barrier scalp exit: real offer ${saleValue!.toFixed(2)} vs buy ${contract.buyPrice.toFixed(2)} (+${netProfit.toFixed(2)}, ${(netProfitPct * 100).toFixed(2)}%)`
    );
  } else if (saleValue === null) {
    reasons.push('Holding — awaiting live Deriv sell_price/bid_price offer');
  } else if (!contract.isValidToSell) {
    reasons.push(`Holding — contract not currently sellable (offer ${saleValue.toFixed(2)})`);
  } else if (netProfit <= 0) {
    reasons.push(
      `Holding — real net profit not positive yet (sell ${saleValue.toFixed(2)} vs buy ${contract.buyPrice.toFixed(2)}, net ${netProfit.toFixed(2)})`
    );
  } else {
    reasons.push(
      `Holding — offer ${saleValue.toFixed(2)} (+${netProfit.toFixed(2)}, ${(netProfitPct * 100).toFixed(2)}%), spot safe in corridor`
    );
  }

  const shouldSell = action !== 'HOLD';
  const canSellNow = contract.isValidToSell && !contract.isSold && saleValue !== null;

  if (shouldSell && !canSellNow) {
    reasons.push('WARNING: Deriv does not report contract sellable right now — waiting for valid sell offer');
  }

  return {
    contractId: contract.contractId,
    timestamp: nowMs,
    action,
    shouldSell,
    canSellNow,
    reasons,
    urgency,
    metrics: {
      profit: netProfit,
      profitPct: Math.round(netProfitPct * 10000) / 100,
      netProfit,
      netProfitPct: Math.round(netProfitPct * 10000) / 100,
      estimatedExitCost: exitCost,
      actualOfferAvailable,
      heldSeconds: Math.round(heldSeconds * 10) / 10,
      upperDistPct: upperDistPct !== null ? Math.round(upperDistPct * 10000) / 10000 : null,
      lowerDistPct: lowerDistPct !== null ? Math.round(lowerDistPct * 10000) / 10000 : null,
      minBarrierDistPct:
        minBarrierDistPct !== null ? Math.round(minBarrierDistPct * 10000) / 10000 : null,
      approachSpeedRatio: Math.round(approachSpeedRatio * 1000) / 1000,
      remainingRewardVsRisk: null,
      saleValue,
      volatilityExpansionRatio: null,
      adverseVelocityRatio: Math.round(adverseVelocityRatio * 1000) / 1000,
    },
  };
}
