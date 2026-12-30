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
  maximumPayout?: number | null;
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
  errorKind?: 'none' | 'api_response' | 'validation';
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

export type ContractLifecycleState =
  | 'ACTIVE'
  | 'SELL_EVALUATION'
  | 'SELL_SIGNALLED'
  | 'SELL_PENDING'
  | 'SELL_CONFIRMED'
  | 'SELL_REJECTED'
  | 'SELL_TIMED_OUT'
  | 'CLOSED'
  | 'SETTLED'
  | 'RECONCILED';

export interface PendingSellRecord {
  contractId: string;
  sellRequestId: string;
  action: EarlySaleAction;
  reasons: string[];
  requestedAt: number;
  status: 'SELL_PENDING' | 'SELL_TIMED_OUT' | 'AWAITING_RECONCILIATION';
  lastError: string | null;
  lastErrorCode: string | null;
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
  lifecycleState?: ContractLifecycleState;
  sellSignalledAt?: number | null;
  sellRequestId?: string | null;
  sellRequestedAt?: number | null;
  sellTransactionId?: string | null;
  sellResponseAt?: number | null;
  sellErrorCode?: string | null;
  sellSoldFor?: number | null;
  awaitingReconciliation?: boolean;
  reconciledAt?: number | null;
  // APEX 2.0 Strategy Intelligence metadata (optional for backward compatibility)
  strategyVersion?: string;
  entryScore?: number | null;
  entryDirection?: BarrierDirection;
  entryAdaptiveRegime?: AdaptiveRegime;
  entryMovementDirection?: BarrierMovementDirection;
  entryComponents?: StrategyScoreComponents | null;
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
    netProfit?: number;
    netProfitPct?: number;
    estimatedExitCost?: number;
    actualOfferAvailable?: boolean;
    heldSeconds: number;
    upperDistPct: number | null;
    lowerDistPct: number | null;
    minBarrierDistPct: number | null;
    approachSpeedRatio: number;
    remainingRewardVsRisk: number | null;
    saleValue: number | null;
    volatilityExpansionRatio: number | null;
    adverseVelocityRatio: number;
    approachDirection?: BarrierMovementDirection;
  };
}

export type ContractActivityStatus =
  | 'barrier_touch'
  | 'barrier_breach'
  | 'proposal_valid'
  | 'proposal_rejected'
  | 'proposal_error'
  | 'buy_pending'
  | 'buy_confirmed'
  | 'buy_failed'
  | 'sell_evaluated'
  | 'early_sale_signal'
  | 'sell_pending'
  | 'sell_confirmed'
  | 'sell_rejected'
  | 'sell_timed_out'
  | 'sell_failed'
  | 'settled'
  | 'reconciliation_required'
  | 'reconciled'
  | 'closed';

export interface ContractActivityItem {
  id: string;
  timestamp: number;
  mode: TradingMode;
  status: ContractActivityStatus;
  symbol: string;
  contractId: string | null;
  proposalId: string | null;
  clientOrderId: string | null;
  growthRate: GrowthRate | null;
  stake: number | null;
  entryPrice: number | null;
  sellPrice: number | null;
  unrealisedPnl: number | null;
  realisedPnl: number | null;
  currency: string;
  durationSec: number | null;
  barrierDistancePct: number | null;
  momentumRatio: number | null;
  reason: string;
  source: 'deriv_api' | 'engine';
}

export interface ContractActivitySummary {
  proposalsEvaluated: number;
  proposalsValid: number;
  proposalsRejected: number;
  pendingBuys: number;
  confirmedBuys: number;
  activeContracts: number;
  earlySaleSignals: number;
  pendingSells: number;
  confirmedSales: number;
  rejectedSells: number;
  timedOutSells: number;
  settledContracts: number;
  awaitingReconciliation: number;
  closedContracts: number;
  realisedPnl: number;
}

export interface LatencyMetrics {
  tickToSignalMs: number | null;
  signalToProposalMs: number | null;
  proposalToBuyMs: number | null;
  tickToExitDecisionMs: number | null;
  exitDecisionToConfirmedSaleMs: number | null;
  lastEvalCycleMs: number | null;
  avgEvalCycleMs: number | null;
  evalCount: number;
  proposalRequestsTotal: number;
  proposalRequestsSkipped: number;
  updatedAt: number;
}

export type BarrierDirection = 'upper' | 'lower' | 'none';

export type BarrierMovementDirection = 'approaching' | 'moving_away' | 'sideways';

export type AdaptiveRegime = 'trending' | 'ranging' | 'unstable';

export type VolatilityState = 'contracting' | 'normal' | 'expanding' | 'spike';

export type StrategyDecision = 'BUY_CANDIDATE' | 'WAIT' | 'REJECTED';

