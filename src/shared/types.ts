export type MarketRegime =
  | 'trending_up'
  | 'trending_down'
  | 'ranging_calm'
  | 'ranging_choppy'
  | 'compressing'
  | 'expanding'
  | 'exhausting'
  | 'volatile_spike'
  | 'unknown';

export type SignalDirection = 'FAVORABLE' | 'NEUTRAL' | 'AVOID' | 'BLOCK';

export type TradingMode = 'demo' | 'live';

export type GrowthRate = 0.01 | 0.02 | 0.03 | 0.04 | 0.05;

export type AccountVerificationStatus =
  | 'unverified'
  | 'verifying'
  | 'verified_demo'
  | 'verified_live'
  | 'rejected_live'
  | 'rejected_wrong_type'
  | 'disabled_by_policy'
  | 'no_token'
  | 'failed';

/** Backwards-compatible alias */
export type DemoVerificationStatus = AccountVerificationStatus;

export type ExecutionStage =
  | 'idle'
  | 'analyzing'
  | 'checking_proposals'
  | 'validating'
  | 'buying'
  | 'monitoring'
  | 'selling'
  | 'skipped'
  | 'uncertainty_halt'
  | 'error';

export interface ExecutionStatusSnapshot {
  stage: ExecutionStage;
  message: string;
  proposalId: string | null;
  growthRate: GrowthRate | null;
  stake: number | null;
  barrierSafetyScore: number | null;
  contractId: string | null;
  updatedAt: number;
}

export interface Tick {
  symbol: string;
  epoch: number; // Unix seconds
  quote: number;
  receivedAt: number; // Local ms timestamp
  pipSize?: number;
}

export interface Candle {
  openTime: number; // Unix seconds bucket start
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  tickCount: number;
}

export interface DataQualityReport {
  isHealthy: boolean;
  isConnected: boolean;
  isStale: boolean;
  isDelayed: boolean;
  isAbnormal: boolean;
  tickCount: number;
  tickRatePerMin: number;
  lastTickAgeMs: number | null;
  avgIntervalMs: number | null;
  maxGapMs: number | null;
  abnormalJumpCount: number;
  reasons: string[];
}

export interface StrategyResult {
  id: string;
  name: string;
  category:
    | 'barrier_safety'
    | 'volatility_suitability'
    | 'momentum_tick_pressure'
    | 'mtf_alignment'
    | 'market_structure'
    | 'breakout_pullback'
    | 'reversal_exhaustion';
  direction: SignalDirection;
  confidence: number; // 0..100
  evidence: string[];
  rejectionReason: string | null;
  applicableRegimes: MarketRegime[];
  metrics: Record<string, number | string | boolean | null | undefined>;
}

export interface EnsembleWeights {
  barrier_safety: number;
  volatility_suitability: number;
  momentum_tick_pressure: number;
  mtf_alignment: number;
  market_structure: number;
  breakout_pullback: number;
  reversal_exhaustion: number;
}

export interface EnsembleDecision {
  timestamp: number;
  symbol: string;
  regime: MarketRegime;
  score: number; // 0..100 agreement score (NOT a probability of profit)
  minRequiredScore: number;
  eligible: boolean;
  blockedBy: string[];
  componentScores: Record<keyof EnsembleWeights, number>;
  weights: EnsembleWeights;
  agreeingStrategies: string[];
  avoidingStrategies: string[];
  blockingStrategies: string[];
  strategies: StrategyResult[];
  disclaimer: string;
}

export interface AccumulatorQuote {
  proposalId: string;
  symbol: string;
  growthRate: GrowthRate;
  stake: number;
  askPrice: number;
  payout: number | null;
  currency: string;
  spot: number;
  highBarrier: number;
  lowBarrier: number;
  barrierWidth: number;
  barrierDistancePct: number;
  tickSizeBarrierPct: number | null;
  ticksStayedIn: number[] | null;
  maximumStake: number | null;
  maximumTicks: number | null;
  minStake: number | null;
  lastTickEpoch: number | null;
  receivedAt: number;
  rawValid: boolean;
  validationErrors: string[];
}

