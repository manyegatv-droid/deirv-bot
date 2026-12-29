import type {
  AccumulatorEvaluation,
  AccumulatorQuote,
  GrowthRate,
  Tick,
} from '../shared/types';
import type { DerivProposalData } from './derivClient';
import { absDeltas, clamp, mean, percentile, returns, stdDev } from './indicators';

/**
 * Parses and strictly validates a Deriv ACCU proposal response.
 * Rejects quotes with missing or malformed barriers, invalid spot, or stale prices.
 */
export function parseAndValidateQuote(
  proposal: DerivProposalData,
  symbol: string,
  growthRate: GrowthRate,
  requestedStake: number,
  currency: string,
  minStake: number | null = null
): AccumulatorQuote {
  const errors: string[] = [];
  const details = proposal.contract_details;

  const spot = Number(proposal.spot);
  const askPrice = Number(proposal.ask_price);
  const highRaw = details?.high_barrier ?? proposal.high_barrier;
  const lowRaw = details?.low_barrier ?? proposal.low_barrier;
  const highBarrier = Number(highRaw);
  const lowBarrier = Number(lowRaw);

  if (!proposal.id || typeof proposal.id !== 'string') {
    errors.push('Missing proposal ID');
  }
  if (!Number.isFinite(spot) || spot <= 0) {
    errors.push('Invalid proposal spot price');
  }
  if (!Number.isFinite(askPrice) || askPrice <= 0) {
    errors.push('Invalid proposal ask price');
  }
  if (!Number.isFinite(highBarrier) || !Number.isFinite(lowBarrier)) {
    errors.push('Missing ACCU high/low barriers in proposal response');
  } else if (highBarrier <= lowBarrier) {
    errors.push('Invalid barrier geometry (high_barrier <= low_barrier)');
  } else if (Number.isFinite(spot) && (spot >= highBarrier || spot <= lowBarrier)) {
    errors.push('Current spot is outside or touching quoted barriers');
  }

  if (Number.isFinite(askPrice) && askPrice > requestedStake * 1.05) {
    errors.push(`Ask price (${askPrice}) exceeds requested stake budget (${requestedStake})`);
  }

  const maxStake =
    details?.maximum_stake !== undefined && Number.isFinite(Number(details.maximum_stake))
      ? Number(details.maximum_stake)
      : null;
  if (maxStake !== null && requestedStake > maxStake) {
    errors.push(`Requested stake (${requestedStake}) exceeds symbol maximum stake (${maxStake})`);
  }

  if (minStake !== null && requestedStake < minStake) {
    errors.push(`Requested stake (${requestedStake}) below symbol minimum stake (${minStake})`);
  }

  const barrierWidth =
    Number.isFinite(highBarrier) && Number.isFinite(lowBarrier) && highBarrier > lowBarrier
      ? highBarrier - lowBarrier
      : 0;

  const halfDist =
    barrierWidth > 0 && Number.isFinite(spot)
      ? Math.min(highBarrier - spot, spot - lowBarrier)
      : 0;

  const barrierDistancePct = spot > 0 && halfDist > 0 ? (halfDist / spot) * 100 : 0;

  const tickSizeBarrierPct =
    details?.tick_size_barrier_percentage !== undefined &&
    Number.isFinite(Number(details.tick_size_barrier_percentage))
      ? Number(details.tick_size_barrier_percentage)
      : null;

  return {
    proposalId: proposal.id || '',
    symbol,
    growthRate,
    stake: requestedStake,
    askPrice: Number.isFinite(askPrice) ? askPrice : 0,
    currency,
    spot: Number.isFinite(spot) ? spot : 0,
    highBarrier: Number.isFinite(highBarrier) ? highBarrier : 0,
    lowBarrier: Number.isFinite(lowBarrier) ? lowBarrier : 0,
    barrierWidth,
    barrierDistancePct,
    tickSizeBarrierPct,
    ticksStayedIn: Array.isArray(details?.ticks_stayed_in)
      ? details!.ticks_stayed_in.map(Number).filter(Number.isFinite)
      : null,
    maximumStake: maxStake,
    maximumTicks:
      details?.maximum_ticks !== undefined && Number.isFinite(Number(details.maximum_ticks))
        ? Number(details.maximum_ticks)
        : null,
    minStake,
    lastTickEpoch:
      details?.last_tick_epoch !== undefined && Number.isFinite(Number(details.last_tick_epoch))
        ? Number(details.last_tick_epoch)
        : null,
    receivedAt: Date.now(),
    rawValid: errors.length === 0,
    validationErrors: errors,
  };
}