export interface StrategyScoreComponents {
  barrierSafety: number; // 0..100
  momentumQuality: number; // 0..100
  volatilitySuitability: number; // 0..100
  regimeSuitability: number; // 0..100
  priceStability: number; // 0..100
  proposalQuality: number; // 0..100
}

export interface HardFilterResult {
  id:
    | 'feed_health'
    | 'barrier_safety'
    | 'volatility_limit'
    | 'adverse_acceleration'
    | 'conflicting_signals'
    | 'proposal_validity'
    | 'contract_economics'
    | 'position_limit'
    | 'risk_limits'
    | 'reconciliation_health';
  label: string;
  passed: boolean;
  reason: string;
  severity: 'critical' | 'warning';
}

export interface StrategyDecisionEvent {
  id: string;
  timestamp: number;
  mode: TradingMode;
  symbol: string;
  decision: StrategyDecision;
  score: number;
  regime: AdaptiveRegime;
  direction: BarrierDirection;
  movementDirection: BarrierMovementDirection;
  corridorPositionPct: number | null;
  hardBlockCount: number;
  primaryReason: string;
  strategyVersion: string;
}

export interface StrategyIntelligenceSnapshot {
  strategyVersion: string;
  evaluatedAt: number;
  symbol: string;
  decision: StrategyDecision;
  entryScore: number; // 0..100 entry quality score — NOT a win probability
  minEntryScore: number;
  scoreDisclaimer: string;
  weights: StrategyScoreComponents;
  components: StrategyScoreComponents;
  adaptiveRegime: AdaptiveRegime;
  regimeDetails: {
    autocorrelationLag1: number;
    directionalConsistency: number;
    driftPct: number;
    reason: string;
  };
  momentum: {
    shortMomentum: number;
    acceleration: number;
    tickVelocity: number;
    directionalConsistency: number;
    movementDirection: BarrierMovementDirection;
  };
  volatility: {
    shortTerm: number;
    baseline: number;
    expansionRatio: number;
    state: VolatilityState;
  };
  barriers: {
    spot: number | null;
    highBarrier: number | null;
    lowBarrier: number | null;
    distToUpperAbs: number | null;
    distToLowerAbs: number | null;
    minBarrierDistPct: number | null;
    corridorPositionPct: number | null;
    nearestBarrier: BarrierDirection;
    recentApproaches: number;
    recentBreaches: number;
  };
  previousTradeContext: {
    recentClosedCount: number;
    recentWins: number;
    recentLosses: number;
    recentConsecutiveLosses: number;
    avgHoldSec: number | null;
    lastOutcome: string | null;
    lastRegime: string | null;
  };
  hardFilters: HardFilterResult[];
  hardRejections: HardFilterResult[];
  reasons: string[];
  decisionHistory: StrategyDecisionEvent[];
}

export interface StrategyVersionRecord {
  version: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  expectancy: number;
  profitFactor: number | null;
  maxDrawdown: number;
}

export interface EquityPoint {
  index: number;
  timestamp: number;
  contractId: string;
  pnl: number;
  cumulativePnl: number;
  equity: number;
  drawdown: number;
}

export interface DailyPnlPoint {
  date: string;
  trades: number;
  wins: number;
  losses: number;
  netPnl: number;
}

export interface DistributionBucket {
  label: string;
  count: number;
  min: number;
  max: number;
}

export interface SegmentPerformance {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  avgPnl: number;
  expectancy: number;
}

export interface WalkForwardSplitStats {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  expectancy: number;
  profitFactor: number | null;
  maxDrawdown: number;
}

export interface WalkForwardResult {
  eligible: boolean;
  reason: string;
  splitRatio: number;
  inSample: WalkForwardSplitStats;
  outOfSample: WalkForwardSplitStats;
  degradationPct: number | null;
  leakageCheckPassed: boolean;
  note: string;
}

export interface BarrierInsightReport {
  upperVsLower: SegmentPerformance[];
  volatilityBreachBuckets: Array<{
    bucket: string;
    trades: number;
    breaches: number;
    breachRatePct: number;
    netPnl: number;
  }>;
  poorExitConditions: Array<{
    exitAction: string;
    trades: number;
    losses: number;
    avgPnl: number;
    netPnl: number;
  }>;
  lossRegimes: SegmentPerformance[];
  sampleGuardActive: boolean;
  minSampleForTuning: number;
  note: string;
}