export interface AccumulatorEvaluation {
  symbol: string;
  selectedQuote: AccumulatorQuote | null;
  candidates: Array<{
    quote: AccumulatorQuote;
    barrierSafetyScore: number; // 0..100
    survivalEstimate: number; // Statistical heuristic 0..1 (NOT guaranteed probability)
    expectedTicksBeforeExcursion: number;
    approachSpeedRatio: number;
    rewardToRiskRatio: number;
    rejected: boolean;
    rejectionReasons: string[];
  }>;
  barrierApproachSpeed: number; // Price units per second
  recentExcursionP90: number;
  recentExcursionMax: number;
  shortTermVolatility: number; // Std dev of tick returns
  eligible: boolean;
  rejectionReason: string | null;
}

export interface OpenContractState {
  contractId: string;
  proposalId: string;
  clientOrderId: string;
  symbol: string;
  growthRate: GrowthRate;
  currency: string;
  buyPrice: number;
  currentSpot: number;
  highBarrier: number | null;
  lowBarrier: number | null;
  bidPrice: number | null;
  profit: number;
  profitPct: number;
  tickCount: number;
  tickPassed: number;
  maximumTicks: number | null;
  isValidToSell: boolean;
  isSold: boolean;
  status: 'open' | 'won' | 'lost' | 'sold' | 'unknown';
  entryTime: number;
  lastUpdateTime: number;
  sellUnavailableSince: number | null;
  sellAttemptCount: number;
  lastSellError: string | null;
  emergencyMonitoring: boolean;
  entryEnsembleScore: number;
  entryRegime: MarketRegime;
  entryVolatility: number | null;
}

export type EarlySaleAction =
  | 'HOLD'
  | 'SELL_FOR_PROFIT'
  | 'SELL_TO_REDUCE_RISK'
  | 'SELL_SIGNAL_INVALIDATED'
  | 'CLOSE_AT_TIME_LIMIT'
  | 'EMERGENCY_EXIT';

export interface EarlySaleDecision {
  contractId: string;
  timestamp: number;
  action: EarlySaleAction;
  shouldSell: boolean;
  canSellNow: boolean;
  reasons: string[];
  urgency: 'low' | 'medium' | 'high' | 'critical';
  metrics: {
    profit: number;
    profitPct: number;
    heldSeconds: number;
    upperDistPct: number | null;
    lowerDistPct: number | null;
    minBarrierDistPct: number | null;
    approachSpeedRatio: number;
    remainingRewardVsRisk: number | null;
    saleValue: number | null;
    volatilityExpansionRatio: number | null;
    adverseVelocityRatio: number;
  };
}

export interface RiskConfig {
  maxOpenContracts: number;
  stakeTargetPct: number; // 0.0025 = 0.25%
  maxConsecutiveLosses: number;
  dailyLossLimitPct: number; // 0.01 = 1%
  weeklyLossLimitPct: number; // 0.03 = 3%
  minEnsembleScore: number; // 80
  maxHoldSeconds: number;
  maxTickStaleMs: number;
  takeProfitPct: number; // e.g., 0.12 (12% of stake)
  minBarrierSafetyScore: number; // e.g., 70
}

export interface RiskSnapshot {
  tradingAllowed: boolean;
  emergencyShutdown: boolean;
  shutdownReason: string | null;
  executionUncertain: boolean;
  uncertaintyReason: string | null;
  demoVerified: boolean;
  tradingMode: TradingMode;
  liveAuthorized: boolean;
  openContractsCount: number;
  accountBalance: number;
  currency: string;
  dailyStartingBalance: number;
  weeklyStartingBalance: number;
  dailyPnl: number;
  dailyPnlPct: number;
  weeklyPnl: number;
  weeklyPnlPct: number;
  consecutiveLosses: number;
  plannedStake: number;
  minSymbolStake: number | null;
  maxStakeBudgetRiskNote: string;
  activeBlocks: string[];
  lastUpdated: number;
}

export interface TradeRecord {
  id: string;
  contractId: string;
  proposalId: string;
  clientOrderId: string;
  mode: TradingMode;
  symbol: string;
  growthRate: GrowthRate;
  stake: number;
  currency: string;
  entryTime: number;
  exitTime: number | null;
  entrySpot: number;
  exitSpot: number | null;
  entryHighBarrier: number | null;
  entryLowBarrier: number | null;
  profit: number | null;
  profitPct: number | null;
  outcome: 'open' | 'win' | 'loss' | 'breakeven' | 'unknown';
  exitAction: EarlySaleAction | 'BARRIER_BREACH' | 'TAKE_PROFIT_LIMIT' | 'MANUAL' | 'RECONCILED' | null;
  ticksPassed: number;
  entryEnsemble: {
    score: number;
    regime: MarketRegime;
    agreeingStrategies: string[];
    avoidingStrategies: string[];
    componentScores: Record<keyof EnsembleWeights, number>;
  };
  accumulatorSnapshot: {
    barrierDistancePct: number;
    barrierSafetyScore: number;
    survivalEstimate: number;
    approachSpeed: number;
  };
  exitReasons: string[];
  notes: string[];
}

