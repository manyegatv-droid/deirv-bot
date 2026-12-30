import type {
  AccumulatorQuote,
  AdaptiveRegime,
  BarrierDirection,
  BarrierMovementDirection,
  BarrierReference,
  BarrierScalperConfig,
  DataQualityReport,
  EarlySaleDecision,
  HardFilterResult,
  OpenContractState,
  RiskConfig,
  RiskSnapshot,
  StrategyDecision,
  StrategyDecisionEvent,
  StrategyIntelligenceSnapshot,
  StrategyScoreComponents,
  Tick,
  TradeRecord,
  VolatilityState,
} from '../shared/types';
import { evaluateBarrierExit } from './barrierScalper';
import { clamp, linearRegressionSlope, mean, returns, stdDev } from './indicators';

export const STRATEGY_VERSION = 'apex-accu-2.0.0';

export const ENTRY_SCORE_DISCLAIMER =
  'Entry quality score (0-100) reflects transparent alignment of six market and execution filters. It is NOT a win probability and does not guarantee profitability.';

/**
 * Transparent baseline weights (sum = 100).
 * These are starting heuristics — NOT claimed optimal — and must only be tuned
 * after sufficient out-of-sample DEMO trades pass walk-forward validation.
 */
export const DEFAULT_STRATEGY_WEIGHTS: StrategyScoreComponents = {
  barrierSafety: 26,
  volatilitySuitability: 18,
  momentumQuality: 16,
  regimeSuitability: 14,
  priceStability: 14,
  proposalQuality: 12,
};

export const DEFAULT_MIN_ENTRY_SCORE = 62;
export const MAX_PROPOSAL_AGE_MS = 5000;
export const MAX_VOLATILITY_EXPANSION_RATIO = 2.4;
export const MAX_ADVERSE_ACCEL_THRESHOLD = 0.35; // normalized by half-corridor / s^2

export interface AdaptiveRegimeResult {
  regime: AdaptiveRegime;
  autocorrelationLag1: number;
  directionalConsistency: number;
  driftPct: number;
  volatilityShort: number;
  volatilityBaseline: number;
  volatilityRatio: number;
  volatilityState: VolatilityState;
  tickVelocity: number;
  shortMomentum: number;
  acceleration: number;
  reason: string;
}

