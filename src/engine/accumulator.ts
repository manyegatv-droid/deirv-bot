import type {
  AccumulatorEvaluation,
  AccumulatorQuote,
  GrowthRate,
  Tick,
} from '../shared/types';
import type { DerivProposalData } from './derivClient';
import { absDeltas, clamp, mean, percentile, returns, stdDev } from './indicators';

function parseNumericField(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : NaN;
}

function parsePercentageField(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/%$/, '').trim();
    if (!cleaned) return null;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

/**
 * Parses and strictly validates a Deriv ACCU proposal response.
 * Note on Deriv Accumulator (`ACCU`) proposals:
 * - Deriv's Options API returns `payout: 0` because ACCU contracts compound
 *   tick-by-tick by `growth_rate` up to `maximum_payout` / `maximum_ticks`
 *   rather than quoting a fixed upfront payout.
 * - Positive fixed `payout` values below `ask_price` and negative/malformed
 *   payouts are still strictly rejected.
 * - `contract_details.tick_size_barrier_percentage` is returned as a string
 *   with a trailing `%` (e.g. `"0.06062%"`).
 * Rejects quotes with missing or malformed barriers, invalid spot, bad payout
 * or maximum_payout, or ask price exceeding stake budget / available balance.
 */
export function parseAndValidateQuote(
  proposal: DerivProposalData,
  symbol: string,
  growthRate: GrowthRate,
  requestedStake: number,
  currency: string,
  minStake: number | null = null,
  availableBalance: number | null = null
): AccumulatorQuote {
  const apiErrors: string[] = [];
  const validationErrors: string[] = [];
  const details = proposal.contract_details;
  const valParams = proposal.validation_params;

  const spotParsed = parseNumericField(proposal.spot);
  const spot = spotParsed !== null && Number.isFinite(spotParsed) ? spotParsed : NaN;
  const askParsed = parseNumericField(proposal.ask_price);
  const askPrice = askParsed !== null && Number.isFinite(askParsed) ? askParsed : NaN;

  // ACCU proposals in Deriv's live Options API return `payout: 0` (no fixed upfront payout).
  const payoutRaw = parseNumericField(proposal.payout);
  let payout: number | null = null;
  if (payoutRaw !== null) {
    if (!Number.isFinite(payoutRaw) || payoutRaw < 0) {
      apiErrors.push(`Malformed proposal payout value (${String(proposal.payout)})`);
    } else if (payoutRaw > 0) {
      payout = payoutRaw;
    }
  }

  const maxPayoutRaw = parseNumericField(details?.maximum_payout ?? valParams?.max_payout);
  let maximumPayout: number | null = null;
  if (maxPayoutRaw !== null) {
    if (!Number.isFinite(maxPayoutRaw) || maxPayoutRaw <= 0) {
      apiErrors.push(
        `Malformed proposal maximum_payout value (${String(details?.maximum_payout ?? valParams?.max_payout)})`
      );
    } else {
      maximumPayout = maxPayoutRaw;
    }
  }

  const highRaw = details?.high_barrier ?? proposal.high_barrier;
  const lowRaw = details?.low_barrier ?? proposal.low_barrier;
  const highParsed = parseNumericField(highRaw);
  const lowParsed = parseNumericField(lowRaw);
  const highBarrier = highParsed !== null && Number.isFinite(highParsed) ? highParsed : NaN;
  const lowBarrier = lowParsed !== null && Number.isFinite(lowParsed) ? lowParsed : NaN;

  if (!proposal.id || typeof proposal.id !== 'string') {
    apiErrors.push('Missing proposal ID');
  }
  if (!Number.isFinite(spot) || spot <= 0) {
    apiErrors.push('Invalid proposal spot price');
  }
  if (!Number.isFinite(askPrice) || askPrice <= 0) {
    apiErrors.push('Invalid proposal ask price');
  }
  if (payout !== null && Number.isFinite(askPrice) && payout < askPrice) {
    validationErrors.push(`Invalid proposal payout (${payout}) below ask price (${askPrice})`);
  }
  if (maximumPayout !== null && Number.isFinite(askPrice) && maximumPayout < askPrice) {
    validationErrors.push(
      `Invalid proposal maximum_payout (${maximumPayout}) below ask price (${askPrice})`
    );
  }
  if (!Number.isFinite(highBarrier) || !Number.isFinite(lowBarrier)) {
    apiErrors.push('Missing ACCU high/low barriers in proposal response');
  } else if (highBarrier <= lowBarrier) {
    apiErrors.push('Invalid barrier geometry (high_barrier <= low_barrier)');
  } else if (Number.isFinite(spot) && (spot >= highBarrier || spot <= lowBarrier)) {
    validationErrors.push('Current spot is outside or touching quoted barriers');
  }

  if (Number.isFinite(askPrice) && askPrice > requestedStake * 1.05) {
    validationErrors.push(`Ask price (${askPrice}) exceeds requested stake budget (${requestedStake})`);
  }

  if (availableBalance !== null && Number.isFinite(askPrice) && askPrice > availableBalance) {
    validationErrors.push(`Ask price (${askPrice}) exceeds available account balance (${availableBalance})`);
  }

  const maxStakeParsed = parseNumericField(details?.maximum_stake ?? valParams?.stake?.max);
  const maxStake = maxStakeParsed !== null && Number.isFinite(maxStakeParsed) ? maxStakeParsed : null;
  if (maxStake !== null && requestedStake > maxStake) {
    validationErrors.push(`Requested stake (${requestedStake}) exceeds symbol maximum stake (${maxStake})`);
  }

  const proposalMinStakeParsed = parseNumericField(details?.minimum_stake ?? valParams?.stake?.min);
  const proposalMinStake =
    proposalMinStakeParsed !== null && Number.isFinite(proposalMinStakeParsed) && proposalMinStakeParsed > 0
      ? proposalMinStakeParsed
      : null;
  const effectiveMinStake = minStake ?? proposalMinStake;
  if (effectiveMinStake !== null && requestedStake < effectiveMinStake) {
    validationErrors.push(`Requested stake (${requestedStake}) below symbol minimum stake (${effectiveMinStake})`);
  }

  const errors = [...apiErrors, ...validationErrors];
  const errorKind: AccumulatorQuote['errorKind'] =
    apiErrors.length > 0 ? 'api_response' : validationErrors.length > 0 ? 'validation' : 'none';

  const barrierWidth =
    Number.isFinite(highBarrier) && Number.isFinite(lowBarrier) && highBarrier > lowBarrier
      ? highBarrier - lowBarrier
      : 0;

  const halfDist =
    barrierWidth > 0 && Number.isFinite(spot)
      ? Math.min(highBarrier - spot, spot - lowBarrier)
      : 0;

  const barrierDistancePct = spot > 0 && halfDist > 0 ? (halfDist / spot) * 100 : 0;

  const tickSizeBarrierPct = parsePercentageField(details?.tick_size_barrier_percentage);

  const maxTicksParsed = parseNumericField(details?.maximum_ticks ?? valParams?.max_ticks);
  const maximumTicks = maxTicksParsed !== null && Number.isFinite(maxTicksParsed) ? maxTicksParsed : null;

  const lastTickEpochParsed = parseNumericField(details?.last_tick_epoch);
  const lastTickEpoch =
    lastTickEpochParsed !== null && Number.isFinite(lastTickEpochParsed) ? lastTickEpochParsed : null;

  return {
    proposalId: proposal.id || '',
    symbol,
    growthRate,
    stake: requestedStake,
    askPrice: Number.isFinite(askPrice) ? askPrice : 0,
    payout,
    maximumPayout,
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
    maximumTicks,
    minStake: effectiveMinStake,
    lastTickEpoch,
    receivedAt: Date.now(),
    rawValid: errors.length === 0,
    errorKind,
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

  const tickMovePcts: number[] = [];
  for (let i = 1; i < recentPrices.length; i++) {
    if (recentPrices[i - 1] > 0) {
      tickMovePcts.push((Math.abs(recentPrices[i] - recentPrices[i - 1]) / recentPrices[i - 1]) * 100);
    }
  }
  const recentExcursionP90 = percentile(tickMovePcts, 90);
  const recentExcursionMax = tickMovePcts.length > 0 ? Math.max(...tickMovePcts) : 0;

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

    const p90Multiple = recentExcursionP90 > 0 ? quote.barrierDistancePct / recentExcursionP90 : 10;
    const maxMultiple = recentExcursionMax > 0 ? quote.barrierDistancePct / recentExcursionMax : 10;

    const halfBarrierAbs = quote.barrierWidth / 2;
    const approachSpeedRatio = halfBarrierAbs > 0 ? barrierApproachSpeed / halfBarrierAbs : 99;

    const volPct = shortTermVolatility * 100;
    const zLimit = volPct > 0 ? quote.barrierDistancePct / volPct : 6;
    const singleTickBreachProb = clamp(2 * (1 - normalCdf(zLimit)), 0.002, 0.95);
    const targetTicks = Math.max(1, Math.ceil(Math.log(1 + targetTakeProfitPct) / Math.log(1 + quote.growthRate)));
    const survivalEstimate = clamp(Math.pow(1 - singleTickBreachProb, targetTicks), 0, 1);

    const expectedTicksBeforeExcursion = clamp(1 / singleTickBreachProb, 0, 500);

    const targetProfit = quote.stake * targetTakeProfitPct;
    const rewardToRiskRatio = quote.stake > 0 ? targetProfit / quote.stake : 0;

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

  const eligibleCandidates = candidates
    .filter((c) => !c.rejected)
    .sort((a, b) => {
      if (Math.abs(b.barrierSafetyScore - a.barrierSafetyScore) > 3) {
        return b.barrierSafetyScore - a.barrierSafetyScore;
      }
      return a.quote.growthRate - b.quote.growthRate;
    });

  const selected = eligibleCandidates[0]?.quote ?? null;
  const firstRejection =
    candidates.length === 0
      ? 'No ACCU quotes available'
      : candidates[0].rejectionReasons[0] || `All ${candidates.length} growth-rate quotes rejected for inadequate barrier safety`;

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