export interface AnalyticsBundle {
  mode: TradingMode;
  generatedAt: number;
  totalClosedTrades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRatePct: number;
  netPnl: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  profitFactor: number | null;
  maxDrawdown: number;
  maxDrawdownPct: number;
  maxConsecutiveLosses: number;
  currentConsecutiveLosses: number;
  avgHoldDurationSec: number;
  startingBalanceRef: number;
  equityCurve: EquityPoint[];
  dailyPnl: DailyPnlPoint[];
  pnlDistribution: DistributionBucket[];
  byRegime: SegmentPerformance[];
  byDirection: SegmentPerformance[];
  byStrategyVersion: StrategyVersionRecord[];
  walkForward: WalkForwardResult;
  insights: BarrierInsightReport;
  disclaimer: string;
}

export type BarrierEntryState =
  | 'no_reference'
  | 'inside_neutral'
  | 'entry_zone_upper'
  | 'entry_zone_lower'
  | 'too_close_to_barrier'
  | 'breached_upper'
  | 'breached_lower';

export interface BarrierScalperConfig {
  growthRate: GrowthRate;
  /** Fraction (0..100) of half-corridor measured inward from barrier that defines the entry zone */
  entryZonePct: number;
  /** Minimum fraction (0..100) of half-corridor kept away from barrier to avoid buying on a breach */
  minBreachBufferPct: number;
  /** Minimum net profit fraction (e.g., 0.01 = 1%) to allow risk-adjusted early profit scalp */
  minScalpNetProfitPct: number;
  /** Fraction (0..100) of half-corridor from barrier below which positive profit is locked in immediately */
  exitBarrierProximityPct: number;
  /** How often (ms) open contract sell offers are evaluated */
  exitIntervalMs: number;
  /** Estimated exit cost / spread allowance deducted from sell_price - buy_price */
  estimatedExitCost: number;
  /** How long (ms) a reference barrier quote stays usable before refreshing */
  referenceRefreshMs: number;
}

export interface BarrierReference {
  symbol: string;
  growthRate: GrowthRate;
  proposalId: string | null;
  referenceSpot: number;
  highBarrier: number;
  lowBarrier: number;
  halfCorridorAbs: number;
  barrierDistancePct: number;
  maximumTicks: number | null;
  fetchedAt: number;
  source: 'deriv_public' | 'deriv_auth';
}

export interface BarrierEvaluation {
  state: BarrierEntryState;
  direction: BarrierDirection;
  shouldAttemptEntry: boolean;
  isBreached: boolean;
  spot: number;
  highBarrier: number | null;
  lowBarrier: number | null;
  distToUpperAbs: number | null;
  distToLowerAbs: number | null;
  minBarrierDistAbs: number | null;
  minBarrierDistPct: number | null;
  /** 0% = touching barrier, 100% = dead center of corridor */
  corridorPositionPct: number | null;
  approachSpeed: number;
  approachSpeedRatio: number;
  reason: string;
}

export interface BarrierScalperSnapshot {
  engineMode: 'barrier_scalper';
  config: BarrierScalperConfig;
  reference: BarrierReference | null;
  evaluation: BarrierEvaluation | null;
  lastSellEvaluationAt: number | null;
  lastSellEvaluationReason: string | null;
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

export type StakeMode = 'auto_pct' | 'manual';

export interface StakeSettings {
  mode: TradingMode;
  stakeMode: StakeMode;
  manualStake: number | null;
  updatedAt: number | null;
}

export interface StakeAuditEntry {
  id: string;
  timestamp: number;
  mode: TradingMode;
  previousStakeMode: StakeMode;
  nextStakeMode: StakeMode;
  previousManualStake: number | null;
  nextManualStake: number | null;
  effectiveStake: number;
  currency: string;
  symbol: string;
  accountBalance: number;
  note: string;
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
  maxSymbolStake?: number | null;
  stakeMode?: StakeMode;
  manualStake?: number | null;
  stakeUpdatedAt?: number | null;
  dailyRemainingBudget?: number;
  weeklyRemainingBudget?: number;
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
  sellTransactionId?: string | null;
  lifecycleState?: ContractLifecycleState;
  settlementSource?: 'confirmed_sell' | 'deriv_settlement' | 'statement_reconciled' | 'poc_reconciled';
  // APEX 2.0 Strategy Intelligence metadata (optional for backward compatibility)
  strategyVersion?: string;
  entryScore?: number | null;
  entryDirection?: BarrierDirection;
  entryAdaptiveRegime?: AdaptiveRegime;
  entryMovementDirection?: BarrierMovementDirection;
  entryComponents?: StrategyScoreComponents | null;
  entryVolatility?: number | null;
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
  activity?: ContractActivityItem[];
  activitySummary?: ContractActivitySummary;
  latency?: LatencyMetrics;
  stakeAuditLog?: StakeAuditEntry[];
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
  latency?: LatencyMetrics;
  barrierScalper?: BarrierScalperSnapshot;
  strategyIntelligence?: StrategyIntelligenceSnapshot | null;
  strategyVersions?: StrategyVersionRecord[];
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
