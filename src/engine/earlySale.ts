import type {
  DataQualityReport,
  EarlySaleAction,
  EarlySaleDecision,
  EnsembleDecision,
  OpenContractState,
  RiskConfig,
} from '../shared/types';

/**
 * Intelligent early-sale engine for open Accumulator contracts.
 * Evaluates PnL, barrier proximity, approach speed, volatility/momentum degradation,
 * entry signal validity, remaining reward-vs-risk, and max hold time.
 */
export function evaluateEarlySale(params: {
  contract: OpenContractState;
  ensemble: EnsembleDecision | null;
  dataQuality: DataQualityReport;
  barrierApproachSpeed: number; // abs price units / sec
  riskConfig: RiskConfig;
  nowMs?: number;
}): EarlySaleDecision {
  const {
    contract,
    ensemble,
    dataQuality,
    barrierApproachSpeed,
    riskConfig,
    nowMs = Date.now(),
  } = params;

  const heldSeconds = Math.max(0, (nowMs - contract.entryTime) / 1000);
  const profit = contract.profit;
  const profitPct = contract.buyPrice > 0 ? profit / contract.buyPrice : 0;

  let upperDistPct: number | null = null;
  let lowerDistPct: number | null = null;
  let minBarrierDistPct: number | null = null;
  let approachSpeedRatio = 0;

  if (
    contract.highBarrier !== null &&
    contract.lowBarrier !== null &&
    contract.currentSpot > 0
  ) {
    const upperDist = contract.highBarrier - contract.currentSpot;
    const lowerDist = contract.currentSpot - contract.lowBarrier;
    upperDistPct = (upperDist / contract.currentSpot) * 100;
    lowerDistPct = (lowerDist / contract.currentSpot) * 100;
    minBarrierDistPct = Math.min(upperDistPct, lowerDistPct);

    const minDistAbs = Math.max(0.000001, Math.min(upperDist, lowerDist));
    approachSpeedRatio = barrierApproachSpeed / minDistAbs;
  }

  const targetProfitAmt = contract.buyPrice * riskConfig.takeProfitPct;
  const remainingReward = Math.max(0, targetProfitAmt - profit);
  const currentValueAtRisk = contract.buyPrice + Math.max(0, profit);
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
  // 2. Profit target hit (conservative early exit)
  else if (profitPct >= riskConfig.takeProfitPct) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'high';
    reasons.push(
      `Profit target reached (${(profitPct * 100).toFixed(2)}% >= ${(riskConfig.takeProfitPct * 100).toFixed(2)}%)`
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
  // 4. Max holding time limit
  else if (heldSeconds >= riskConfig.maxHoldSeconds) {
    action = 'CLOSE_AT_TIME_LIMIT';
    urgency = 'high';
    reasons.push(
      `Max holding time reached (${heldSeconds.toFixed(0)}s >= ${riskConfig.maxHoldSeconds}s)`
    );
  }
  // 5. Original entry signal invalidated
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
  // 6. Lock in modest gain when remaining reward vs full risk becomes poor
  else if (
    profitPct >= riskConfig.takeProfitPct * 0.65 &&
    (approachSpeedRatio >= 0.55 || (remainingRewardVsRisk !== null && remainingRewardVsRisk < 0.03))
  ) {
    action = 'SELL_FOR_PROFIT';
    urgency = 'medium';
    reasons.push(
      `Locking in ${(profitPct * 100).toFixed(2)}% gain as remaining reward/risk tightened`
    );
  } else {
    reasons.push('Contract remains within safe barrier corridor and risk bounds');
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
      profit,
      profitPct: Math.round(profitPct * 10000) / 100,
      heldSeconds: Math.round(heldSeconds * 10) / 10,
      upperDistPct: upperDistPct !== null ? Math.round(upperDistPct * 10000) / 10000 : null,
      lowerDistPct: lowerDistPct !== null ? Math.round(lowerDistPct * 10000) / 10000 : null,
      minBarrierDistPct:
        minBarrierDistPct !== null ? Math.round(minBarrierDistPct * 10000) / 10000 : null,
      approachSpeedRatio: Math.round(approachSpeedRatio * 1000) / 1000,
      remainingRewardVsRisk:
        remainingRewardVsRisk !== null ? Math.round(remainingRewardVsRisk * 10000) / 10000 : null,
    },
  };
}
