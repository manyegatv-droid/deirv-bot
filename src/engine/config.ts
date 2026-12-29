import path from 'node:path';
import type { EnsembleWeights, GrowthRate, RiskConfig, TradingMode } from '../shared/types';

export const ALLOWED_GROWTH_RATES: readonly GrowthRate[] = [0.01, 0.02, 0.03, 0.04, 0.05] as const;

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

export interface EngineEnvConfig {
  derivAppId: string;
  derivWsUrl: string;
  derivApiToken: string;
  tradingMode: TradingMode;
  allowLiveTrading: boolean;
  defaultSymbol: string;
  enabledSymbols: string[];
  dataDir: string;
  risk: RiskConfig;
  weights: EnsembleWeights;
}

export function isValidDerivAppId(value: string): boolean {
  return /^[0-9]{1,12}$/.test(value.trim());
}

function parseNumber(val: string | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || val === '') return fallback;
  const parsed = Number(val);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function loadEngineConfig(): EngineEnvConfig {
  // Demo-only safety lock: real-money trading is permanently disabled in this build
  // regardless of TRADING_MODE or ALLOW_LIVE_TRADING env vars.
  const tradingMode: TradingMode = 'demo';
  const allowLiveTrading = false;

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

  const rawWsUrl = process.env.DERIV_WS_URL || 'wss://ws.derivws.com/websockets/v3';
  const derivWsUrl =
    rawWsUrl.startsWith('wss://') || rawWsUrl.startsWith('ws://')
      ? rawWsUrl
      : 'wss://ws.derivws.com/websockets/v3';

  const rawAppId = (process.env.DERIV_APP_ID || '1089').trim();
  const derivAppId = isValidDerivAppId(rawAppId) ? rawAppId : '1089';

  return {
    derivAppId,
    derivWsUrl,
    derivApiToken: (process.env.DERIV_API_TOKEN || '').trim(),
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
  };
}