function round(val: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function computeLag1Autocorr(rets: number[]): number {
  if (rets.length < 8) return 0;
  const x = rets.slice(0, -1);
  const y = rets.slice(1);
  const mx = mean(x);
  const my = mean(y);
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom > 0 ? clamp(num / denom, -1, 1) : 0;
}

function computeVelocity(ticks: Tick[]): number {
  if (ticks.length < 2) return 0;
  const dt = Math.max(1, ticks[ticks.length - 1].epoch - ticks[0].epoch);
  let disp = 0;
  for (let i = 1; i < ticks.length; i++) {
    disp += Math.abs(ticks[i].quote - ticks[i - 1].quote);
  }
  return disp / dt;
}

function computeSignedVelocity(ticks: Tick[]): number {
  if (ticks.length < 2) return 0;
  const dt = Math.max(1, ticks[ticks.length - 1].epoch - ticks[0].epoch);
  return (ticks[ticks.length - 1].quote - ticks[0].quote) / dt;
}

/**
 * Classifies live Deriv ticks into one of three operational regimes:
 * - 'ranging': calm/balanced oscillation suited to ACCU barrier survival
 * - 'trending': persistent directional drift that consumes barrier buffer
 * - 'unstable': volatility spike, erratic jumps, or high turbulence
 */
export function classifyAdaptiveRegime(ticks: Tick[]): AdaptiveRegimeResult {
  const prices = ticks.map((t) => t.quote).filter((p) => Number.isFinite(p) && p > 0);
  if (prices.length < 10) {
    return {
      regime: 'unstable',
      autocorrelationLag1: 0,
      directionalConsistency: 0,
      driftPct: 0,
      volatilityShort: 0,
      volatilityBaseline: 0,
      volatilityRatio: 1,
      volatilityState: 'normal',
      tickVelocity: computeVelocity(ticks),
      shortMomentum: 0,
      acceleration: 0,
      reason: `Insufficient tick history (${prices.length} < 10 ticks)`,
    };
  }

  const allRets = returns(prices);
  const shortRets = allRets.slice(-12);
  const baselineRets = allRets.length > 20 ? allRets.slice(0, -12) : allRets;

  const volatilityShort = stdDev(shortRets);
  const volatilityBaseline = Math.max(stdDev(baselineRets), 1e-8);
  const volatilityRatio =
    allRets.length >= 20 ? clamp(volatilityShort / volatilityBaseline, 0.1, 10) : 1;

  let volatilityState: VolatilityState = 'normal';
  if (volatilityRatio >= MAX_VOLATILITY_EXPANSION_RATIO) volatilityState = 'spike';
  else if (volatilityRatio >= 1.35) volatilityState = 'expanding';
  else if (volatilityRatio <= 0.72) volatilityState = 'contracting';

  const autocorr = computeLag1Autocorr(allRets.slice(-30));

  const recentDeltas = shortRets.map((r) => (r > 0 ? 1 : r < 0 ? -1 : 0)).filter((d) => d !== 0);
  const upCount = recentDeltas.filter((d) => d > 0).length;
  const downCount = recentDeltas.filter((d) => d < 0).length;
  const directionalConsistency =
    recentDeltas.length > 0 ? Math.max(upCount, downCount) / recentDeltas.length : 0;

  const shortPrices = prices.slice(-15);
  const slope = linearRegressionSlope(shortPrices);
  const avgPrice = Math.max(mean(shortPrices), 1e-8);
  const driftPct = (slope * shortPrices.length / avgPrice) * 100;

  const lastWindow = ticks.slice(-4);
  const prevWindow = ticks.slice(-8, -4);
  const shortMomentum = computeSignedVelocity(lastWindow);
  const prevMomentum = prevWindow.length >= 2 ? computeSignedVelocity(prevWindow) : shortMomentum;
  const acceleration = shortMomentum - prevMomentum;
  const tickVelocity = computeVelocity(ticks.slice(-8));

  // Outlier jump check within last 12 returns
  const jumpThreshold = Math.max(volatilityBaseline * 4.2, 0.0008);
  const hasRecentSpike = shortRets.some((r) => Math.abs(r) > jumpThreshold);

  let regime: AdaptiveRegime = 'ranging';
  let reason = 'Price oscillating within normal volatility envelope.';

  if (volatilityState === 'spike' || (hasRecentSpike && volatilityRatio >= 1.6)) {
    regime = 'unstable';
    reason = hasRecentSpike
      ? `Abnormal return jump detected with volatility ratio ${volatilityRatio.toFixed(2)}x`
      : `Volatility expanding sharply (${volatilityRatio.toFixed(2)}x baseline)`;
  } else if (
    (Math.abs(driftPct) >= 0.08 && directionalConsistency >= 0.7) ||
    (autocorr >= 0.25 && directionalConsistency >= 0.65)
  ) {
    regime = 'trending';
    reason = `Directional drift (${driftPct >= 0 ? '+' : ''}${driftPct.toFixed(3)}%) with ${(directionalConsistency * 100).toFixed(0)}% consistency`;
  } else if (volatilityState === 'expanding' && directionalConsistency < 0.55) {
    regime = 'unstable';
    reason = `Choppy expansion (${volatilityRatio.toFixed(2)}x baseline, ${(directionalConsistency * 100).toFixed(0)}% directional consistency)`;
  } else {
    regime = 'ranging';
    reason = `Balanced ranging action (vol ${volatilityRatio.toFixed(2)}x baseline, autocorr ${autocorr.toFixed(2)})`;
  }

  return {
    regime,
    autocorrelationLag1: round(autocorr, 3),
    directionalConsistency: round(directionalConsistency, 3),
    driftPct: round(driftPct, 4),
    volatilityShort,
    volatilityBaseline,
    volatilityRatio: round(volatilityRatio, 2),
    volatilityState,
    tickVelocity: round(tickVelocity, 5),
    shortMomentum: round(shortMomentum, 5),
    acceleration: round(acceleration, 5),
    reason,
  };
}

export function determineMovementDirection(
  nearestBarrier: BarrierDirection,
  signedMomentum: number,
  velocityFloor: number
): BarrierMovementDirection {
  if (nearestBarrier === 'none') return 'sideways';
  if (Math.abs(signedMomentum) <= Math.max(velocityFloor, 1e-9)) return 'sideways';
  if (nearestBarrier === 'upper') {
    return signedMomentum > 0 ? 'approaching' : 'moving_away';
  }
  return signedMomentum < 0 ? 'approaching' : 'moving_away';
}

function summarizePreviousTrades(recentTrades: TradeRecord[]): StrategyIntelligenceSnapshot['previousTradeContext'] {
  const closed = recentTrades.filter((t) => t.outcome !== 'open' && t.profit !== null);
  const tail = closed.slice(0, 10);
  const wins = tail.filter((t) => (t.profit ?? 0) > 0).length;
  const losses = tail.filter((t) => (t.profit ?? 0) < 0).length;

  let consecLosses = 0;
  for (const t of closed) {
    if ((t.profit ?? 0) < 0) consecLosses += 1;
    else break;
  }

  const durations = tail
    .filter((t) => t.exitTime !== null && t.exitTime >= t.entryTime)
    .map((t) => ((t.exitTime as number) - t.entryTime) / 1000);
  const avgHoldSec = durations.length > 0 ? round(mean(durations), 1) : null;

  const latest = closed[0] ?? null;
  return {
    recentClosedCount: closed.length,
    recentWins: wins,
    recentLosses: losses,
    recentConsecutiveLosses: consecLosses,
    avgHoldSec,
    lastOutcome: latest ? latest.outcome : null,
    lastRegime: latest ? (latest.entryAdaptiveRegime ?? latest.entryEnsemble.regime) : null,
  };
}

export interface AdaptiveEntryInput {
  symbol: string;
  ticks: Tick[];
  dataQuality: DataQualityReport;
  reference: BarrierReference | null;
  scalperConfig: BarrierScalperConfig;
  riskSnapshot: RiskSnapshot;
  riskConfig: RiskConfig;
  recentTrades?: TradeRecord[];
  proposal?: AccumulatorQuote | null;
  hasOpenContract?: boolean;
  hasPendingSellOrReconciliation?: boolean;
  minEntryScore?: number;
  weights?: StrategyScoreComponents;
  decisionHistory?: StrategyDecisionEvent[];
  nowMs?: number;
}

/**
 * Evaluates live market conditions, 10 independent hard safety filters, and a
 * transparent 6-component entry quality score (0-100).
 *
 * CRITICAL SAFETY GUARANTEE:
 * A high entry score can NEVER override a failed hard safety filter.
 */
export function evaluateAdaptiveEntry(input: AdaptiveEntryInput): StrategyIntelligenceSnapshot {
  const {
    symbol,
    ticks,
    dataQuality,
    reference,
    scalperConfig,
    riskSnapshot,
    recentTrades = [],
    proposal = null,
    hasOpenContract = riskSnapshot.openContractsCount > 0,
    hasPendingSellOrReconciliation = false,
    minEntryScore = DEFAULT_MIN_ENTRY_SCORE,
    weights = DEFAULT_STRATEGY_WEIGHTS,
    decisionHistory = [],
    nowMs = Date.now(),
  } = input;

  const latestTick = ticks[ticks.length - 1] ?? null;
  const spot = latestTick?.quote ?? null;
  const regimeRes = classifyAdaptiveRegime(ticks);

  const highBarrier = proposal?.rawValid ? proposal.highBarrier : (reference?.highBarrier ?? null);
  const lowBarrier = proposal?.rawValid ? proposal.lowBarrier : (reference?.lowBarrier ?? null);
  const hasBarriers =
    highBarrier !== null && lowBarrier !== null && highBarrier > lowBarrier && spot !== null && spot > 0;
  const halfCorridorAbs = hasBarriers ? (highBarrier! - lowBarrier!) / 2 : 0;

  let distToUpperAbs: number | null = null;
  let distToLowerAbs: number | null = null;
  let minBarrierDistPct: number | null = null;
  let corridorPositionPct: number | null = null;
  let nearestBarrier: BarrierDirection = 'none';
  let isBreached = false;
  let recentApproaches = 0;
  let recentBreaches = 0;

  if (hasBarriers && spot !== null) {
    distToUpperAbs = highBarrier! - spot;
    distToLowerAbs = spot - lowBarrier!;
    isBreached = spot >= highBarrier! || spot <= lowBarrier!;
    nearestBarrier = distToUpperAbs <= distToLowerAbs ? 'upper' : 'lower';
    const minDistAbs = Math.max(0, Math.min(distToUpperAbs, distToLowerAbs));
    minBarrierDistPct = (minDistAbs / spot) * 100;
    corridorPositionPct = isBreached ? 0 : Math.min(100, (minDistAbs / halfCorridorAbs) * 100);

    for (const t of ticks.slice(-30)) {
      if (t.quote >= highBarrier! || t.quote <= lowBarrier!) {
        recentBreaches += 1;
      } else {
        const d = Math.min(highBarrier! - t.quote, t.quote - lowBarrier!);
        if ((d / halfCorridorAbs) * 100 <= scalperConfig.entryZonePct) {
          recentApproaches += 1;
        }
      }
    }
  }

  const velocityFloor = hasBarriers ? halfCorridorAbs * 0.015 : 1e-6;
  const movementDirection = determineMovementDirection(
    nearestBarrier,
    regimeRes.shortMomentum,
    velocityFloor
  );

  // Adverse acceleration toward the nearest barrier (normalized by half-corridor)
  const adverseSign = nearestBarrier === 'upper' ? 1 : nearestBarrier === 'lower' ? -1 : 0;
  const adverseAccelRatio =
    hasBarriers && adverseSign !== 0
      ? Math.max(0, (regimeRes.acceleration * adverseSign) / halfCorridorAbs)
      : 0;
  const approachSpeedRatio =
    hasBarriers ? regimeRes.tickVelocity / Math.max(halfCorridorAbs, 1e-8) : 0;

  const previousTradeContext = summarizePreviousTrades(recentTrades);

  // ---------------------------------------------------------------------------
  // 10 INDEPENDENT HARD SAFETY FILTERS (Score can NEVER override any failure)
  // ---------------------------------------------------------------------------
  const hardFilters: HardFilterResult[] = [];

  // 1. Feed health
  const feedOk =
    dataQuality.isConnected &&
    dataQuality.isHealthy &&
    !dataQuality.isStale &&
    !dataQuality.isAbnormal &&
    ticks.length >= 10;
  hardFilters.push({
    id: 'feed_health',
    label: 'Feed Health',
    passed: feedOk,
    severity: 'critical',
    reason: feedOk
      ? `Healthy live feed (${ticks.length} ticks, ${round(dataQuality.tickRatePerMin, 0)}/min)`
      : !dataQuality.isConnected
        ? 'Deriv market feed disconnected'
        : dataQuality.isStale
          ? `Feed stale (last tick ${dataQuality.lastTickAgeMs ?? '—'} ms ago)`
          : dataQuality.isAbnormal
            ? `Abnormal tick feed: ${dataQuality.reasons.join('; ')}`
            : ticks.length < 10
              ? `Insufficient tick history (${ticks.length}/10 ticks)`
              : dataQuality.reasons[0] || 'Feed unhealthy',
  });

  // 2. Barrier safety
  const barrierBufferOk =
    hasBarriers &&
    !isBreached &&
    corridorPositionPct !== null &&
    corridorPositionPct >= scalperConfig.minBreachBufferPct;
  hardFilters.push({
    id: 'barrier_safety',
    label: 'Barrier Safety Buffer',
    passed: barrierBufferOk,
    severity: 'critical',
    reason: !hasBarriers
      ? 'Awaiting valid ACCU reference barriers'
      : isBreached
        ? `Barrier breached (spot ${spot?.toFixed(4)} outside [${lowBarrier?.toFixed(4)}, ${highBarrier?.toFixed(4)}])`
        : corridorPositionPct !== null && corridorPositionPct < scalperConfig.minBreachBufferPct
          ? `Too close to ${nearestBarrier} barrier (${corridorPositionPct.toFixed(1)}% < ${scalperConfig.minBreachBufferPct}% buffer)`
          : `Safe distance from ${nearestBarrier} barrier (${corridorPositionPct?.toFixed(1)}% of half-corridor)`,
  });

  // 3. Excessive volatility
  const volOk = regimeRes.volatilityState !== 'spike' && regimeRes.volatilityRatio <= MAX_VOLATILITY_EXPANSION_RATIO;
  hardFilters.push({
    id: 'volatility_limit',
    label: 'Volatility Spike Limit',
    passed: volOk,
    severity: 'critical',
    reason: volOk
      ? `Volatility within guard (${regimeRes.volatilityRatio.toFixed(2)}x baseline, ${regimeRes.volatilityState})`
      : `Excessive volatility spike (${regimeRes.volatilityRatio.toFixed(2)}x > ${MAX_VOLATILITY_EXPANSION_RATIO}x limit)`,
  });

  // 4. Dangerous acceleration toward a barrier
  const accelOk =
    adverseAccelRatio < MAX_ADVERSE_ACCEL_THRESHOLD &&
    !(movementDirection === 'approaching' && approachSpeedRatio >= 0.85);
  hardFilters.push({
    id: 'adverse_acceleration',
    label: 'Barrier Acceleration Guard',
    passed: accelOk,
    severity: 'critical',
    reason: accelOk
      ? `No dangerous acceleration toward ${nearestBarrier} barrier`
      : `Dangerous speed/acceleration toward ${nearestBarrier} barrier (accel=${adverseAccelRatio.toFixed(2)}, speed=${approachSpeedRatio.toFixed(2)}x)`,
  });

  // 5. Conflicting market signals
  const conflictingSignals =
    (regimeRes.regime === 'unstable' && movementDirection === 'approaching') ||
    (regimeRes.regime === 'trending' &&
      movementDirection === 'approaching' &&
      corridorPositionPct !== null &&
      corridorPositionPct < scalperConfig.entryZonePct * 0.85 &&
      regimeRes.directionalConsistency >= 0.78);
  hardFilters.push({
    id: 'conflicting_signals',
    label: 'Signal Coherence',
    passed: !conflictingSignals,
    severity: 'critical',
    reason: !conflictingSignals
      ? `Market signals coherent (${regimeRes.regime}, ${movementDirection.replaceAll('_', ' ')})`
      : `Conflicting signals: ${regimeRes.regime} regime while price accelerates toward ${nearestBarrier} barrier`,
  });

  // 6. Proposal validity & freshness (only strictly enforced when proposal object supplied)
  let proposalOk = true;
  let proposalReason = 'No active proposal yet (evaluated on reference barrier)';
  if (proposal) {
    const ageMs = Math.max(0, nowMs - proposal.receivedAt);
    if (!proposal.rawValid) {
      proposalOk = false;
      proposalReason = `Invalid proposal: ${proposal.validationErrors.join('; ') || 'failed validation'}`;
    } else if (ageMs > MAX_PROPOSAL_AGE_MS) {
      proposalOk = false;
      proposalReason = `Stale proposal (${(ageMs / 1000).toFixed(1)}s > ${MAX_PROPOSAL_AGE_MS / 1000}s max)`;
    } else if (spot !== null && (spot >= proposal.highBarrier || spot <= proposal.lowBarrier)) {
      proposalOk = false;
      proposalReason = `Live spot (${spot.toFixed(4)}) breached fresh proposal barriers`;
    } else {
      proposalReason = `Fresh valid proposal (${ageMs}ms old, barrier ${proposal.barrierDistancePct.toFixed(4)}%)`;
    }
  }
  hardFilters.push({
    id: 'proposal_validity',
    label: 'Proposal Validity',
    passed: proposalOk,
    severity: 'critical',
    reason: proposalReason,
  });

  // 7. Contract economics
  let econOk = true;
  let econReason = 'Contract terms within acceptable limits';
  if (proposal && proposal.rawValid) {
    const maxTicksBad = proposal.maximumTicks !== null && proposal.maximumTicks < 5;
    const widthBad = proposal.barrierWidth <= 0 || proposal.barrierDistancePct <= 0;
    const stakeBad =
      riskSnapshot.accountBalance > 0 && proposal.askPrice > riskSnapshot.accountBalance * 0.05;
    if (widthBad) {
      econOk = false;
      econReason = 'Unacceptable contract corridor width (<= 0)';
    } else if (maxTicksBad) {
      econOk = false;
      econReason = `Contract max ticks too short (${proposal.maximumTicks} < 5)`;
    } else if (stakeBad) {
      econOk = false;
      econReason = `Ask price (${proposal.askPrice.toFixed(2)}) exceeds conservative 5% balance cap`;
    } else {
      econReason = `Ask ${proposal.askPrice.toFixed(2)} ${proposal.currency}, corridor ${proposal.barrierDistancePct.toFixed(4)}%, max ${proposal.maximumTicks ?? '—'} ticks`;
    }
  } else if (reference && reference.barrierDistancePct <= 0) {
    econOk = false;
    econReason = 'Reference barrier corridor width invalid';
  }
  hardFilters.push({
    id: 'contract_economics',
    label: 'Contract Economics',
    passed: econOk,
    severity: 'critical',
    reason: econReason,
  });

  // 8. Position limit (max 1 open contract)
  hardFilters.push({
    id: 'position_limit',
    label: 'One-Position Limit',
    passed: !hasOpenContract,
    severity: 'critical',
    reason: !hasOpenContract
      ? 'Flat (0/1 open contracts)'
      : 'Open contract already active (max 1 position limit)',
  });

  // 9. Daily/weekly/loss-streak risk limits
  const riskBlocks = riskSnapshot.activeBlocks.filter(
    (b) => !/open contract|already open|execution uncertain/i.test(b)
  );
  const riskLimitsOk =
    !riskSnapshot.emergencyShutdown && riskBlocks.length === 0;
  hardFilters.push({
    id: 'risk_limits',
    label: 'Account Risk Limits',
    passed: riskLimitsOk,
    severity: 'critical',
    reason: riskSnapshot.emergencyShutdown
      ? `Emergency stop active: ${riskSnapshot.shutdownReason || 'operator halt'}`
      : riskBlocks.length > 0
        ? riskBlocks.join('; ')
        : `Within daily (${riskSnapshot.dailyPnlPct.toFixed(2)}%), weekly (${riskSnapshot.weeklyPnlPct.toFixed(2)}%), and loss-streak limits`,
  });

  // 10. Unresolved sell / reconciliation health
  const reconOk = !hasPendingSellOrReconciliation && !riskSnapshot.executionUncertain;
  hardFilters.push({
    id: 'reconciliation_health',
    label: 'Reconciliation Health',
    passed: reconOk,
    severity: 'critical',
    reason: reconOk
      ? 'No unresolved sell or reconciliation operations'
      : riskSnapshot.executionUncertain
        ? `Execution uncertainty halt: ${riskSnapshot.uncertaintyReason || 'reconciliation required'}`
        : 'Pending sell or unresolved contract reconciliation blocks new entries',
  });

  const hardRejections = hardFilters.filter((f) => !f.passed);

  // ---------------------------------------------------------------------------
  // 6 TRANSPARENT COMPONENT SCORES (0..100 each)
  // ---------------------------------------------------------------------------
  const barrierSafety = !hasBarriers || isBreached
    ? 0
    : round(
        clamp(
          ((corridorPositionPct ?? 0) - scalperConfig.minBreachBufferPct) /
            Math.max(10, 85 - scalperConfig.minBreachBufferPct) *
            85 +
            (movementDirection === 'moving_away' ? 15 : movementDirection === 'sideways' ? 8 : 0) -
            Math.min(25, recentBreaches * 6),
          0,
          100
        ),
        1
      );

  const momentumQuality = round(
    clamp(
      (movementDirection === 'moving_away'
        ? 86
        : movementDirection === 'sideways'
          ? 70
          : 42) -
        Math.min(40, adverseAccelRatio * 80) -
        Math.min(20, approachSpeedRatio * 18),
      0,
      100
    ),
    1
  );

  const volatilitySuitability = round(
    clamp(
      regimeRes.volatilityState === 'contracting'
        ? 92
        : regimeRes.volatilityState === 'normal'
          ? 78
          : regimeRes.volatilityState === 'expanding'
            ? 44
            : 10,
      0,
      100
    ),
    1
  );

  const regimeSuitability = round(
    clamp(
      regimeRes.regime === 'ranging'
        ? 88
        : regimeRes.regime === 'trending'
          ? movementDirection === 'moving_away'
            ? 62
            : 34
          : 15,
      0,
      100
    ),
    1
  );

  const stabilityPenalty =
    dataQuality.abnormalJumpCount * 15 +
    (dataQuality.isDelayed ? 20 : 0) +
    Math.min(20, recentBreaches * 5);
  const priceStability = round(
    clamp(
      (feedOk ? 90 : 30) - stabilityPenalty - Math.max(0, (regimeRes.volatilityRatio - 1) * 18),
      0,
      100
    ),
    1
  );

  let proposalQuality = 55; // neutral baseline when evaluating reference quote only
  if (proposal) {
    if (!proposal.rawValid) {
      proposalQuality = 0;
    } else {
      const ageMs = Math.max(0, nowMs - proposal.receivedAt);
      const freshnessScore = clamp(100 - (ageMs / MAX_PROPOSAL_AGE_MS) * 60, 0, 100);
      const tickDepthScore =
        proposal.maximumTicks === null ? 75 : clamp((proposal.maximumTicks / 25) * 100, 30, 100);
      proposalQuality = round(freshnessScore * 0.65 + tickDepthScore * 0.35, 1);
    }
  } else if (reference) {
    const refAgeMs = Math.max(0, nowMs - reference.fetchedAt);
    proposalQuality = round(
      clamp(85 - (refAgeMs / Math.max(1000, scalperConfig.referenceRefreshMs)) * 35, 25, 85),
      1
    );
  } else {
    proposalQuality = 20;
  }

  const components: StrategyScoreComponents = {
    barrierSafety,
    momentumQuality,
    volatilitySuitability,
    regimeSuitability,
    priceStability,
    proposalQuality,
  };

  const totalWeight =
    weights.barrierSafety +
    weights.volatilitySuitability +
    weights.momentumQuality +
    weights.regimeSuitability +
    weights.priceStability +
    weights.proposalQuality || 100;

  const entryScore = round(
    (components.barrierSafety * weights.barrierSafety +
      components.volatilitySuitability * weights.volatilitySuitability +
      components.momentumQuality * weights.momentumQuality +
      components.regimeSuitability * weights.regimeSuitability +
      components.priceStability * weights.priceStability +
      components.proposalQuality * weights.proposalQuality) /
      totalWeight,
    1
  );

  const inEntryZone =
    hasBarriers &&
    !isBreached &&
    corridorPositionPct !== null &&
    corridorPositionPct >= scalperConfig.minBreachBufferPct &&
    corridorPositionPct <= scalperConfig.entryZonePct;

  let decision: StrategyDecision = 'WAIT';
  const reasons: string[] = [];

  if (hardRejections.length > 0) {
    decision = 'REJECTED';
    for (const rej of hardRejections) {
      reasons.push(`BLOCK [${rej.label}]: ${rej.reason}`);
    }
  } else if (!inEntryZone) {
    decision = 'WAIT';
    reasons.push(
      `Waiting for barrier entry zone (current ${corridorPositionPct?.toFixed(1) ?? '—'}% vs <= ${scalperConfig.entryZonePct}% target; score ${entryScore.toFixed(1)}/100).`
    );
  } else if (entryScore < minEntryScore) {
    decision = 'WAIT';
    reasons.push(
      `Entry zone reached near ${nearestBarrier} barrier, but entry quality score ${entryScore.toFixed(1)}/100 is below threshold ${minEntryScore}.`
    );
  } else {
    decision = 'BUY_CANDIDATE';
    reasons.push(
      `All 10 hard safety filters passed in ${nearestBarrier} entry zone (${corridorPositionPct?.toFixed(1)}% buffer, ${regimeRes.regime} regime, ${movementDirection.replaceAll('_', ' ')}). Score ${entryScore.toFixed(1)}/100.`
    );
  }

  return {
    strategyVersion: STRATEGY_VERSION,
    evaluatedAt: nowMs,
    symbol,
    decision,
    entryScore,
    minEntryScore,
    scoreDisclaimer: ENTRY_SCORE_DISCLAIMER,
    weights: { ...weights },
    components,
    adaptiveRegime: regimeRes.regime,
    regimeDetails: {
      autocorrelationLag1: regimeRes.autocorrelationLag1,
      directionalConsistency: regimeRes.directionalConsistency,
      driftPct: regimeRes.driftPct,
      reason: regimeRes.reason,
    },
    momentum: {
      shortMomentum: regimeRes.shortMomentum,
      acceleration: regimeRes.acceleration,
      tickVelocity: regimeRes.tickVelocity,
      directionalConsistency: regimeRes.directionalConsistency,
      movementDirection,
    },
    volatility: {
      shortTerm: regimeRes.volatilityShort,
      baseline: regimeRes.volatilityBaseline,
      expansionRatio: regimeRes.volatilityRatio,
      state: regimeRes.volatilityState,
    },
    barriers: {
      spot,
      highBarrier,
      lowBarrier,
      distToUpperAbs: distToUpperAbs !== null ? round(distToUpperAbs, 5) : null,
      distToLowerAbs: distToLowerAbs !== null ? round(distToLowerAbs, 5) : null,
      minBarrierDistPct: minBarrierDistPct !== null ? round(minBarrierDistPct, 4) : null,
      corridorPositionPct: corridorPositionPct !== null ? round(corridorPositionPct, 1) : null,
      nearestBarrier,
      recentApproaches,
      recentBreaches,
    },
    previousTradeContext,
    hardFilters,
    hardRejections,
    reasons,
    decisionHistory,
  };
}

/**
 * Adaptive early-sale intelligence wrapping evaluateBarrierExit.
 * Enriches decisions with real-time volatility expansion and barrier approach direction,
 * and locks positive profit earlier when volatility expands sharply while approaching a barrier.
 *
 * Strictly preserves:
 * - Real Deriv sell_price/bid_price vs buy_price (never assumes profit)
 * - isValidToSell === true required before submitting a sale
 */
export function evaluateAdaptiveExit(params: {
  contract: OpenContractState;
  dataQuality: DataQualityReport;
  riskConfig: RiskConfig;
  scalperConfig: BarrierScalperConfig;
  recentTicks?: Tick[];
  nowMs?: number;
}): EarlySaleDecision {
  const base = evaluateBarrierExit(params);
  const ticks = params.recentTicks ?? [];
  const regimeRes = classifyAdaptiveRegime(ticks);

  let nearestBarrier: BarrierDirection = 'none';
  if (
    params.contract.highBarrier !== null &&
    params.contract.lowBarrier !== null &&
    params.contract.currentSpot > 0
  ) {
    const up = params.contract.highBarrier - params.contract.currentSpot;
    const dn = params.contract.currentSpot - params.contract.lowBarrier;
    nearestBarrier = up <= dn ? 'upper' : 'lower';
  }
  const halfCorridor =
    params.contract.highBarrier !== null && params.contract.lowBarrier !== null
      ? Math.max(1e-6, (params.contract.highBarrier - params.contract.lowBarrier) / 2)
      : 1e-6;
  const approachDirection = determineMovementDirection(
    nearestBarrier,
    regimeRes.shortMomentum,
    halfCorridor * 0.015
  );

  // If holding a real sellable positive profit and volatility expands sharply while approaching a barrier, lock profit in.
  const actualOffer = Boolean(base.metrics.actualOfferAvailable);
  const netProfit = base.metrics.netProfit ?? base.metrics.profit;
  if (
    base.action === 'HOLD' &&
    actualOffer &&
    netProfit > 0 &&
    regimeRes.volatilityRatio >= 1.55 &&
    approachDirection === 'approaching'
  ) {
    return {
      ...base,
      action: 'SELL_FOR_PROFIT',
      shouldSell: true,
      urgency: 'high',
      reasons: [
        `Volatility expanding (${regimeRes.volatilityRatio.toFixed(2)}x) while approaching ${nearestBarrier} barrier — locking real profit +${netProfit.toFixed(2)} ${params.contract.currency}`,
      ],
      metrics: {
        ...base.metrics,
        volatilityExpansionRatio: regimeRes.volatilityRatio,
        approachDirection,
      },
    };
  }

  return {
    ...base,
    metrics: {
      ...base.metrics,
      volatilityExpansionRatio: regimeRes.volatilityRatio,
      approachDirection,
    },
  };
}
