import path from 'node:path';
import type {
  BarrierScalperConfig,
  EnsembleWeights,
  GrowthRate,
  RiskConfig,
  TradingMode,
} from '../shared/types';

export const ALLOWED_GROWTH_RATES: readonly GrowthRate[] = [0.01, 0.02, 0.03, 0.04, 0.05] as const;

export const DEFAULT_DERIV_PUBLIC_WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';
export const DEFAULT_DERIV_REST_BASE_URL = 'https://api.derivws.com';

export const DEFAULT_ENSEMBLE_WEIGHTS: EnsembleWeights = {
  barrier_safety: 25,
  volatility_suitability: 20,
  momentum_tick_pressure: 15,
  mtf_alignment: 15,
  market_structure: 10,
  breakout_pullback: 10,
  reversal_exhaustion: 5,
};

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  maxOpenContracts: 1,
  stakeTargetPct: 0.0025, // 0.25% of account balance
  maxConsecutiveLosses: 2,
  dailyLossLimitPct: 0.01, // 1% of daily starting balance
  weeklyLossLimitPct: 0.03, // 3% of weekly starting balance
  minEnsembleScore: 80, // 80/100 minimum eligibility score
  maxHoldSeconds: 120,
  maxTickStaleMs: 5000,
  takeProfitPct: 0.12, // 12% of stake early-profit target
  minBarrierSafetyScore: 70,
};

export const DEFAULT_BARRIER_SCALPER_CONFIG: BarrierScalperConfig = {
  growthRate: 0.01, // 1% default for widest ACCU barrier corridor
  entryZonePct: 35, // Trigger within 35% of half-corridor inward from barrier
  minBreachBufferPct: 12, // Never buy closer than 12% of half-corridor to either barrier
  minScalpNetProfitPct: 0.01, // 1% minimum net profit for risk-adjusted scalp exit
  exitBarrierProximityPct: 40, // Lock positive profit if spot nears within 40% of half-corridor
  exitIntervalMs: 2000, // Evaluate live sell offer every 2 seconds
  estimatedExitCost: 0, // Optional exit fee/spread deduction
  referenceRefreshMs: 20000, // Refresh reference barrier every 20 seconds while flat
};

export type DerivAuthMode = 'auto' | 'otp_rest' | 'legacy_ws';

export interface EngineEnvConfig {
  derivAppId: string;
  derivWsUrl: string;
  derivRestBaseUrl: string;
  derivAuthMode: DerivAuthMode;
  /** Backwards-compatible alias for derivDemoApiToken */
  derivApiToken: string;
  derivDemoApiToken: string;
  derivLiveApiToken: string;
  tradingMode: TradingMode;
  allowLiveTrading: boolean;
  defaultSymbol: string;
  enabledSymbols: string[];
  dataDir: string;
  risk: RiskConfig;
  weights: EnsembleWeights;
  barrierScalper: BarrierScalperConfig;
}

/**
 * Validates both current alphanumeric Deriv App IDs (e.g. "35nfWNACuUXRaMKxR0FrA")
 * and legacy numeric App IDs (e.g. "1089").
 */
export function isValidDerivAppId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value.trim());
}