export type LogCategory = 'system' | 'api' | 'risk' | 'strategy' | 'trade' | 'error';

export interface LogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'warn' | 'error';
  category: LogCategory;
  message: string;
  data?: Record<string, unknown>;
}

export interface AccountStats {
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
}

export interface ProposalPreviewResult {
  ok: boolean;
  mode: TradingMode;
  symbol: string;
  growthRate: GrowthRate;
  stake: number;
  currency: string;
  proposalId: string | null;
  askPrice: number | null;
  spot: number | null;
  highBarrier: number | null;
  lowBarrier: number | null;
  maximumTicks: number | null;
  error?: string;
}

export interface AccountModeSnapshot {
  mode: TradingMode;
  hasToken: boolean;
  connected: boolean;
  authorized: boolean;
  isVirtual: boolean;
  loginId: string | null;
  balance: number;
  currency: string;
  verificationStatus: AccountVerificationStatus;
  verifiedAt: number | null;
  verificationNote: string | null;
  authConnectionStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
  authLastError: string | null;
  authLastHeartbeatAt: number | null;
  automationEnabled: boolean;
  liveAuthorized: boolean;
  liveConfirmedAt: number | null;
  execution: ExecutionStatusSnapshot;
  openContract: OpenContractState | null;
  lastEarlySale: EarlySaleDecision | null;
  risk: RiskSnapshot;
  recentTrades: TradeRecord[];
  stats: AccountStats;
}

export interface EngineSnapshot {
  timestamp: number;
  phase: 1;
  version: string;
  running: boolean;
  activeMode: TradingMode;
  liveAllowedByEnv: boolean;
  automationEnabled: boolean;
  tradingMode: TradingMode;
  liveAuthorized: boolean;
  symbol: string;
  enabledSymbols: string[];
  supportedGrowthRates: GrowthRate[];
  account: {
    connected: boolean;
    authorized: boolean;
    isVirtual: boolean;
    loginId: string | null;
    balance: number;
    currency: string;
    hasToken: boolean;
    demoVerificationStatus: AccountVerificationStatus;
    demoVerifiedAt: number | null;
    demoVerificationNote: string | null;
    authConnectionStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
    authLastError: string | null;
    authLastHeartbeatAt: number | null;
  };
  accounts: {
    demo: AccountModeSnapshot;
    live: AccountModeSnapshot;
  };
  connection: {
    wsUrl: string;
    appId: string;
    status: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
    reconnectAttempts: number;
    lastError: string | null;
    lastHeartbeatAt: number | null;
  };
  execution: ExecutionStatusSnapshot;
  dataQuality: DataQualityReport;
  latestTick: Tick | null;
  recentTicks: Tick[];
  ensemble: EnsembleDecision | null;
  accumulator: AccumulatorEvaluation | null;
  openContract: OpenContractState | null;
  lastEarlySale: EarlySaleDecision | null;
  risk: RiskSnapshot;
  recentTrades: TradeRecord[];
  stats: AccountStats;
}

export interface BacktestSummary {
  symbol: string;
  growthRate: GrowthRate;
  ticksProcessed: number;
  evaluationsRun: number;
  tradesSimulated: number;
  wins: number;
  losses: number;
  barrierBreaches: number;
  earlySells: number;
  winRatePct: number;
  startingBalance: number;
  endingBalance: number;
  netPnl: number;
  netPnlPct: number;
  maxDrawdownPct: number;
  avgTicksHeld: number;
  avgEntryScore: number;
  disclaimer: string;
  trades: Array<{
    entryIndex: number;
    exitIndex: number;
    stake: number;
    profit: number;
    ticksHeld: number;
    exitReason: string;
    entryScore: number;
    regime: MarketRegime;
  }>;
}
