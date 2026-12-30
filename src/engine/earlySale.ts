import type {
  DataQualityReport,
  EarlySaleAction,
  EarlySaleDecision,
  EnsembleDecision,
  OpenContractState,
  RiskConfig,
  Tick,
} from '../shared/types';
import { returns, stdDev } from './indicators';

/**
 * Adaptive, capital-preservation-first early-sale engine for open Accumulator contracts.
 * Evaluates:
 * - Current sale value (bidPrice) vs initial stake and potential full-stake loss
 * - Barrier proximity & speed of approach
 * - Directional tick momentum / reversals pushing toward the closer barrier
 * - Volatility expansion relative to entry baseline
 * - Entry signal validity & market regime shifts
 * - Remaining duration / max ticks opportunity
 *
 * Never assumes early selling is available or profitable.
 */
export function evaluateEarlySale(params: {
  contract: OpenContractState;
  ensemble: EnsembleDecision | null;
  dataQuality: DataQualityReport;
  barrierApproachSpeed: number; // abs price units / sec
  riskConfig: RiskConfig;
  recentTicks?: Tick[];
  estimatedExitCost?: number;
  nowMs?: number;
}): EarlySaleDecision {
  const {
    contract,
    ensemble,
    dataQuality,
    barrierApproachSpeed,
    riskConfig,
    recentTicks = [],
    estimatedExitCost = 0,
    nowMs = Date.now(),
  } = params;

  const heldSeconds = Math.max(0, (nowMs - contract.entryTime) / 1000);
  const saleValue =
    contract.bidPrice !== null && Number.isFinite(contract.bidPrice) && contract.bidPrice >= 0
      ? contract.bidPrice
      : null;
  const actualOfferAvailable = saleValue !== null && contract.isValidToSell && !contract.isSold;
  const exitCost = Math.max(0, Number.isFinite(estimatedExitCost) ? estimatedExitCost : 0);
  const netProfit =
    saleValue !== null && contract.buyPrice > 0
      ? Math.round((saleValue - contract.buyPrice - exitCost) * 100) / 100
      : Math.round((contract.profit - exitCost) * 100) / 100;
  const effectiveProfit = netProfit;
  const profitPct = contract.buyPrice > 0 ? netProfit / contract.buyPrice : 0;

  let upperDistPct: number | null = null;
  let lowerDistPct: number | null = null;
  let minBarrierDistPct: number | null = null;
  let approachSpeedRatio = 0;
  let closerToUpper = true;

  if (
    contract.highBarrier !== null &&
    contract.lowBarrier !== null &&
    contract.currentSpot > 0
  ) {
    const upperDist = contract.highBarrier - contract.currentSpot;
    const lowerDist = contract.currentSpot - contract.lowBarrier;
    closerToUpper = upperDist <= lowerDist;
    upperDistPct = (upperDist / contract.currentSpot) * 100;
    lowerDistPct = (lowerDist / contract.currentSpot) * 100;
    minBarrierDistPct = Math.min(upperDistPct, lowerDistPct);

    const minDistAbs = Math.max(0.000001, Math.min(upperDist, lowerDist));
    approachSpeedRatio = barrierApproachSpeed / minDistAbs;
  }

  // Compute adverse tick velocity (directed movement toward the closer barrier)
  let adverseVelocityRatio = 0;
  if (recentTicks.length >= 4 && contract.highBarrier !== null && contract.lowBarrier !== null) {
    const tail = recentTicks.slice(-4);
    const netMove = tail[tail.length - 1].quote - tail[0].quote;
    const movingTowardCloserBarrier = (closerToUpper && netMove > 0) || (!closerToUpper && netMove < 0);
    if (movingTowardCloserBarrier) {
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

  // Compute short-term volatility expansion relative to entry baseline
  let volatilityExpansionRatio: number | null = null;
  if (contract.entryVolatility !== null && contract.entryVolatility > 0 && recentTicks.length >= 12) {
    const currentVol = stdDev(returns(recentTicks.slice(-20).map((t) => t.quote)));
    volatilityExpansionRatio = currentVol / contract.entryVolatility;
  }

  const targetProfitAmt = contract.buyPrice * riskConfig.takeProfitPct;
  const remainingReward = Math.max(0, targetProfitAmt - effectiveProfit);
  const currentValueAtRisk = saleValue !== null ? Math.max(saleValue, contract.buyPrice) : contract.buyPrice + Math.max(0, effectiveProfit);
  const remainingRewardVsRisk =
    currentValueAtRisk > 0 ? remainingReward / currentValueAtRisk : null;

  const reasons: string[] = [];
  let action: EarlySaleAction = 'HOLD';
  let urgency: EarlySaleDecision['urgency'] = 'low';

  // 1. Emergency exit: market data degraded/disconnected or volatile_spike regime
  if (!dataQuality.isConnected || dataQuality.isStale || dataQuality.isAbnormal) {
    action = 'EMERGENCY_EXIT';
    urgency = 'critical';
    reasons.push(`Data feed degraded during open contract: ${dataQuality.reasons.join('; ')}`);
  } else if (ensemble?.regime === 'volatile_spike') {
    action = 'EMERGENCY_EXIT';
    urgency = 'critical';
    reasons.push('Volatile spike regime detected while holding open Accumulator');
  }
  // 2. Profit target hit — ONLY when Deriv actually offers a sell price achieving net profit target
  else if (
    actualOfferAvailable &&
    netProfit > 0 &&
    profitPct >= riskConfig.takeProfitPct
  ) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'high';
    reasons.push(
      `Real sell offer ${saleValue!.toFixed(2)} ${contract.currency} reaches net target (+${netProfit.toFixed(2)}, ${(profitPct * 100).toFixed(2)}% >= ${(riskConfig.takeProfitPct * 100).toFixed(2)}%) — securing gain`
    );
  }
  // 3. Barrier proximity & fast approach speed
  else if (minBarrierDistPct !== null && (minBarrierDistPct <= 0.005 || approachSpeedRatio >= 0.9)) {
    action = 'SELL_TO_REDUCE_RISK';
    urgency = 'critical';
    reasons.push(
      `Price dangerously close to barrier (dist=${minBarrierDistPct.toFixed(4)}%, speedRatio=${approachSpeedRatio.toFixed(2)})`
    );
  }
  // 4. Strong adverse tick momentum accelerating toward nearest barrier
  else if (adverseVelocityRatio >= 0.55) {
    action = 'SELL_TO_REDUCE_RISK';
    urgency = 'high';
    reasons.push(
      `Adverse tick momentum accelerating toward ${closerToUpper ? 'upper' : 'lower'} barrier (ratio=${adverseVelocityRatio.toFixed(2)})`
    );
  }
  // 5. Volatility expansion significantly above entry conditions
  else if (volatilityExpansionRatio !== null && volatilityExpansionRatio >= 1.85) {
    action = 'SELL_TO_REDUCE_RISK';
    urgency = 'high';
    reasons.push(
      `Short-term volatility expanded ${volatilityExpansionRatio.toFixed(2)}x above entry baseline — exiting to protect capital`
    );
  }
  // 6. Approaching max ticks / remaining opportunity exhausted
  else if (
    contract.maximumTicks !== null &&
    contract.maximumTicks > 5 &&
    contract.tickPassed >= contract.maximumTicks - 2
  ) {
    action = 'CLOSE_AT_TIME_LIMIT';
    urgency = 'high';
    reasons.push(
      `Approaching contract max ticks (${contract.tickPassed}/${contract.maximumTicks})`
    );
  }
  // 7. Max holding time limit
  else if (heldSeconds >= riskConfig.maxHoldSeconds) {
    action = 'CLOSE_AT_TIME_LIMIT';
    urgency = 'high';
    reasons.push(
      `Max holding time reached (${heldSeconds.toFixed(0)}s >= ${riskConfig.maxHoldSeconds}s)`
    );
  }
  // 8. Original entry signal invalidated
  else if (
    ensemble &&
    (ensemble.blockingStrategies.length > 0 || ensemble.score < contract.entryEnsembleScore - 22)
  ) {
    action = 'SELL_SIGNAL_INVALIDATED';
    urgency = 'medium';
    reasons.push(
      ensemble.blockingStrategies.length > 0
        ? `Blocking strategy triggered: ${ensemble.blockingStrategies.join(', ')}`
        : `Ensemble score deteriorated (${ensemble.score} vs entry ${contract.entryEnsembleScore})`
    );
  }
  // 9. Lock in modest REAL offered gain when remaining reward vs full risk becomes poor
  else if (
    actualOfferAvailable &&
    netProfit > 0 &&
    profitPct >= riskConfig.takeProfitPct * 0.65 &&
    (approachSpeedRatio >= 0.5 ||
      adverseVelocityRatio >= 0.25 ||
      (volatilityExpansionRatio !== null && volatilityExpansionRatio >= 1.35) ||
      (remainingRewardVsRisk !== null && remainingRewardVsRisk < 0.04))
  ) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'medium';
    reasons.push(
      `Locking in real offered gain (+${netProfit.toFixed(2)}, ${(profitPct * 100).toFixed(2)}%) as remaining reward/risk tightened`
    );
  }
  // 10. Adaptive small-profit scalp capture when a real positive offer exists and market conditions soften
  else if (
    actualOfferAvailable &&
    netProfit > 0 &&
    profitPct >= Math.min(riskConfig.takeProfitPct * 0.5, 0.06) &&
    ((approachSpeedRatio >= 0.4 || adverseVelocityRatio >= 0.25) ||
      (volatilityExpansionRatio !== null && volatilityExpansionRatio >= 1.35))
  ) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'medium';
    reasons.push(
      `Scalp exit on real offer ${saleValue!.toFixed(2)} (+${netProfit.toFixed(2)}, ${(profitPct * 100).toFixed(2)}%) as barrier risk rose`
    );
  }
  // 11. Small-profit capture when held past initial ticks and entry ensemble alignment softens
  else if (
    actualOfferAvailable &&
    netProfit > 0 &&
    profitPct >= 0.04 &&
    contract.tickPassed >= 4 &&
    heldSeconds >= 10 &&
    ensemble !== null &&
    ensemble.score < contract.entryEnsembleScore - 10
  ) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'medium';
    reasons.push(
      `Scalp exit securing real offered gain (+${netProfit.toFixed(2)}, ${(profitPct * 100).toFixed(2)}%) as ensemble score eased (${ensemble.score.toFixed(1)} vs ${contract.entryEnsembleScore.toFixed(1)})`
    );
  } else {
    reasons.push(
      saleValue === null
        ? 'Contract open — awaiting live Deriv sell offer within safe barrier corridor'
        : 'Contract remains within safe barrier corridor and risk bounds — holding'
    );
  }

  const shouldSell = action !== 'HOLD';
  const canSellNow = contract.isValidToSell && !contract.isSold;

  if (shouldSell && !canSellNow) {
    reasons.push('WARNING: Contract currently reports selling unavailable — emergency monitoring active');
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
      profit: effectiveProfit,
      profitPct: Math.round(profitPct * 10000) / 100,
      netProfit,
      netProfitPct: Math.round(profitPct * 10000) / 100,
      estimatedExitCost: exitCost,
      actualOfferAvailable,
      heldSeconds: Math.round(heldSeconds * 10) / 10,
      upperDistPct: upperDistPct !== null ? Math.round(upperDistPct * 10000) / 10000 : null,
      lowerDistPct: lowerDistPct !== null ? Math.round(lowerDistPct * 10000) / 10000 : null,
      minBarrierDistPct:
        minBarrierDistPct !== null ? Math.round(minBarrierDistPct * 10000) / 10000 : null,
      approachSpeedRatio: Math.round(approachSpeedRatio * 1000) / 1000,
      remainingRewardVsRisk:
        remainingRewardVsRisk !== null ? Math.round(remainingRewardVsRisk * 10000) / 10000 : null,
      saleValue,
      volatilityExpansionRatio:
        volatilityExpansionRatio !== null ? Math.round(volatilityExpansionRatio * 100) / 100 : null,
      adverseVelocityRatio: Math.round(adverseVelocityRatio * 1000) / 1000,
    },
  };
}