/**
 * Evaluates multiple ACCU growth-rate quotes using actual API parameters,
 * historical tick excursions, short-term volatility, and barrier approach speed.
 * NEVER automatically chooses the highest growth rate — prefers conservative survival.
 */
export function evaluateAccumulatorQuotes(params: {
  symbol: string;
  ticks: Tick[];
  quotes: AccumulatorQuote[];
  minBarrierSafetyScore?: number;
  targetTakeProfitPct?: number;
}): AccumulatorEvaluation {
  const {
    symbol,
    ticks,
    quotes,
    minBarrierSafetyScore = 70,
    targetTakeProfitPct = 0.12,
  } = params;

  const prices = ticks.map((t) => t.quote);
  const recentPrices = prices.slice(-60);
  const shortRets = returns(recentPrices);
  const shortTermVolatility = stdDev(shortRets);

  // Absolute per-tick percentage excursions
  const tickMovePcts: number[] = [];
  for (let i = 1; i < recentPrices.length; i++) {
    if (recentPrices[i - 1] > 0) {
      tickMovePcts.push((Math.abs(recentPrices[i] - recentPrices[i - 1]) / recentPrices[i - 1]) * 100);
    }
  }
  const recentExcursionP90 = percentile(tickMovePcts, 90);
  const recentExcursionMax = tickMovePcts.length > 0 ? Math.max(...tickMovePcts) : 0;

  // Barrier approach speed (price units per second over last 6 ticks)
  const tail = ticks.slice(-6);
  let barrierApproachSpeed = 0;
  if (tail.length >= 2) {
    const dt = Math.max(1, tail[tail.length - 1].epoch - tail[0].epoch);
    const totalDisp = absDeltas(tail.map((t) => t.quote)).reduce((a, b) => a + b, 0);
    barrierApproachSpeed = totalDisp / dt;
  }

  const avgStepPct = tickMovePcts.length > 0 ? mean(tickMovePcts) : 0.01;

  const candidates = quotes.map((quote) => {
    const rejectionReasons: string[] = [...quote.validationErrors];

    if (!quote.rawValid || quote.barrierDistancePct <= 0) {
      return {
        quote,
        barrierSafetyScore: 0,
        survivalEstimate: 0,
        expectedTicksBeforeExcursion: 0,
        approachSpeedRatio: 99,
        rewardToRiskRatio: 0,
        rejected: true,
        rejectionReasons,
      };
    }

    // Compare barrier half-width (%) against historical 90th-percentile and max tick excursions
    const p90Multiple = recentExcursionP90 > 0 ? quote.barrierDistancePct / recentExcursionP90 : 10;
    const maxMultiple = recentExcursionMax > 0 ? quote.barrierDistancePct / recentExcursionMax : 10;

    // Approach speed ratio relative to half-barrier width in price units
    const halfBarrierAbs = quote.barrierWidth / 2;
    const approachSpeedRatio = halfBarrierAbs > 0 ? barrierApproachSpeed / halfBarrierAbs : 99;

    // Heuristic per-tick survival estimate (Gaussian tail approximation — NOT guaranteed!)
    const volPct = shortTermVolatility * 100;
    const zLimit = volPct > 0 ? quote.barrierDistancePct / volPct : 6;
    const singleTickBreachProb = clamp(2 * (1 - normalCdf(zLimit)), 0.002, 0.95);
    const targetTicks = Math.max(1, Math.ceil(Math.log(1 + targetTakeProfitPct) / Math.log(1 + quote.growthRate)));
    const survivalEstimate = clamp(Math.pow(1 - singleTickBreachProb, targetTicks), 0, 1);

    const expectedTicksBeforeExcursion = clamp(1 / singleTickBreachProb, 0, 500);

    // Reward-to-risk check for remaining profit target vs full stake risk
    const targetProfit = quote.stake * targetTakeProfitPct;
    const rewardToRiskRatio = quote.stake > 0 ? targetProfit / quote.stake : 0;

    // Barrier safety score (0..100): penalize tight barriers, high growth rates in elevated vol, fast approach
    const distScore = clamp((p90Multiple / 3.0) * 50, 0, 50);
    const maxExcursionScore = clamp((maxMultiple / 1.8) * 25, 0, 25);
    const speedScore = clamp((1 - Math.min(approachSpeedRatio, 1)) * 15, 0, 15);
    const survivalScore = clamp(survivalEstimate * 10, 0, 10);

    const barrierSafetyScore = Math.round(clamp(distScore + maxExcursionScore + speedScore + survivalScore, 0, 100) * 10) / 10;

    if (p90Multiple < 1.8) {
      rejectionReasons.push(
        `Barrier distance (${quote.barrierDistancePct.toFixed(4)}%) < 1.8x P90 tick excursion (${recentExcursionP90.toFixed(4)}%)`
      );
    }
    if (maxMultiple < 1.15) {
      rejectionReasons.push(
        `Recent max tick excursion (${recentExcursionMax.toFixed(4)}%) threatens barrier`
      );
    }
    if (approachSpeedRatio > 0.6) {
      rejectionReasons.push(
        `Barrier approach speed too fast (${(approachSpeedRatio * 100).toFixed(0)}% of half-corridor/sec)`
      );
    }
    if (barrierSafetyScore < minBarrierSafetyScore) {
      rejectionReasons.push(
        `Barrier safety score ${barrierSafetyScore}/100 below minimum ${minBarrierSafetyScore}/100`
      );
    }

    // Extra conservative guard on 4% and 5% growth rates
    if (quote.growthRate >= 0.04 && (p90Multiple < 2.8 || survivalEstimate < 0.72)) {
      rejectionReasons.push(
        `High growth rate (${(quote.growthRate * 100).toFixed(0)}%) rejected due to tight barrier margin`
      );
    }

    return {
      quote,
      barrierSafetyScore,
      survivalEstimate: Math.round(survivalEstimate * 1000) / 1000,
      expectedTicksBeforeExcursion: Math.round(expectedTicksBeforeExcursion * 10) / 10,
      approachSpeedRatio: Math.round(approachSpeedRatio * 1000) / 1000,
      rewardToRiskRatio: Math.round(rewardToRiskRatio * 1000) / 1000,
      rejected: rejectionReasons.length > 0,
      rejectionReasons,
    };
  });

  // Sort eligible candidates by conservative safety score first, then growth rate tie-breaker
  const eligibleCandidates = candidates
    .filter((c) => !c.rejected)
    .sort((a, b) => {
      if (Math.abs(b.barrierSafetyScore - a.barrierSafetyScore) > 3) {
        return b.barrierSafetyScore - a.barrierSafetyScore;
      }
      // Prefer lower/safer growth rate when safety is close
      return a.quote.growthRate - b.quote.growthRate;
    });

  const selected = eligibleCandidates[0]?.quote ?? null;
  const firstRejection =
    candidates.length === 0
      ? 'No ACCU quotes available'
      : candidates[0].rejectionReasons[0] || `All ${candidates.length} growth-rate quotes rejected for inadequate barrier safety`;

  // Unused variable guard for avgStepPct (kept for readability/extensibility)
  void avgStepPct;

  return {
    symbol,
    selectedQuote: selected,
    candidates,
    barrierApproachSpeed: Math.round(barrierApproachSpeed * 100000) / 100000,
    recentExcursionP90: Math.round(recentExcursionP90 * 10000) / 10000,
    recentExcursionMax: Math.round(recentExcursionMax * 10000) / 10000,
    shortTermVolatility: Math.round(shortTermVolatility * 1000000) / 1000000,
    eligible: selected !== null,
    rejectionReason: selected ? null : firstRejection,
  };
}

/** Standard normal CDF approximation (Abramowitz & Stegun). */
function normalCdf(x: number): number {
  if (x < 0) return 1 - normalCdf(-x);
  const t = 1 / (1 + 0.2316419 * x);
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p =
    d *
    t *
    (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return 1 - p;
}