function parseNumber(val: string | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || val === '') return fallback;
  const parsed = Number(val);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function loadEngineConfig(): EngineEnvConfig {
  // LIVE trading requires explicit backend opt-in (ALLOW_LIVE_TRADING=true) AND admin confirmation at runtime.
  const allowLiveTrading = (process.env.ALLOW_LIVE_TRADING || '').trim().toLowerCase() === 'true';
  const requestedMode = (process.env.TRADING_MODE || 'demo').trim().toLowerCase();
  const tradingMode: TradingMode = requestedMode === 'live' && allowLiveTrading ? 'live' : 'demo';

  const defaultSymbols = [
    'R_10',
    'R_25',
    'R_50',
    'R_75',
    'R_100',
    '1HZ10V',
    '1HZ25V',
    '1HZ50V',
    '1HZ75V',
    '1HZ100V',
  ];
  const enabledSymbols = process.env.ENABLED_SYMBOLS
    ? process.env.ENABLED_SYMBOLS.split(',')
        .map((s) => s.trim())
        .filter((s) => /^[A-Z0-9_]+$/i.test(s))
    : defaultSymbols;

  const defaultSymbol =
    process.env.DEFAULT_SYMBOL && enabledSymbols.includes(process.env.DEFAULT_SYMBOL)
      ? process.env.DEFAULT_SYMBOL
      : enabledSymbols[4] || enabledSymbols[0] || 'R_100';

  const rawWsUrl = (process.env.DERIV_WS_URL || DEFAULT_DERIV_PUBLIC_WS_URL).trim();
  const derivWsUrl =
    rawWsUrl.startsWith('wss://') || rawWsUrl.startsWith('ws://')
      ? rawWsUrl
      : DEFAULT_DERIV_PUBLIC_WS_URL;

  const rawRestUrl = (process.env.DERIV_REST_BASE_URL || DEFAULT_DERIV_REST_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  const derivRestBaseUrl =
    rawRestUrl.startsWith('https://') || rawRestUrl.startsWith('http://')
      ? rawRestUrl
      : DEFAULT_DERIV_REST_BASE_URL;

  const rawAuthMode = (process.env.DERIV_AUTH_MODE || 'auto').trim().toLowerCase();
  const derivAuthMode: DerivAuthMode =
    rawAuthMode === 'otp_rest' || rawAuthMode === 'legacy_ws' ? rawAuthMode : 'auto';

  const rawAppId = (process.env.DERIV_APP_ID || '1089').trim();
  const derivAppId = isValidDerivAppId(rawAppId) ? rawAppId : '1089';

  const derivDemoApiToken = (process.env.DERIV_DEMO_API_TOKEN || process.env.DERIV_API_TOKEN || '').trim();
  const derivLiveApiToken = (process.env.DERIV_LIVE_API_TOKEN || '').trim();

  return {
    derivAppId,
    derivWsUrl,
    derivRestBaseUrl,
    derivAuthMode,
    derivApiToken: derivDemoApiToken,
    derivDemoApiToken,
    derivLiveApiToken,
    tradingMode,
    allowLiveTrading,
    defaultSymbol,
    enabledSymbols,
    dataDir: path.resolve(process.cwd(), process.env.DATA_DIR || 'data'),
    risk: {
      maxOpenContracts: Math.floor(
        parseNumber(process.env.MAX_OPEN_CONTRACTS, DEFAULT_RISK_CONFIG.maxOpenContracts, 1, 1)
      ),
      stakeTargetPct: parseNumber(
        process.env.STAKE_TARGET_PCT,
        DEFAULT_RISK_CONFIG.stakeTargetPct,
        0.0005,
        0.01
      ),
      maxConsecutiveLosses: Math.floor(
        parseNumber(process.env.MAX_CONSECUTIVE_LOSSES, DEFAULT_RISK_CONFIG.maxConsecutiveLosses, 1, 5)
      ),
      dailyLossLimitPct: parseNumber(
        process.env.DAILY_LOSS_LIMIT_PCT,
        DEFAULT_RISK_CONFIG.dailyLossLimitPct,
        0.0025,
        0.05
      ),
      weeklyLossLimitPct: parseNumber(
        process.env.WEEKLY_LOSS_LIMIT_PCT,
        DEFAULT_RISK_CONFIG.weeklyLossLimitPct,
        0.005,
        0.1
      ),
      minEnsembleScore: parseNumber(
        process.env.MIN_ENSEMBLE_SCORE,
        DEFAULT_RISK_CONFIG.minEnsembleScore,
        80,
        98
      ),
      maxHoldSeconds: parseNumber(
        process.env.MAX_HOLD_SECONDS,
        DEFAULT_RISK_CONFIG.maxHoldSeconds,
        10,
        600
      ),
      maxTickStaleMs: parseNumber(
        process.env.MAX_TICK_STALE_MS,
        DEFAULT_RISK_CONFIG.maxTickStaleMs,
        1000,
        30000
      ),
      takeProfitPct: parseNumber(
        process.env.TAKE_PROFIT_PCT,
        DEFAULT_RISK_CONFIG.takeProfitPct,
        0.02,
        1.0
      ),
      minBarrierSafetyScore: parseNumber(
        process.env.MIN_BARRIER_SAFETY_SCORE,
        DEFAULT_RISK_CONFIG.minBarrierSafetyScore,
        50,
        95
      ),
    },
    weights: { ...DEFAULT_ENSEMBLE_WEIGHTS },
    barrierScalper: {
      growthRate: (() => {
        const raw = Number(process.env.SCALPER_GROWTH_RATE);
        return (ALLOWED_GROWTH_RATES as readonly number[]).includes(raw)
          ? (raw as GrowthRate)
          : DEFAULT_BARRIER_SCALPER_CONFIG.growthRate;
      })(),
      entryZonePct: parseNumber(
        process.env.SCALPER_ENTRY_ZONE_PCT,
        DEFAULT_BARRIER_SCALPER_CONFIG.entryZonePct,
        15,
        85
      ),
      minBreachBufferPct: parseNumber(
        process.env.SCALPER_MIN_BREACH_BUFFER_PCT,
        DEFAULT_BARRIER_SCALPER_CONFIG.minBreachBufferPct,
        5,
        40
      ),
      minScalpNetProfitPct: parseNumber(
        process.env.SCALPER_MIN_PROFIT_PCT,
        DEFAULT_BARRIER_SCALPER_CONFIG.minScalpNetProfitPct,
        0.001,
        0.5
      ),
      exitBarrierProximityPct: parseNumber(
        process.env.SCALPER_EXIT_PROXIMITY_PCT,
        DEFAULT_BARRIER_SCALPER_CONFIG.exitBarrierProximityPct,
        15,
        75
      ),
      exitIntervalMs: Math.floor(
        parseNumber(
          process.env.SCALPER_EXIT_INTERVAL_MS,
          DEFAULT_BARRIER_SCALPER_CONFIG.exitIntervalMs,
          500,
          10000
        )
      ),
      estimatedExitCost: parseNumber(
        process.env.SCALPER_ESTIMATED_EXIT_COST,
        DEFAULT_BARRIER_SCALPER_CONFIG.estimatedExitCost,
        0,
        10
      ),
      referenceRefreshMs: Math.floor(
        parseNumber(
          process.env.SCALPER_REF_REFRESH_MS,
          DEFAULT_BARRIER_SCALPER_CONFIG.referenceRefreshMs,
          5000,
          60000
        )
      ),
    },
  };
}
