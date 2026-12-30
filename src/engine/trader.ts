import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type {
  AccountModeSnapshot,
  AccountStats,
  AccountVerificationStatus,
  AccumulatorEvaluation,
  AnalyticsBundle,
  BarrierEvaluation,
  BarrierReference,
  BarrierScalperSnapshot,
  ContractActivityItem,
  ContractActivitySummary,
  EarlySaleDecision,
  EngineSnapshot,
  EnsembleDecision,
  ExecutionStatusSnapshot,
  GrowthRate,
  LatencyMetrics,
  OpenContractState,
  PendingSellRecord,
  ProposalPreviewResult,
  StakeAuditEntry,
  StakeMode,
  StakeSettings,
  StrategyDecisionEvent,
  StrategyIntelligenceSnapshot,
  Tick,
  TradingMode,
} from '../shared/types';
import { ALLOWED_GROWTH_RATES, loadEngineConfig, type EngineEnvConfig } from './config';
import { parseAndValidateQuote } from './accumulator';
import { buildStrategyVersionRecords, computeAnalyticsBundle } from './analytics';
import { evaluateBarrierEntryCondition } from './barrierScalper';
import { evaluateAdaptiveEntry, evaluateAdaptiveExit, STRATEGY_VERSION } from './strategyIntelligence';
import { createDerivOtpSession } from './derivAuth';
import { DerivWsClient, type DerivClientError, type DerivOpenContractData } from './derivClient';
import { EntryEngine, type ActivityEventPayload, type LatencyPatchPayload } from './entryEngine';
import { EngineLogger } from './logger';
import { MarketDataEngine } from './marketData';
import { RiskEngine } from './riskEngine';
import { EngineStore } from './store';

const MAX_ACTIVITY_ITEMS = 200;
const MAX_DECISION_HISTORY = 120;
const DECISION_EVENT_DEDUP_MS = 4000;
const EARLY_SALE_SIGNAL_DEDUP_MS = 5000;
const BARRIER_REFRESH_MIN_GAP_MS = 1500;

function createEmptyLatency(): LatencyMetrics {
  return {
    tickToSignalMs: null,
    signalToProposalMs: null,
    proposalToBuyMs: null,
    tickToExitDecisionMs: null,
    exitDecisionToConfirmedSaleMs: null,
    lastEvalCycleMs: null,
    avgEvalCycleMs: null,
    evalCount: 0,
    proposalRequestsTotal: 0,
    proposalRequestsSkipped: 0,
    updatedAt: Date.now(),
  };
}

interface AccountSlotRuntime {
  mode: TradingMode;
  token: string;
  store: EngineStore;
  riskEngine: RiskEngine;
  entryEngine: EntryEngine;
  authClient: DerivWsClient;
  authStatus: AccountModeSnapshot['authConnectionStatus'];
  authLastError: string | null;
  authLastHeartbeatAt: number | null;
  authReconnectTimer: NodeJS.Timeout | null;
  authReconnectAttempts: number;
  authSocketMode: 'none' | 'otp' | 'legacy';
  rejectedWrongType: boolean;
  accountAuthorized: boolean;
  accountIsVirtual: boolean;
  accountLoginId: string | null;
  accountBalance: number;
  accountCurrency: string;
  verificationStatus: AccountVerificationStatus;
  verifiedAt: number | null;
  verificationNote: string | null;
  automationEnabled: boolean;
  liveConfirmedAt: number | null;
  executionStatus: ExecutionStatusSnapshot;
  openContract: OpenContractState | null;
  lastEarlySale: EarlySaleDecision | null;
  sellInFlightContractIds: Set<string>;
  pendingSell: PendingSellRecord | null;
  reconcileInFlight: boolean;
  lastSellAttemptAt: number;
  lastSellAttemptByContract: Map<string, number>;
  signalledSellContractIds: Set<string>;
  pendingSellContractIds: Set<string>;
  confirmedSellContractIds: Set<string>;
  rejectedSellContractIds: Set<string>;
  timedOutSellContractIds: Set<string>;
  settledContractIds: Set<string>;
  awaitingReconciliationContractIds: Set<string>;
  closedContractIds: Set<string>;
  activity: ContractActivityItem[];
  activitySummary: ContractActivitySummary;
  latency: LatencyMetrics;
  evalCycleSamples: number[];
  lastProposalScanAt: number;
  pendingEvalTimer: NodeJS.Timeout | null;
  lastEarlySaleSignalKey: string | null;
  lastEarlySaleSignalAt: number;
  lastSellEvaluationAt: number | null;
  lastSellEvaluationReason: string | null;
  lastSellEvalEventAt: number;
  slotEvalInFlight: boolean;
  lastStrategyIntelligence: StrategyIntelligenceSnapshot | null;
  decisionHistory: StrategyDecisionEvent[];
  lastDecisionEventKey: string | null;
  lastDecisionEventAt: number;
}

export class ApexTradingOrchestrator {
  readonly config: EngineEnvConfig;
  readonly logger: EngineLogger;
  readonly marketData: MarketDataEngine;

  /** Public market-data WebSocket client (NO token ever sent on this socket). */
  readonly publicClient: DerivWsClient;

  /** Completely isolated DEMO and LIVE account runtimes (separate sockets, stores, risk states, journals). */
  private readonly slots: Record<TradingMode, AccountSlotRuntime>;

  /** Backwards-compatible references pointing to the DEMO slot. */
  readonly store: EngineStore;
  readonly riskEngine: RiskEngine;
  readonly entryEngine: EntryEngine;
  readonly authClient: DerivWsClient;

  private activeMode: TradingMode = 'demo';
  private running = false;
  private currentSymbol: string;
  private minSymbolStake: number | null = null;
  private maxSymbolStake: number | null = null;
  private supportedGrowthRates: GrowthRate[] = [...ALLOWED_GROWTH_RATES];

  private publicStatus: EngineSnapshot['connection']['status'] = 'disconnected';
  private publicReconnectAttempts = 0;
  private publicLastError: string | null = null;
  private publicLastHeartbeatAt: number | null = null;

  private lastEnsemble: EnsembleDecision | null = null;
  private lastAccumulator: AccumulatorEvaluation | null = null;
  private barrierReference: BarrierReference | null = null;
  private lastBarrierEval: BarrierEvaluation | null = null;
  private barrierRefreshInFlight = false;
  private lastBarrierRefreshAt = 0;
  private evalTimer: NodeJS.Timeout | null = null;
  private evalInFlight = false;
  private readonly snapshotListeners = new Set<(snap: EngineSnapshot) => void>();

  constructor(configOverride?: Partial<EngineEnvConfig>) {
    const base = loadEngineConfig();
    const demoToken = (
      configOverride?.derivDemoApiToken ??
      configOverride?.derivApiToken ??
      base.derivDemoApiToken
    ).trim();
    const liveToken = (configOverride?.derivLiveApiToken ?? base.derivLiveApiToken).trim();
    const allowLiveTrading = configOverride?.allowLiveTrading ?? base.allowLiveTrading;

    this.config = {
      ...base,
      ...configOverride,
      derivApiToken: demoToken,
      derivDemoApiToken: demoToken,
      derivLiveApiToken: liveToken,
      allowLiveTrading,
      // Never silently start in live mode; operator selects mode and confirms live separately
      tradingMode: 'demo',
    };
    this.currentSymbol = this.config.defaultSymbol;

    this.logger = new EngineLogger(this.config.dataDir);
    if (this.config.derivDemoApiToken) this.logger.registerSecret(this.config.derivDemoApiToken);
    if (this.config.derivLiveApiToken) this.logger.registerSecret(this.config.derivLiveApiToken);

    this.marketData = new MarketDataEngine(600, this.config.risk.maxTickStaleMs);

    // 1. Public tick WebSocket (zero auth credentials ever transmitted)
    this.publicClient = new DerivWsClient({
      label: 'public-feed',
      wsUrl: this.config.derivWsUrl,
      appId: this.config.derivAppId,
      logger: this.logger,
      events: {
        onStatus: (status, err, attempts) => {
          this.publicStatus = status;
          this.publicLastError = err;
          this.publicReconnectAttempts = attempts;
          this.marketData.setConnected(status === 'connected');
          if (status !== 'connected' && (this.slots.demo.automationEnabled || this.slots.live.automationEnabled)) {
            this.logger.warn('risk', `Public feed status changed to ${status} — pausing automated entries`);
          }
          this.broadcast();
        },
        onHeartbeat: (ts) => {
          this.publicLastHeartbeatAt = ts;
        },
        onTick: (tick) => this.handleIncomingTick(tick),
        onReconnected: () => {
          this.logger.info('system', 'Public feed reconnected — refreshing tick history & subscription');
          this.bootstrapSymbolData(this.currentSymbol).catch((err) => {
            this.logger.error('api', `Public feed resync failed: ${(err as Error).message}`);
          });
        },
      },
    });

    // 2. Two strictly isolated account slots: DEMO (engine-state.json) and LIVE (engine-state-live.json)
    this.slots = {
      demo: this.createSlot('demo', this.config.derivDemoApiToken, 'engine-state.json'),
      live: this.createSlot('live', this.config.derivLiveApiToken, 'engine-state-live.json'),
    };

    // Preserve direct legacy references pointing to the DEMO slot
    this.store = this.slots.demo.store;
    this.riskEngine = this.slots.demo.riskEngine;
    this.entryEngine = this.slots.demo.entryEngine;
    this.authClient = this.slots.demo.authClient;
  }

  private createSlot(mode: TradingMode, token: string, storeFilename: string): AccountSlotRuntime {
    const store = new EngineStore(this.config.dataDir, storeFilename);
    const riskEngine = new RiskEngine({
      config: this.config.risk,
      logger: this.logger,
      store,
      tradingMode: mode,
      liveAuthorized: false,
      initialBalance: 0,
      currency: 'USD',
    });

    const initialVerification: AccountVerificationStatus =
      mode === 'live' && !this.config.allowLiveTrading
        ? 'disabled_by_policy'
        : token
          ? 'unverified'
          : 'no_token';

    const initialNote =
      mode === 'live' && !this.config.allowLiveTrading
        ? 'Set ALLOW_LIVE_TRADING=true on the backend to enable LIVE account verification and authorization'
        : token
          ? `${mode === 'live' ? 'DERIV_LIVE_API_TOKEN' : 'DERIV_DEMO_API_TOKEN'} present — awaiting ${mode.toUpperCase()} account verification`
          : `Set ${mode === 'live' ? 'DERIV_LIVE_API_TOKEN' : 'DERIV_DEMO_API_TOKEN'} on the backend to verify a Deriv ${mode.toUpperCase()} account`;

    const slot: AccountSlotRuntime = {
      mode,
      token,
      store,
      riskEngine,
      entryEngine: null as unknown as EntryEngine,
      authClient: null as unknown as DerivWsClient,
      authStatus: 'disconnected',
      authLastError: null,
      authLastHeartbeatAt: null,
      authReconnectTimer: null,
      authReconnectAttempts: 0,
      authSocketMode: 'none',
      rejectedWrongType: false,
      accountAuthorized: false,
      accountIsVirtual: mode === 'demo',
      accountLoginId: null,
      accountBalance: 0,
      accountCurrency: 'USD',
      verificationStatus: initialVerification,
      verifiedAt: null,
      verificationNote: initialNote,
      automationEnabled: false,
      liveConfirmedAt: null,
      executionStatus: {
        stage: 'idle',
        message: `${mode.toUpperCase()} slot initialized — awaiting live feed and verified ${mode.toUpperCase()} account`,
        proposalId: null,
        growthRate: null,
        stake: null,
        barrierSafetyScore: null,
        contractId: null,
        updatedAt: Date.now(),
      },
      openContract: store.getState().openContract,
      lastEarlySale: null,
      sellInFlightContractIds: new Set<string>(),
      pendingSell: store.getPendingSell(),
      reconcileInFlight: false,
      lastSellAttemptAt: 0,
      lastSellAttemptByContract: new Map<string, number>(),
      signalledSellContractIds: new Set<string>(),
      pendingSellContractIds: new Set<string>(),
      confirmedSellContractIds: new Set<string>(),
      rejectedSellContractIds: new Set<string>(),
      timedOutSellContractIds: new Set<string>(),
      settledContractIds: new Set<string>(),
      awaitingReconciliationContractIds: new Set<string>(),
      closedContractIds: new Set<string>(store.getState().closedContractIds),
      activity: [],
      activitySummary: (() => {
        const closedTrades = store
          .getState()
          .trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
        const realisedPnl =
          Math.round(closedTrades.reduce((acc, t) => acc + (t.profit ?? 0), 0) * 100) / 100;
        const active = store.getState().openContract;
        const pending = store.getPendingSell();
        return {
          proposalsEvaluated: 0,
          proposalsValid: 0,
          proposalsRejected: 0,
          pendingBuys: 0,
          confirmedBuys: 0,
          activeContracts: active && !active.isSold ? 1 : 0,
          earlySaleSignals: 0,
          pendingSells: pending && pending.status === 'SELL_PENDING' ? 1 : 0,
          confirmedSales: 0,
          rejectedSells: 0,
          timedOutSells: pending && pending.status === 'SELL_TIMED_OUT' ? 1 : 0,
          settledContracts: 0,
          awaitingReconciliation:
            pending || (active && active.awaitingReconciliation) ? 1 : 0,
          closedContracts: closedTrades.length,
          realisedPnl,
        };
      })(),
      latency: createEmptyLatency(),
      evalCycleSamples: [],
      lastProposalScanAt: 0,
      pendingEvalTimer: null,
      lastEarlySaleSignalKey: null,
      lastEarlySaleSignalAt: 0,
      lastSellEvaluationAt: null,
      lastSellEvaluationReason: null,
      lastSellEvalEventAt: 0,
      slotEvalInFlight: false,
      lastStrategyIntelligence: null,
      decisionHistory: [],
      lastDecisionEventKey: null,
      lastDecisionEventAt: 0,
    };

    // Hydrate persisted closed contract metadata & pending sell recovery state on restart
    const persistedClosedMeta = store.getState().closedContractRecords ?? [];
    for (const meta of persistedClosedMeta) {
      if (meta.settledBy === 'confirmed_sell') {
        slot.confirmedSellContractIds.add(meta.contractId);
      } else {
        slot.settledContractIds.add(meta.contractId);
      }
    }
    if (slot.pendingSell) {
      const pCid = slot.pendingSell.contractId;
      if (slot.pendingSell.status === 'SELL_TIMED_OUT') {
        slot.timedOutSellContractIds.add(pCid);
        slot.awaitingReconciliationContractIds.add(pCid);
      } else {
        // Restart occurred while a sell was pending: never assume failed or succeeded — reconcile first!
        slot.awaitingReconciliationContractIds.add(pCid);
        if (slot.openContract && slot.openContract.contractId === pCid) {
          slot.openContract.lifecycleState = 'SELL_PENDING';
          slot.openContract.awaitingReconciliation = true;
          slot.openContract.emergencyMonitoring = true;
        }
      }
      this.syncSellSummaryCounters(slot);
    }

    slot.entryEngine = new EntryEngine({
      marketData: this.marketData,
      riskEngine,
      store,
      logger: this.logger,
      onStatus: (status) => {
        slot.executionStatus = status;
      },
      onActivity: (event) => {
        this.recordActivity(slot, event);
      },
      onLatency: (patch) => {
        this.updateLatency(slot, patch);
      },
    });

    riskEngine.setOpenContractsCount(slot.openContract && !slot.openContract.isSold ? 1 : 0);

    slot.authClient = new DerivWsClient({
      label: `${mode}-auth`,
      wsUrl: this.config.derivWsUrl,
      appId: this.config.derivAppId,
      logger: this.logger,
      skipAutoReconnect: this.config.derivAuthMode !== 'legacy_ws',
      events: {
        onStatus: (status, err) => {
          slot.authStatus = status;
          slot.authLastError = err;
          if (status !== 'connected') {
            slot.accountAuthorized = false;
            slot.riskEngine.setDemoVerified(false);
            if (slot.verificationStatus === 'verified_demo' || slot.verificationStatus === 'verified_live') {
              slot.verificationStatus = 'unverified';
              slot.verificationNote = `${mode.toUpperCase()} authenticated connection dropped — re-verification pending on reconnect`;
            }
            if (
              status === 'disconnected' &&
              this.running &&
              slot.token &&
              !slot.rejectedWrongType &&
              (mode === 'demo' || this.config.allowLiveTrading) &&
              this.config.derivAuthMode !== 'legacy_ws'
            ) {
              this.scheduleSlotReconnect(slot);
            }
          } else {
            slot.authReconnectAttempts = 0;
            this.clearSlotReconnectTimer(slot);
          }
          this.broadcast();
        },
        onHeartbeat: (ts) => {
          slot.authLastHeartbeatAt = ts;
        },
        onOpenContract: (data) => this.handleOpenContractUpdate(slot, data),
        onBalance: (balance, currency) => {
          slot.accountBalance = balance;
          slot.accountCurrency = currency;
          slot.riskEngine.setAccountBalance(balance, currency);
          this.broadcast();
        },
        onReconnected: () => {
          if (slot.token && !slot.rejectedWrongType && slot.authSocketMode === 'legacy') {
            this.logger.info('system', `${mode.toUpperCase()} Deriv socket reconnected — re-verifying & reconciling`);
            this.verifyAccountAndReconcile(mode).catch((err) => {
              this.logger.error('system', `${mode.toUpperCase()} reconnect reconciliation failed: ${(err as Error).message}`);
            });
          }
        },
      },
    });

    return slot;
  }

  private clearSlotReconnectTimer(slot: AccountSlotRuntime): void {
    if (slot.authReconnectTimer) {
      clearTimeout(slot.authReconnectTimer);
      slot.authReconnectTimer = null;
    }
  }

  private clearSlotEvalTimer(slot: AccountSlotRuntime): void {
    if (slot.pendingEvalTimer) {
      clearTimeout(slot.pendingEvalTimer);
      slot.pendingEvalTimer = null;
    }
  }

  private syncSellSummaryCounters(slot: AccountSlotRuntime): void {
    const s = slot.activitySummary;
    s.earlySaleSignals = slot.signalledSellContractIds.size;
    s.pendingSells = slot.pendingSellContractIds.size;
    s.confirmedSales = slot.confirmedSellContractIds.size;
    s.rejectedSells = slot.rejectedSellContractIds.size;
    s.timedOutSells = slot.timedOutSellContractIds.size;
    s.settledContracts = slot.settledContractIds.size;
    s.awaitingReconciliation = slot.awaitingReconciliationContractIds.size;
    s.closedContracts = slot.closedContractIds.size;
    s.activeContracts = slot.openContract && !slot.openContract.isSold ? 1 : 0;
  }

  private recordActivity(slot: AccountSlotRuntime, event: ActivityEventPayload): void {
    const item: ContractActivityItem = {
      ...event,
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      mode: slot.mode,
    };
    slot.activity.unshift(item);
    if (slot.activity.length > MAX_ACTIVITY_ITEMS) {
      slot.activity.length = MAX_ACTIVITY_ITEMS;
    }

    const s = slot.activitySummary;
    switch (event.status) {
      case 'proposal_valid':
        s.proposalsEvaluated += 1;
        s.proposalsValid += 1;
        break;
      case 'proposal_rejected':
        if (event.source === 'deriv_api') {
          s.proposalsEvaluated += 1;
        }
        s.proposalsRejected += 1;
        break;
      case 'proposal_error':
        s.proposalsEvaluated += 1;
        s.proposalsRejected += 1;
        break;
      case 'barrier_touch':
      case 'barrier_breach':
      case 'sell_evaluated':
      case 'reconciliation_required':
      case 'reconciled':
        // Logged directly in the activity feed; sell/reconciliation counts come from unique contract ID sets
        break;
      case 'buy_pending':
        s.pendingBuys += 1;
        break;
      case 'buy_confirmed':
        s.pendingBuys = Math.max(0, s.pendingBuys - 1);
        s.confirmedBuys += 1;
        break;
      case 'buy_failed':
        s.pendingBuys = Math.max(0, s.pendingBuys - 1);
        break;
      case 'early_sale_signal':
        if (event.contractId) slot.signalledSellContractIds.add(event.contractId);
        break;
      case 'sell_pending':
        if (event.contractId) slot.pendingSellContractIds.add(event.contractId);
        break;
      case 'sell_confirmed':
        if (event.contractId) {
          slot.pendingSellContractIds.delete(event.contractId);
          slot.confirmedSellContractIds.add(event.contractId);
        }
        break;
      case 'sell_rejected':
      case 'sell_failed':
        if (event.contractId) {
          slot.pendingSellContractIds.delete(event.contractId);
          slot.rejectedSellContractIds.add(event.contractId);
        }
        break;
      case 'sell_timed_out':
        if (event.contractId) {
          slot.pendingSellContractIds.delete(event.contractId);
          slot.timedOutSellContractIds.add(event.contractId);
        }
        break;
      case 'settled':
        if (event.contractId) {
          slot.pendingSellContractIds.delete(event.contractId);
          slot.settledContractIds.add(event.contractId);
        }
        break;
      case 'closed':
        if (event.contractId) slot.closedContractIds.add(event.contractId);
        if (event.realisedPnl !== null && Number.isFinite(event.realisedPnl)) {
          s.realisedPnl = Math.round((s.realisedPnl + event.realisedPnl) * 100) / 100;
        }
        break;
    }
    this.syncSellSummaryCounters(slot);
  }

  private updateLatency(slot: AccountSlotRuntime, patch: LatencyPatchPayload): void {
    const l = slot.latency;
    if (patch.tickToSignalMs !== undefined) l.tickToSignalMs = patch.tickToSignalMs;
    if (patch.signalToProposalMs !== undefined) l.signalToProposalMs = patch.signalToProposalMs;
    if (patch.proposalToBuyMs !== undefined) l.proposalToBuyMs = patch.proposalToBuyMs;
    if (patch.tickToExitDecisionMs !== undefined) l.tickToExitDecisionMs = patch.tickToExitDecisionMs;
    if (patch.exitDecisionToConfirmedSaleMs !== undefined) {
      l.exitDecisionToConfirmedSaleMs = patch.exitDecisionToConfirmedSaleMs;
    }
    if (patch.proposalSentDelta) l.proposalRequestsTotal += patch.proposalSentDelta;
    if (patch.proposalSkippedDelta) l.proposalRequestsSkipped += patch.proposalSkippedDelta;
    l.updatedAt = Date.now();
  }

  private recordEvalCycle(slot: AccountSlotRuntime, durationMs: number): void {
    const rounded = Math.round(durationMs * 100) / 100;
    slot.evalCycleSamples.push(rounded);
    if (slot.evalCycleSamples.length > 50) {
      slot.evalCycleSamples.shift();
    }
    const avg =
      slot.evalCycleSamples.reduce((acc, v) => acc + v, 0) / slot.evalCycleSamples.length;
    slot.latency.lastEvalCycleMs = rounded;
    slot.latency.avgEvalCycleMs = Math.round(avg * 100) / 100;
    slot.latency.evalCount += 1;
    slot.latency.updatedAt = Date.now();
  }

  private scheduleSlotEvaluation(slot: AccountSlotRuntime, delayMs = 100): void {
    if (!this.running || slot.pendingEvalTimer || slot.slotEvalInFlight) return;
    slot.pendingEvalTimer = setTimeout(() => {
      slot.pendingEvalTimer = null;
      if (!this.running || this.evalInFlight) return;
      const dq = this.marketData.assessQuality(this.currentSymbol);
      this.evaluateSlot(slot, dq).catch((err) => {
        this.logger.error('system', `[${slot.mode.toUpperCase()}] Event-driven eval error: ${(err as Error).message}`);
      });
    }, delayMs);
  }

  private scheduleSlotReconnect(slot: AccountSlotRuntime): void {
    if (slot.authReconnectTimer || !this.running || slot.rejectedWrongType) return;
    if (slot.mode === 'live' && !this.config.allowLiveTrading) return;
    const delayMs = Math.min(30000, 2000 * Math.pow(2, Math.min(slot.authReconnectAttempts, 4)));
    slot.authReconnectAttempts += 1;
    slot.authReconnectTimer = setTimeout(() => {
      slot.authReconnectTimer = null;
      if (!this.running || slot.rejectedWrongType || !slot.token) return;
      this.verifyAccountAndReconcile(slot.mode).catch((err) => {
        this.logger.error('api', `Scheduled ${slot.mode.toUpperCase()} auth reconnect failed: ${(err as Error).message}`);
      });
    }, delayMs);
  }

  onSnapshot(listener: (snap: EngineSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  getActiveMode(): TradingMode {
    return this.activeMode;
  }

  getSlotStore(mode: TradingMode): EngineStore {
    return this.slots[mode === 'live' ? 'live' : 'demo'].store;
  }

  getSlotRiskEngine(mode: TradingMode): RiskEngine {
    return this.slots[mode === 'live' ? 'live' : 'demo'].riskEngine;
  }

  getStakeSettings(mode: TradingMode = this.activeMode): {
    mode: TradingMode;
    settings: StakeSettings;
    effectiveStake: number;
    minSymbolStake: number | null;
    maxSymbolStake: number | null;
    accountBalance: number;
    currency: string;
    dailyRemainingBudget: number;
    weeklyRemainingBudget: number;
    stakeTargetPct: number;
    hasOpenContract: boolean;
    auditLog: StakeAuditEntry[];
  } {
    const targetMode: TradingMode = mode === 'live' ? 'live' : 'demo';
    const slot = this.slots[targetMode];
    const snap = slot.riskEngine.getSnapshot(this.minSymbolStake, undefined, this.maxSymbolStake);
    return {
      mode: targetMode,
      settings: slot.riskEngine.getStakeSettings(),
      effectiveStake: snap.plannedStake,
      minSymbolStake: this.minSymbolStake,
      maxSymbolStake: this.maxSymbolStake,
      accountBalance: slot.accountBalance,
      currency: slot.accountCurrency,
      dailyRemainingBudget: snap.dailyRemainingBudget ?? slot.riskEngine.getRemainingDailyBudget(),
      weeklyRemainingBudget: snap.weeklyRemainingBudget ?? slot.riskEngine.getRemainingWeeklyBudget(),
      stakeTargetPct: slot.riskEngine.getConfig().stakeTargetPct,
      hasOpenContract: Boolean(slot.openContract && !slot.openContract.isSold),
      auditLog: slot.store.getStakeAuditLog(20),
    };
  }

  setStakeSettings(params: {
    mode: TradingMode;
    stakeMode: StakeMode;
    manualStake: number | null;
  }): {
    ok: boolean;
    message: string;
    reasons: string[];
    settings: StakeSettings;
    effectiveStake: number;
    auditEntry?: StakeAuditEntry;
  } {
    const targetMode: TradingMode = params.mode === 'live' ? 'live' : 'demo';
    const slot = this.slots[targetMode];
    const hasOpenContract = Boolean(slot.openContract && !slot.openContract.isSold);
    const res = slot.riskEngine.setStakeSettings({
      stakeMode: params.stakeMode,
      manualStake: params.manualStake,
      minSymbolStake: this.minSymbolStake,
      maxSymbolStake: this.maxSymbolStake,
      symbol: this.currentSymbol,
      hasOpenContract,
    });
    if (!res.ok) {
      return {
        ok: false,
        message: res.reasons.join(' '),
        reasons: res.reasons,
        settings: res.settings,
        effectiveStake: slot.riskEngine.computePlannedStake(),
      };
    }
    this.barrierReference = null;
    this.broadcast();
    const effective = slot.riskEngine.computePlannedStake();
    const label =
      res.settings.stakeMode === 'manual'
        ? `${effective.toFixed(2)} ${slot.accountCurrency} (manual)`
        : `${effective.toFixed(2)} ${slot.accountCurrency} (auto ${(slot.riskEngine.getConfig().stakeTargetPct * 100).toFixed(2)}%)`;
    const openNote = hasOpenContract ? ' Applies to NEW trades only; open contract unchanged.' : '';
    return {
      ok: true,
      message: `${targetMode.toUpperCase()} stake saved: ${label}.${openNote}`,
      reasons: [],
      settings: res.settings,
      effectiveStake: effective,
      auditEntry: res.auditEntry,
    };
  }

  setActiveMode(mode: TradingMode): { ok: boolean; mode: TradingMode; message: string } {
    const next: TradingMode = mode === 'live' ? 'live' : 'demo';
    this.activeMode = next;
    // Switching view NEVER enables automation automatically
    this.logger.info('system', `Active dashboard view switched to ${next.toUpperCase()} (automation unchanged)`);
    this.broadcast();
    return {
      ok: true,
      mode: next,
      message: `Switched view to ${next.toUpperCase()} account slot (automation remains unchanged).`,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.logger.info(
      'system',
      `Starting APEX Engine (app_id=${this.config.derivAppId}, symbol=${this.currentSymbol}, demoToken=${Boolean(this.config.derivDemoApiToken)}, liveToken=${Boolean(this.config.derivLiveApiToken)}, allowLive=${this.config.allowLiveTrading})`
    );

    // Connect public feed independently of account auth
    try {
      await this.publicClient.connect();
      await this.bootstrapSymbolData(this.currentSymbol);
    } catch (err) {
      this.logger.error('api', `Initial public feed connection failed (retrying): ${(err as Error).message}`);
    }

    // Verify DEMO slot on startup if token configured
    if (this.slots.demo.token) {
      try {
        await this.verifyAccountAndReconcile('demo');
      } catch (err) {
        this.slots.demo.verificationStatus = 'failed';
        this.slots.demo.verificationNote = `DEMO auth failed: ${(err as Error).message}`;
        this.logger.error('api', this.slots.demo.verificationNote);
      }
    }

    // Verify LIVE slot READ-ONLY on startup ONLY when BOTH ALLOW_LIVE_TRADING=true AND DERIV_LIVE_API_TOKEN are set.
    // Never authorizes or starts live automated trading automatically!
    if (this.config.allowLiveTrading && this.slots.live.token) {
      try {
        await this.verifyAccountAndReconcile('live');
      } catch (err) {
        this.slots.live.verificationStatus = 'failed';
        this.slots.live.verificationNote = `LIVE auth failed: ${(err as Error).message}`;
        this.logger.error('api', this.slots.live.verificationNote);
      }
    }

    this.evalTimer = setInterval(() => {
      this.runEvaluationCycle().catch((err) => {
        this.logger.error('system', `Evaluation cycle error: ${(err as Error).message}`);
      });
    }, 2000);

    this.broadcast();
  }

  stop(): void {
    this.running = false;
    for (const slot of [this.slots.demo, this.slots.live]) {
      slot.automationEnabled = false;
      this.clearSlotReconnectTimer(slot);
      this.clearSlotEvalTimer(slot);
      slot.authClient.disconnect();
    }
    if (this.evalTimer) {
      clearInterval(this.evalTimer);
      this.evalTimer = null;
    }
    this.publicClient.disconnect();
    this.logger.info('system', 'APEX Engine stopped');
    this.broadcast();
  }

  async verifyDemoAccountAndReconcile(): Promise<{ ok: boolean; message: string; status: AccountVerificationStatus }> {
    return this.verifyAccountAndReconcile('demo');
  }

  async verifyLiveAccountAndReconcile(): Promise<{ ok: boolean; message: string; status: AccountVerificationStatus }> {
    return this.verifyAccountAndReconcile('live');
  }

  async verifyAccountAndReconcile(
    mode: TradingMode
  ): Promise<{ ok: boolean; message: string; status: AccountVerificationStatus }> {
    const slot = this.slots[mode === 'live' ? 'live' : 'demo'];
    this.clearSlotReconnectTimer(slot);

    if (mode === 'live' && !this.config.allowLiveTrading) {
      slot.verificationStatus = 'disabled_by_policy';
      slot.verificationNote =
        'LIVE trading is disabled by backend policy. Set ALLOW_LIVE_TRADING=true on Railway/backend to enable LIVE verification.';
      slot.accountAuthorized = false;
      slot.riskEngine.setDemoVerified(false);
      slot.riskEngine.setLiveAuthorized(false);
      this.broadcast();
      return { ok: false, message: slot.verificationNote, status: 'disabled_by_policy' };
    }

    if (!slot.token) {
      slot.verificationStatus = 'no_token';
      slot.verificationNote = `No ${mode === 'live' ? 'DERIV_LIVE_API_TOKEN' : 'DERIV_DEMO_API_TOKEN'} configured on backend.`;
      slot.riskEngine.setDemoVerified(false);
      this.broadcast();
      return { ok: false, message: slot.verificationNote, status: 'no_token' };
    }

    if (slot.rejectedWrongType) {
      return {
        ok: false,
        message: slot.verificationNote || `${mode.toUpperCase()} account permanently rejected due to wrong account type.`,
        status: slot.verificationStatus,
      };
    }

    slot.verificationStatus = 'verifying';
    slot.verificationNote = `Verifying Deriv ${mode.toUpperCase()} account identity via backend token...`;
    this.broadcast();

    const isModernPublicWs = /\/trading\/v1\/options\/ws\//i.test(this.config.derivWsUrl);
    const shouldTryOtp =
      this.config.derivAuthMode === 'otp_rest' ||
      (this.config.derivAuthMode === 'auto' && (isModernPublicWs || !/websockets\/v3/i.test(this.config.derivWsUrl)));

    let lastOtpError: string | null = null;

    if (shouldTryOtp) {
      const otpRes = await createDerivOtpSession({
        targetMode: mode,
        restBaseUrl: this.config.derivRestBaseUrl,
        appId: this.config.derivAppId,
        token: slot.token,
      });

      if (otpRes.ok) {
        try {
          const otpMatch = otpRes.wsUrl.match(/[?&]otp=([^&]+)/i);
          if (otpMatch?.[1]) {
            this.logger.registerSecret(decodeURIComponent(otpMatch[1]));
          }
          slot.authSocketMode = 'otp';
          slot.authClient.disconnect();
          await slot.authClient.connect(otpRes.wsUrl);

          const bal = await slot.authClient.getBalance();
          await slot.authClient.subscribeBalance().catch(() => {});

          slot.accountLoginId = otpRes.account.accountId;
          slot.accountBalance = bal.balance;
          slot.accountCurrency = bal.currency || otpRes.account.currency;
          slot.accountIsVirtual = mode === 'demo';
          slot.rejectedWrongType = false;
          slot.accountAuthorized = true;
          slot.verificationStatus = mode === 'live' ? 'verified_live' : 'verified_demo';
          slot.verifiedAt = Date.now();
          slot.verificationNote = `Verified Deriv ${mode.toUpperCase()} account ${otpRes.account.accountId} via Options API OTP (${slot.accountCurrency})`;
          slot.riskEngine.setDemoVerified(true);
          slot.riskEngine.setAccountBalance(slot.accountBalance, slot.accountCurrency);
          this.logger.info('api', slot.verificationNote);

          const reconcileRes = await this.reconcileOpenContracts(mode);
          this.broadcast();
          return {
            ok: true,
            message: reconcileRes.ok
              ? slot.verificationNote
              : `${slot.verificationNote}, reconciliation pending: ${reconcileRes.message}`,
            status: slot.verificationStatus,
          };
        } catch (err) {
          slot.accountAuthorized = false;
          slot.riskEngine.setDemoVerified(false);
          slot.verificationStatus = 'failed';
          slot.verificationNote = `${mode.toUpperCase()} OTP WebSocket failed: ${(err as Error).message}`;
          this.logger.error('api', slot.verificationNote);
          this.broadcast();
          return { ok: false, message: slot.verificationNote, status: 'failed' };
        }
      }

      if (otpRes.reason === 'rejected_live' || otpRes.reason === 'rejected_wrong_type') {
        slot.rejectedWrongType = true;
        slot.accountAuthorized = false;
        slot.automationEnabled = false;
        slot.riskEngine.setDemoVerified(false);
        if (mode === 'live') slot.riskEngine.setLiveAuthorized(false);
        slot.verificationStatus = otpRes.reason;
        slot.verificationNote = otpRes.message;
        slot.riskEngine.triggerEmergencyShutdown(slot.verificationNote);
        slot.authClient.disconnect();
        this.broadcast();
        return { ok: false, message: slot.verificationNote, status: otpRes.reason };
      }

      lastOtpError = otpRes.message;
      if (this.config.derivAuthMode === 'otp_rest' || isModernPublicWs) {
        slot.accountAuthorized = false;
        slot.riskEngine.setDemoVerified(false);
        slot.verificationStatus = 'failed';
        slot.verificationNote = `${mode.toUpperCase()} verification failed: ${otpRes.message}`;
        this.logger.error('api', slot.verificationNote);
        this.broadcast();
        return { ok: false, message: slot.verificationNote, status: 'failed' };
      }
    }

    // Legacy WebSocket v3 authorize flow (mock tests or explicit DERIV_AUTH_MODE=legacy_ws)
    try {
      slot.authSocketMode = 'legacy';
      if (!slot.authClient.isOpen()) {
        await slot.authClient.connect(this.config.derivWsUrl);
      }
      const auth = await slot.authClient.authorize(slot.token);
      const isVirtualFlag = auth.is_virtual === 1;
      const isVirtualLoginId = /^VR/i.test(auth.loginid.trim());
      const matchesDemo = isVirtualFlag && isVirtualLoginId;
      const matchesLive = !isVirtualFlag && !isVirtualLoginId;

      slot.accountLoginId = auth.loginid;
      slot.accountBalance = auth.balance;
      slot.accountCurrency = auth.currency;
      slot.accountIsVirtual = matchesDemo;

      if ((mode === 'demo' && !matchesDemo) || (mode === 'live' && !matchesLive)) {
        const rejectStatus: AccountVerificationStatus =
          mode === 'demo' ? 'rejected_live' : 'rejected_wrong_type';
        slot.rejectedWrongType = true;
        slot.accountAuthorized = false;
        slot.automationEnabled = false;
        slot.riskEngine.setDemoVerified(false);
        if (mode === 'live') slot.riskEngine.setLiveAuthorized(false);
        slot.verificationStatus = rejectStatus;
        slot.verificationNote = `REJECTED: Account ${auth.loginid} does not match ${mode.toUpperCase()} slot. Cross-mode execution blocked.`;
        slot.riskEngine.triggerEmergencyShutdown(slot.verificationNote);
        slot.authClient.disconnect();
        this.broadcast();
        return { ok: false, message: slot.verificationNote, status: rejectStatus };
      }

      slot.rejectedWrongType = false;
      slot.accountAuthorized = true;
      slot.verificationStatus = mode === 'live' ? 'verified_live' : 'verified_demo';
      slot.verifiedAt = Date.now();
      slot.verificationNote = `Verified Deriv ${mode.toUpperCase()} account ${auth.loginid} (${auth.currency})`;
      slot.riskEngine.setDemoVerified(true);
      slot.riskEngine.setAccountBalance(auth.balance, auth.currency);

      await slot.authClient.subscribeBalance();
      this.logger.info('api', slot.verificationNote);

      const reconcileRes = await this.reconcileOpenContracts(mode);
      this.broadcast();
      return {
        ok: true,
        message: reconcileRes.ok
          ? slot.verificationNote
          : `${slot.verificationNote}, reconciliation pending: ${reconcileRes.message}`,
        status: slot.verificationStatus,
      };
    } catch (err) {
      slot.accountAuthorized = false;
      slot.riskEngine.setDemoVerified(false);
      slot.verificationStatus = 'failed';
      const detail = lastOtpError ? `${(err as Error).message} (OTP flow: ${lastOtpError})` : (err as Error).message;
      slot.verificationNote = `${mode.toUpperCase()} verification failed: ${detail}`;
      this.logger.error('api', slot.verificationNote);
      this.broadcast();
      return { ok: false, message: slot.verificationNote, status: 'failed' };
    }
  }

  authorizeLiveTrading(params: {
    confirmationText: string;
    acknowledgedRisk: boolean;
  }): { ok: boolean; message: string } {
    const live = this.slots.live;
    if (!this.config.allowLiveTrading) {
      return {
        ok: false,
        message: 'Backend ALLOW_LIVE_TRADING is false. Set ALLOW_LIVE_TRADING=true on Railway to authorize LIVE trading.',
      };
    }
    if (!params.acknowledgedRisk) {
      return {
        ok: false,
        message: 'Explicit real-money risk acknowledgment checkbox is required.',
      };
    }
    if (live.verificationStatus !== 'verified_live' || !live.accountAuthorized || live.accountIsVirtual) {
      return {
        ok: false,
        message: 'A verified Deriv REAL account is required before authorizing LIVE trading. Run Verify Live first.',
      };
    }
    if (live.riskEngine.getSnapshot().emergencyShutdown) {
      return {
        ok: false,
        message: 'Cannot authorize LIVE trading while emergency shutdown is active. Run Manual Restart for LIVE first.',
      };
    }
    if (live.riskEngine.isExecutionUncertain()) {
      return {
        ok: false,
        message: 'Cannot authorize LIVE trading while execution uncertainty is active. Reconcile LIVE account first.',
      };
    }
    const res = live.riskEngine.authorizeLiveTrading(true, params.confirmationText);
    if (res.ok) {
      live.liveConfirmedAt = Date.now();
      // Authorization NEVER starts automation automatically; operator must explicitly click Start LIVE.
      live.automationEnabled = false;
      this.logger.warn('risk', `LIVE trading authorized for real account ${live.accountLoginId} (automation remains OFF until explicit Start LIVE)`);
      this.broadcast();
    }
    return res;
  }

  revokeLiveAuthorization(): { ok: boolean; message: string } {
    const live = this.slots.live;
    live.automationEnabled = false;
    live.liveConfirmedAt = null;
    const res = live.riskEngine.authorizeLiveTrading(false);
    this.broadcast();
    return res;
  }

  private isContractNotFoundError(err: unknown): boolean {
    const e = err as DerivClientError | undefined;
    const code = e?.derivCode ?? '';
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /ContractNotFound|InvalidContractID/i.test(code) || /ContractNotFound|InvalidContractID|not found among your open positions/i.test(msg);
  }

  private isTimeoutError(err: unknown): boolean {
    const e = err as DerivClientError | undefined;
    if (e?.errorKind === 'timeout' || e?.derivCode === 'Timeout') return true;
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /\btimeout\b|timed out/i.test(msg);
  }

  private clearPendingSellForContract(slot: AccountSlotRuntime, contractId: string): void {
    slot.pendingSellContractIds.delete(contractId);
    slot.awaitingReconciliationContractIds.delete(contractId);
    if (slot.pendingSell?.contractId === contractId) {
      slot.pendingSell = null;
      slot.store.setPendingSell(null);
    }
    this.syncSellSummaryCounters(slot);
  }

  /**
   * Authoritatively reconciles a single contract against Deriv's open positions,
   * proposal_open_contract, and transaction statement history.
   * NEVER assumes ContractNotFound is a sale or a full-stake loss.
   */
  private async reconcileSingleContract(
    slot: AccountSlotRuntime,
    contractId: string,
    trigger: string,
    portfolioIds?: Set<string>
  ): Promise<{ resolved: boolean; status: 'open' | 'closed' | 'unresolved'; message: string }> {
    if (slot.store.hasClosedContractId(contractId)) {
      this.clearPendingSellForContract(slot, contractId);
      if (slot.openContract?.contractId === contractId) {
        slot.openContract = null;
        slot.store.setOpenContract(null);
        slot.riskEngine.setOpenContractsCount(0);
      }
      this.syncSellSummaryCounters(slot);
      return { resolved: true, status: 'closed', message: `Contract #${contractId} already finalized` };
    }

    const baseContract =
      slot.openContract?.contractId === contractId ? slot.openContract : null;
    const existingTrade = slot.store.getState().trades.find((t) => t.contractId === contractId);

    // 1. Check authoritative proposal_open_contract snapshot first
    try {
      const poc = await slot.authClient.getOpenContractSnapshot(contractId);
      const isSold =
        (Boolean(poc.is_sold) && Number(poc.is_sold) !== 0) ||
        poc.status === 'won' ||
        poc.status === 'lost' ||
        poc.status === 'sold';
      this.handleOpenContractUpdate(slot, poc);
      this.recordActivity(slot, {
        status: 'reconciled',
        symbol: baseContract?.symbol ?? existingTrade?.symbol ?? this.currentSymbol,
        contractId,
        proposalId: baseContract?.proposalId ?? existingTrade?.proposalId ?? null,
        clientOrderId: baseContract?.clientOrderId ?? existingTrade?.clientOrderId ?? null,
        growthRate: baseContract?.growthRate ?? existingTrade?.growthRate ?? null,
        stake: baseContract?.buyPrice ?? existingTrade?.stake ?? null,
        entryPrice: baseContract?.buyPrice ?? existingTrade?.stake ?? null,
        sellPrice: poc.bid_price !== undefined ? Number(poc.bid_price) : (poc.sell_price !== undefined ? Number(poc.sell_price) : null),
        unrealisedPnl: null,
        realisedPnl: isSold ? Number(poc.profit ?? 0) : null,
        currency: baseContract?.currency ?? slot.accountCurrency,
        durationSec: baseContract ? Math.max(0, Math.round((Date.now() - baseContract.entryTime) / 1000)) : null,
        barrierDistancePct: null,
        momentumRatio: null,
        reason: `Reconciled #${contractId} via proposal_open_contract (${trigger}): status=${poc.status ?? (isSold ? 'sold' : 'open')}`,
        source: 'deriv_api',
      });
      return {
        resolved: true,
        status: isSold ? 'closed' : 'open',
        message: `Reconciled #${contractId} as ${isSold ? 'closed' : 'open'} via proposal_open_contract`,
      };
    } catch (pocErr) {
      const pocMsg = (pocErr as Error).message;
      this.logger.warn(
        'system',
        `[${slot.mode.toUpperCase()}] POC reconciliation unavailable for #${contractId} (${trigger}): ${pocMsg}`
      );
    }

    // 2. Check portfolio membership (if not already provided)
    let openInPortfolio = portfolioIds ? portfolioIds.has(contractId) : false;
    if (!portfolioIds) {
      try {
        const portfolio = await slot.authClient.getPortfolio();
        openInPortfolio = portfolio.some((c) => String(c.contract_id) === contractId);
      } catch {
        // Proceed to statement check
      }
    }

    if (openInPortfolio) {
      if (baseContract) {
        baseContract.awaitingReconciliation = false;
        baseContract.reconciledAt = Date.now();
        baseContract.emergencyMonitoring = true;
        if (baseContract.lifecycleState === 'SELL_TIMED_OUT') {
          // Safe to clear timeout lock once Deriv confirms contract is still genuinely open
          baseContract.lifecycleState = 'ACTIVE';
        }
        slot.store.setOpenContract(baseContract);
      }
      this.clearPendingSellForContract(slot, contractId);
      slot.riskEngine.setOpenContractsCount(1);
      this.recordActivity(slot, {
        status: 'reconciled',
        symbol: baseContract?.symbol ?? existingTrade?.symbol ?? this.currentSymbol,
        contractId,
        proposalId: baseContract?.proposalId ?? existingTrade?.proposalId ?? null,
        clientOrderId: baseContract?.clientOrderId ?? existingTrade?.clientOrderId ?? null,
        growthRate: baseContract?.growthRate ?? existingTrade?.growthRate ?? null,
        stake: baseContract?.buyPrice ?? existingTrade?.stake ?? null,
        entryPrice: baseContract?.buyPrice ?? existingTrade?.stake ?? null,
        sellPrice: null,
        unrealisedPnl: null,
        realisedPnl: null,
        currency: baseContract?.currency ?? slot.accountCurrency,
        durationSec: baseContract ? Math.max(0, Math.round((Date.now() - baseContract.entryTime) / 1000)) : null,
        barrierDistancePct: null,
        momentumRatio: null,
        reason: `Reconciled #${contractId} (${trigger}): confirmed still open in Deriv portfolio`,
        source: 'deriv_api',
      });
      return { resolved: true, status: 'open', message: `Contract #${contractId} is still open in Deriv portfolio` };
    }

    // 3. Authoritative check via Deriv statement (transaction history)
    try {
      const txns = await slot.authClient.getStatement({ limit: 50, contractId });
      const sellTxn = txns.find((t) => String(t.action_type ?? '').toLowerCase() === 'sell');
      if (sellTxn) {
        const buyTxn = txns.find((t) => String(t.action_type ?? '').toLowerCase() === 'buy');
        const buyPrice =
          baseContract?.buyPrice ??
          existingTrade?.stake ??
          (buyTxn ? Math.abs(buyTxn.amount) : 0);
        const soldFor = Number(sellTxn.amount ?? 0);
        const profit = Math.round((soldFor - buyPrice) * 100) / 100;
        const settledBy: 'confirmed_sell' | 'deriv_settlement' =
          slot.pendingSell?.contractId === contractId && soldFor > 0
            ? 'confirmed_sell'
            : 'deriv_settlement';
        this.finalizeContractClosed(slot, {
          contractId,
          symbol: baseContract?.symbol ?? existingTrade?.symbol ?? this.currentSymbol,
          proposalId: baseContract?.proposalId ?? existingTrade?.proposalId ?? '',
          clientOrderId: baseContract?.clientOrderId ?? existingTrade?.clientOrderId ?? '',
          growthRate: baseContract?.growthRate ?? existingTrade?.growthRate ?? 0.01,
          currency: baseContract?.currency ?? existingTrade?.currency ?? slot.accountCurrency,
          buyPrice,
          soldFor,
          profit,
          exitSpot: baseContract?.currentSpot ?? existingTrade?.exitSpot ?? null,
          ticksPassed: baseContract?.tickPassed ?? existingTrade?.ticksPassed ?? 0,
          entryTime: baseContract?.entryTime ?? existingTrade?.entryTime ?? Date.now(),
          statusLabel: soldFor > 0 ? 'sold' : 'lost',
          exitAction:
            settledBy === 'confirmed_sell'
              ? (slot.pendingSell?.action ?? 'RECONCILED')
              : soldFor === 0
                ? 'BARRIER_BREACH'
                : 'RECONCILED',
          reasons: [`Reconciled via Deriv statement (${trigger}), txn #${sellTxn.transaction_id ?? 'n/a'}`],
          settledBy,
          settlementSource: 'statement_reconciled',
          transactionId: sellTxn.transaction_id !== undefined ? String(sellTxn.transaction_id) : null,
          balanceAfter: Number.isFinite(sellTxn.balance_after) ? sellTxn.balance_after : null,
        });
        this.recordActivity(slot, {
          status: 'reconciled',
          symbol: baseContract?.symbol ?? existingTrade?.symbol ?? this.currentSymbol,
          contractId,
          proposalId: baseContract?.proposalId ?? existingTrade?.proposalId ?? null,
          clientOrderId: baseContract?.clientOrderId ?? existingTrade?.clientOrderId ?? null,
          growthRate: baseContract?.growthRate ?? existingTrade?.growthRate ?? null,
          stake: buyPrice,
          entryPrice: buyPrice,
          sellPrice: soldFor,
          unrealisedPnl: null,
          realisedPnl: profit,
          currency: baseContract?.currency ?? slot.accountCurrency,
          durationSec: baseContract ? Math.max(0, Math.round((Date.now() - baseContract.entryTime) / 1000)) : null,
          barrierDistancePct: null,
          momentumRatio: null,
          reason: `Reconciled #${contractId} via Deriv statement: sold_for=${soldFor.toFixed(2)}, PnL=${profit >= 0 ? '+' : ''}${profit.toFixed(2)}`,
          source: 'deriv_api',
        });
        return {
          resolved: true,
          status: 'closed',
          message: `Reconciled #${contractId} via Deriv statement (PnL ${profit.toFixed(2)})`,
        };
      }
    } catch (stmtErr) {
      this.logger.warn(
        'system',
        `[${slot.mode.toUpperCase()}] Statement reconciliation failed for #${contractId}: ${(stmtErr as Error).message}`
      );
    }

    // 4. Unresolved — NEVER fabricate a sale or full-stake loss! Halt new entries until reconciled.
    slot.awaitingReconciliationContractIds.add(contractId);
    slot.pendingSellContractIds.delete(contractId);
    if (baseContract) {
      baseContract.awaitingReconciliation = true;
      baseContract.emergencyMonitoring = true;
      slot.store.setOpenContract(baseContract);
    }
    const pendingRec: PendingSellRecord = {
      contractId,
      sellRequestId: slot.pendingSell?.contractId === contractId ? slot.pendingSell.sellRequestId : crypto.randomUUID(),
      action: slot.pendingSell?.contractId === contractId ? slot.pendingSell.action : 'EMERGENCY_EXIT',
      reasons: [`Unresolved after ${trigger} — awaiting authoritative Deriv settlement/statement`],
      requestedAt: slot.pendingSell?.contractId === contractId ? slot.pendingSell.requestedAt : Date.now(),
      status: 'AWAITING_RECONCILIATION',
      lastError: `Contract #${contractId} could not be authoritatively verified via POC, portfolio, or statement`,
      lastErrorCode: trigger,
    };
    slot.pendingSell = pendingRec;
    slot.store.setPendingSell(pendingRec);
    slot.riskEngine.markExecutionUncertain(
      `Contract #${contractId} awaiting authoritative Deriv reconciliation (${trigger})`
    );
    slot.executionStatus = {
      stage: 'uncertainty_halt',
      message: `[${slot.mode.toUpperCase()}] Contract #${contractId} awaiting reconciliation (${trigger}) — new entries paused`,
      proposalId: baseContract?.proposalId ?? null,
      growthRate: baseContract?.growthRate ?? null,
      stake: baseContract?.buyPrice ?? null,
      barrierSafetyScore: null,
      contractId,
      updatedAt: Date.now(),
    };
    this.syncSellSummaryCounters(slot);
    this.broadcast();
    return {
      resolved: false,
      status: 'unresolved',
      message: `Contract #${contractId} remains awaiting reconciliation — could not verify settlement from Deriv`,
    };
  }

  private finalizeContractClosed(
    slot: AccountSlotRuntime,
    params: {
      contractId: string;
      symbol: string;
      proposalId: string;
      clientOrderId: string;
      growthRate: GrowthRate;
      currency: string;
      buyPrice: number;
      soldFor: number | null;
      profit: number;
      exitSpot: number | null;
      ticksPassed: number;
      entryTime: number;
      statusLabel: 'won' | 'lost' | 'sold';
      exitAction: NonNullable<EarlySaleDecision['action']> | 'BARRIER_BREACH' | 'TAKE_PROFIT_LIMIT' | 'MANUAL' | 'RECONCILED';
      reasons: string[];
      settledBy: 'confirmed_sell' | 'deriv_settlement';
      settlementSource: 'confirmed_sell' | 'deriv_settlement' | 'statement_reconciled' | 'poc_reconciled';
      transactionId?: string | null;
      balanceAfter?: number | null;
    }
  ): boolean {
    const closeTime = Date.now();
    const durationSec = Math.max(0, Math.round((closeTime - params.entryTime) / 1000));
    const { contractId, profit } = params;

    // Clear pending/awaiting locks for this contract first
    this.clearPendingSellForContract(slot, contractId);

    // Emit terminal sell/settlement status exactly once per contract ID
    if (params.settledBy === 'confirmed_sell') {
      if (!slot.confirmedSellContractIds.has(contractId)) {
        slot.confirmedSellContractIds.add(contractId);
        this.recordActivity(slot, {
          status: 'sell_confirmed',
          symbol: params.symbol,
          contractId,
          proposalId: params.proposalId || null,
          clientOrderId: params.clientOrderId || null,
          growthRate: params.growthRate,
          stake: params.buyPrice,
          entryPrice: params.buyPrice,
          sellPrice: params.soldFor,
          unrealisedPnl: null,
          realisedPnl: profit,
          currency: params.currency,
          durationSec,
          barrierDistancePct: null,
          momentumRatio: null,
          reason: `Deriv confirmed sale (${params.exitAction})${params.soldFor !== null ? ` at ${params.soldFor.toFixed(2)} ${params.currency}` : ''}${params.transactionId ? ` · txn #${params.transactionId}` : ''}`,
          source: 'deriv_api',
        });
      }
    } else if (!slot.settledContractIds.has(contractId)) {
      slot.settledContractIds.add(contractId);
      this.recordActivity(slot, {
        status: 'settled',
        symbol: params.symbol,
        contractId,
        proposalId: params.proposalId || null,
        clientOrderId: params.clientOrderId || null,
        growthRate: params.growthRate,
        stake: params.buyPrice,
        entryPrice: params.buyPrice,
        sellPrice: params.soldFor,
        unrealisedPnl: null,
        realisedPnl: profit,
        currency: params.currency,
        durationSec,
        barrierDistancePct: null,
        momentumRatio: null,
        reason: `Deriv settled contract #${contractId} (${params.statusLabel}) · PnL ${profit >= 0 ? '+' : ''}${profit.toFixed(2)} ${params.currency}`,
        source: 'deriv_api',
      });
    }

    // Atomic single-write PnL & close accounting
    const newlyClosed = slot.store.markContractClosed(contractId);
    if (newlyClosed) {
      slot.closedContractIds.add(contractId);
      slot.store.recordClosedContractMeta({
        contractId,
        settledBy: params.settledBy,
        profit,
        closedAt: closeTime,
      });
      const existing = slot.store.getState().trades.find((t) => t.contractId === contractId);
      if (existing) {
        slot.store.upsertTrade({
          ...existing,
          exitTime: closeTime,
          exitSpot: params.exitSpot ?? existing.exitSpot,
          profit,
          profitPct: params.buyPrice > 0 ? (profit / params.buyPrice) * 100 : 0,
          outcome: profit > 0 ? 'win' : profit < 0 ? 'loss' : 'breakeven',
          exitAction: params.exitAction,
          exitReasons: params.reasons.length > 0 ? params.reasons : existing.exitReasons,
          ticksPassed: params.ticksPassed,
          sellTransactionId: params.transactionId ?? existing.sellTransactionId ?? null,
          lifecycleState: params.settledBy === 'confirmed_sell' ? 'CLOSED' : 'SETTLED',
          settlementSource: params.settlementSource,
        });
      }
      slot.riskEngine.recordTradeOutcome(profit);
      this.recordActivity(slot, {
        status: 'closed',
        symbol: params.symbol,
        contractId,
        proposalId: params.proposalId || null,
        clientOrderId: params.clientOrderId || null,
        growthRate: params.growthRate,
        stake: params.buyPrice,
        entryPrice: existing?.entrySpot ?? params.buyPrice,
        sellPrice: params.soldFor,
        unrealisedPnl: null,
        realisedPnl: profit,
        currency: params.currency,
        durationSec,
        barrierDistancePct: null,
        momentumRatio: null,
        reason: `${params.settledBy === 'confirmed_sell' ? 'Closed' : 'Settled'} #${contractId} (${params.exitAction}) · Realised PnL ${profit >= 0 ? '+' : ''}${profit.toFixed(2)} ${params.currency}`,
        source: 'deriv_api',
      });
      this.logger.info(
        'trade',
        `[${slot.mode.toUpperCase()}] Contract #${contractId} ${params.settledBy === 'confirmed_sell' ? 'CLOSED' : 'SETTLED'} (${params.statusLabel}) PnL=${profit.toFixed(2)} ${params.currency}`
      );
    }

    // Only clear slot.openContract if it still matches this contractId (never wipe a newer contract!)
    if (slot.openContract?.contractId === contractId) {
      slot.openContract = null;
      slot.store.setOpenContract(null);
      slot.riskEngine.setOpenContractsCount(0);
      slot.lastEarlySale = null;
      slot.lastProposalScanAt = 0;
      this.barrierReference = null;
      slot.executionStatus = {
        stage: 'idle',
        message: `[${slot.mode.toUpperCase()}] Contract #${contractId} ${params.settledBy === 'confirmed_sell' ? 'closed' : 'settled'} (${params.statusLabel}) — PnL ${profit.toFixed(2)} ${params.currency}`,
        proposalId: null,
        growthRate: null,
        stake: null,
        barrierSafetyScore: null,
        contractId,
        updatedAt: closeTime,
      };
    }

    if (params.balanceAfter !== undefined && params.balanceAfter !== null && Number.isFinite(params.balanceAfter)) {
      slot.accountBalance = params.balanceAfter;
      slot.riskEngine.setAccountBalance(params.balanceAfter, slot.accountCurrency);
    }

    this.syncSellSummaryCounters(slot);
    if (newlyClosed && slot.awaitingReconciliationContractIds.size === 0 && slot.riskEngine.getSnapshot().executionUncertain) {
      slot.riskEngine.clearExecutionUncertainty();
    }
    if (newlyClosed && slot.automationEnabled && this.running && !slot.openContract) {
      this.scheduleSlotEvaluation(slot, 50);
    }
    return newlyClosed;
  }

  async reconcileOpenContracts(mode: TradingMode = this.activeMode): Promise<{ ok: boolean; message: string }> {
    const slot = this.slots[mode === 'live' ? 'live' : 'demo'];
    if (!slot.authClient.isOpen() || !slot.accountAuthorized) {
      return { ok: false, message: `${mode.toUpperCase()} authenticated connection is not ready` };
    }
    if (slot.reconcileInFlight) {
      return { ok: false, message: `${mode.toUpperCase()} reconciliation already in progress` };
    }

    slot.reconcileInFlight = true;
    try {
      const bal = await slot.authClient.getBalance();
      slot.accountBalance = bal.balance;
      slot.accountCurrency = bal.currency;
      slot.riskEngine.setAccountBalance(bal.balance, bal.currency);

      const portfolio = await slot.authClient.getPortfolio();
      const accuContracts = portfolio.filter((c) => c.contract_type.toUpperCase() === 'ACCU');
      const portfolioIds = new Set(accuContracts.map((c) => String(c.contract_id)));
      let unresolved = false;

      // 1. Reconcile any persisted pending sell first (e.g., restart while sell was pending)
      if (slot.pendingSell) {
        const res = await this.reconcileSingleContract(
          slot,
          slot.pendingSell.contractId,
          'startup_or_manual_reconcile',
          portfolioIds
        );
        if (!res.resolved) unresolved = true;
      }

      // 2. Reconcile live ACCU contracts reported by Deriv portfolio
      if (accuContracts.length > 0) {
        const c = accuContracts[0];
        this.logger.warn('system', `[${mode.toUpperCase()}] Reconciled active ACCU contract #${c.contract_id}`);
        const poc = await slot.authClient.subscribeOpenContract(c.contract_id);
        this.handleOpenContractUpdate(slot, poc);
      } else if (slot.openContract) {
        // Stale or already-settled local contract: verify authoritatively before removing!
        const res = await this.reconcileSingleContract(
          slot,
          slot.openContract.contractId,
          'portfolio_empty',
          portfolioIds
        );
        if (!res.resolved) unresolved = true;
      } else {
        slot.riskEngine.setOpenContractsCount(0);
      }

      this.syncSellSummaryCounters(slot);

      if (unresolved) {
        this.broadcast();
        return {
          ok: false,
          message: `[${mode.toUpperCase()}] Reconciliation incomplete — contract remains awaiting verification`,
        };
      }

      slot.riskEngine.clearExecutionUncertainty();
      if (slot.executionStatus.stage === 'uncertainty_halt') {
        slot.executionStatus = {
          stage: 'idle',
          message: `${mode.toUpperCase()} account reconciled cleanly — execution uncertainty cleared`,
          proposalId: null,
          growthRate: null,
          stake: null,
          barrierSafetyScore: null,
          contractId: slot.openContract?.contractId ?? null,
          updatedAt: Date.now(),
        };
      }
      this.broadcast();
      return {
        ok: true,
        message:
          accuContracts.length > 0
            ? `[${mode.toUpperCase()}] Reconciled ${accuContracts.length} active ACCU contract(s), balance ${bal.balance.toFixed(2)} ${bal.currency}`
            : `[${mode.toUpperCase()}] Clean portfolio (0 active ACCU contracts), balance ${bal.balance.toFixed(2)} ${bal.currency}`,
      };
    } catch (err) {
      const msg = `[${mode.toUpperCase()}] Portfolio reconciliation error: ${(err as Error).message}`;
      this.logger.error('system', msg);
      return { ok: false, message: msg };
    } finally {
      slot.reconcileInFlight = false;
    }
  }

  /**
   * Read-only Deriv ACCU proposal verification for DEMO or LIVE (NEVER sends a buy).
   */
  async previewProposal(
    mode: TradingMode = this.activeMode,
    growthRate?: GrowthRate
  ): Promise<ProposalPreviewResult> {
    const slot = this.slots[mode === 'live' ? 'live' : 'demo'];
    const gr: GrowthRate = growthRate ?? this.supportedGrowthRates[0] ?? 0.01;
    const riskSnap = slot.riskEngine.getSnapshot(this.minSymbolStake, undefined, this.maxSymbolStake);
    const isManualStake = riskSnap.stakeMode === 'manual' && riskSnap.manualStake !== null;
    const plannedStake = isManualStake
      ? (riskSnap.manualStake as number)
      : Math.max(this.minSymbolStake ?? 0, riskSnap.plannedStake);

    if (!slot.authClient.isOpen() || !slot.accountAuthorized) {
      return {
        ok: false,
        mode,
        symbol: this.currentSymbol,
        growthRate: gr,
        stake: plannedStake,
        currency: slot.accountCurrency,
        proposalId: null,
        askPrice: null,
        spot: null,
        highBarrier: null,
        lowBarrier: null,
        maximumTicks: null,
        error: `${mode.toUpperCase()} authenticated connection is not ready`,
      };
    }

    try {
      const proposal = await slot.authClient.requestAccumulatorProposal({
        symbol: this.currentSymbol,
        amount: plannedStake > 0 ? Number(plannedStake.toFixed(2)) : 1,
        currency: slot.accountCurrency,
        growthRate: gr,
        traceLabel: 'preview',
      });
      const details = proposal.contract_details ?? {};
      return {
        ok: true,
        mode,
        symbol: this.currentSymbol,
        growthRate: gr,
        stake: plannedStake > 0 ? Number(plannedStake.toFixed(2)) : 1,
        currency: slot.accountCurrency,
        proposalId: proposal.id,
        askPrice: Number(proposal.ask_price),
        spot: Number(proposal.spot),
        highBarrier: details.high_barrier !== undefined ? Number(details.high_barrier) : (proposal.high_barrier !== undefined ? Number(proposal.high_barrier) : null),
        lowBarrier: details.low_barrier !== undefined ? Number(details.low_barrier) : (proposal.low_barrier !== undefined ? Number(proposal.low_barrier) : null),
        maximumTicks: details.maximum_ticks !== undefined ? Number(details.maximum_ticks) : null,
      };
    } catch (err) {
      return {
        ok: false,
        mode,
        symbol: this.currentSymbol,
        growthRate: gr,
        stake: plannedStake,
        currency: slot.accountCurrency,
        proposalId: null,
        askPrice: null,
        spot: null,
        highBarrier: null,
        lowBarrier: null,
        maximumTicks: null,
        error: (err as Error).message,
      };
    }
  }

  setAutomationEnabled(enabled: boolean, mode: TradingMode = this.activeMode): { ok: boolean; message: string } {
    const slot = this.slots[mode === 'live' ? 'live' : 'demo'];
    if (!enabled) {
      slot.automationEnabled = false;
      this.logger.info('system', `Automated ${mode.toUpperCase()} trading paused by operator`);
      this.broadcast();
      return { ok: true, message: `${mode.toUpperCase()} automation paused` };
    }

    const dataQuality = this.marketData.assessQuality(this.currentSymbol);
    const riskSnap = slot.riskEngine.getSnapshot(this.minSymbolStake, dataQuality, this.maxSymbolStake);

    if (riskSnap.emergencyShutdown) {
      return {
        ok: false,
        message: `[${mode.toUpperCase()}] Emergency shutdown active: ${riskSnap.shutdownReason || 'Operator halt'}`,
      };
    }
    if (riskSnap.executionUncertain) {
      return {
        ok: false,
        message: `[${mode.toUpperCase()}] Execution uncertainty active. Run reconciliation first.`,
      };
    }

    if (mode === 'demo') {
      if (!slot.accountAuthorized || slot.verificationStatus !== 'verified_demo' || !slot.accountIsVirtual) {
        return {
          ok: false,
          message: 'Verified DEMO account required before enabling DEMO Auto Trading.',
        };
      }
    } else {
      if (!this.config.allowLiveTrading) {
        return { ok: false, message: 'Backend ALLOW_LIVE_TRADING=true is required for LIVE trading.' };
      }
      if (!slot.accountAuthorized || slot.verificationStatus !== 'verified_live' || slot.accountIsVirtual) {
        return { ok: false, message: 'Verified REAL account required before enabling LIVE Auto Trading.' };
      }
      if (!slot.riskEngine.isLiveAuthorized() || !slot.liveConfirmedAt) {
        return {
          ok: false,
          message: 'Explicit LIVE confirmation ("ENABLE LIVE TRADING") is required before enabling LIVE Auto Trading.',
        };
      }
      if (!slot.authClient.isOpen()) {
        return { ok: false, message: 'LIVE authenticated WebSocket is not connected. Verify LIVE first.' };
      }
      if (slot.accountBalance <= 0) {
        return { ok: false, message: 'LIVE account balance is zero or unavailable. Verify LIVE balance first.' };
      }
    }

    if (!slot.authClient.isOpen()) {
      return { ok: false, message: `${mode.toUpperCase()} authenticated Deriv WebSocket is disconnected.` };
    }
    if (!dataQuality.isHealthy) {
      return {
        ok: false,
        message: `Market data unhealthy: ${dataQuality.reasons.join('; ')}`,
      };
    }

    slot.automationEnabled = true;
    this.logger.warn(
      mode === 'live' ? 'risk' : 'system',
      `Automated ${mode.toUpperCase()} trading ENABLED for ${slot.accountLoginId} on ${this.currentSymbol}`
    );
    this.broadcast();
    return {
      ok: true,
      message: `Auto Trading enabled on verified ${mode.toUpperCase()} account ${slot.accountLoginId}`,
    };
  }

  emergencyStop(reason = 'Manual operator emergency stop', target: TradingMode | 'all' = 'all'): void {
    const targets: AccountSlotRuntime[] =
      target === 'demo'
        ? [this.slots.demo]
        : target === 'live'
          ? [this.slots.live]
          : [this.slots.demo, this.slots.live];

    for (const slot of targets) {
      slot.automationEnabled = false;
      if (slot.mode === 'live') {
        slot.liveConfirmedAt = null;
        slot.riskEngine.setLiveAuthorized(false);
      }
      slot.riskEngine.triggerEmergencyShutdown(reason);
      if (slot.openContract && !slot.openContract.isSold && slot.openContract.isValidToSell && slot.authClient.isOpen()) {
        this.attemptConfirmedSell(slot, 'EMERGENCY_EXIT', [reason], true).catch(() => {});
      }
    }
    this.broadcast();
  }

  manualRestart(mode: TradingMode = this.activeMode): { ok: boolean; message: string } {
    const slot = this.slots[mode === 'live' ? 'live' : 'demo'];
    const res = slot.riskEngine.manualRestart();
    this.broadcast();
    return res;
  }

  async switchSymbol(symbol: string): Promise<{ ok: boolean; message: string }> {
    if (!this.config.enabledSymbols.includes(symbol)) {
      return { ok: false, message: `Unsupported symbol: ${symbol}` };
    }
    if (
      (this.slots.demo.openContract && !this.slots.demo.openContract.isSold) ||
      (this.slots.live.openContract && !this.slots.live.openContract.isSold)
    ) {
      return {
        ok: false,
        message: 'Cannot switch symbol while a DEMO or LIVE Accumulator contract is open',
      };
    }
    this.currentSymbol = symbol;
    this.lastEnsemble = null;
    this.lastAccumulator = null;
    this.barrierReference = null;
    this.lastBarrierEval = null;
    this.minSymbolStake = null;
    this.maxSymbolStake = null;
    this.supportedGrowthRates = [...ALLOWED_GROWTH_RATES];
    if (this.publicClient.isOpen()) {
      await this.publicClient.forgetAllTicks();
      await this.bootstrapSymbolData(symbol);
    }
    this.broadcast();
    return { ok: true, message: `Switched market feed to ${symbol}` };
  }

  async triggerManualSell(mode: TradingMode = this.activeMode): Promise<{ ok: boolean; message: string }> {
    const slot = this.slots[mode === 'live' ? 'live' : 'demo'];
    if (!slot.openContract || slot.openContract.isSold) {
      return { ok: false, message: `No open ${mode.toUpperCase()} contract to sell` };
    }
    const contractId = slot.openContract.contractId;
    if (slot.sellInFlightContractIds.has(contractId)) {
      return {
        ok: false,
        message: `[${mode.toUpperCase()}] Sell already pending for contract #${contractId}`,
      };
    }
    if (!slot.authClient.isOpen() || !slot.accountAuthorized) {
      return { ok: false, message: `${mode.toUpperCase()} authenticated connection is offline — cannot submit sell` };
    }
    if (slot.openContract.awaitingReconciliation) {
      const rec = await this.reconcileSingleContract(slot, contractId, 'manual_sell_blocked');
      return {
        ok: rec.resolved && rec.status === 'closed',
        message: `[${mode.toUpperCase()}] ${rec.message}`,
      };
    }
    if (!slot.openContract.isValidToSell) {
      return {
        ok: false,
        message: 'Contract currently reports selling unavailable — emergency monitoring active',
      };
    }
    const ok = await this.attemptConfirmedSell(slot, 'EMERGENCY_EXIT', ['Manual early sell requested by operator'], true);
    if (ok) {
      return { ok: true, message: `[${mode.toUpperCase()}] Sell confirmed by Deriv API for #${contractId}` };
    }
    if (slot.awaitingReconciliationContractIds.has(contractId)) {
      return {
        ok: false,
        message: `[${mode.toUpperCase()}] Sell outcome uncertain for #${contractId} — awaiting reconciliation before retry`,
      };
    }
    return { ok: false, message: `[${mode.toUpperCase()}] Sell rejected or not confirmed for #${contractId} — contract reconciled and monitored` };
  }

  private async bootstrapSymbolData(symbol: string): Promise<void> {
    try {
      const history = await this.publicClient.getTicksHistory(symbol, 200);
      this.marketData.clearSymbol(symbol);
      const count = this.marketData.ingestHistory(symbol, history.times, history.prices);
      this.logger.info('api', `Loaded ${count} historical ticks for ${symbol}`);
    } catch (err) {
      this.logger.warn('api', `Failed to load tick history for ${symbol}: ${(err as Error).message}`);
    }

    try {
      const specs = await this.publicClient.getContractsFor(symbol);
      if (specs.hasAccumulator) {
        this.minSymbolStake = specs.minStake;
        this.maxSymbolStake = specs.maxStake;
        this.supportedGrowthRates = specs.supportedGrowthRates;
      } else {
        this.minSymbolStake = null;
        this.maxSymbolStake = null;
        this.supportedGrowthRates = [];
        this.logger.warn('risk', `Symbol ${symbol} does not currently report ACCU availability`);
      }
    } catch (err) {
      this.logger.warn('api', `contracts_for failed for ${symbol}: ${(err as Error).message}`);
    }

    try {
      await this.publicClient.subscribeTicks(symbol);
      this.logger.info('api', `Subscribed to public live tick stream for ${symbol}`);
    } catch (err) {
      this.logger.error('api', `Failed to subscribe to ticks for ${symbol}: ${(err as Error).message}`);
    }

    // Prime the live ACCU reference barrier immediately so barrier scalping starts monitoring right away
    await this.refreshReferenceBarrier(true).catch(() => {});
  }

  private async refreshReferenceBarrier(force = false): Promise<BarrierReference | null> {
    if (this.barrierRefreshInFlight) return this.barrierReference;
    const now = Date.now();
    if (!force && now - this.lastBarrierRefreshAt < BARRIER_REFRESH_MIN_GAP_MS) {
      return this.barrierReference;
    }

    const client = this.publicClient.isOpen()
      ? this.publicClient
      : this.slots.demo.authClient.isOpen()
        ? this.slots.demo.authClient
        : null;
    if (!client) return this.barrierReference;

    const source: BarrierReference['source'] = client === this.publicClient ? 'deriv_public' : 'deriv_auth';
    const growthRate = this.config.barrierScalper.growthRate;
    const stake = Math.max(this.minSymbolStake ?? 1, this.slots.demo.riskEngine.computePlannedStake() || 1);
    const currency = this.slots.demo.accountCurrency || 'USD';

    this.barrierRefreshInFlight = true;
    this.lastBarrierRefreshAt = now;
    try {
      const proposal = await client.requestAccumulatorProposal({
        symbol: this.currentSymbol,
        amount: Number(stake.toFixed(2)),
        currency,
        growthRate,
        traceLabel: 'scan',
      });
      const quote = parseAndValidateQuote(
        proposal,
        this.currentSymbol,
        growthRate,
        stake,
        currency,
        this.minSymbolStake,
        null
      );
      if (quote.rawValid && quote.barrierWidth > 0) {
        this.barrierReference = {
          symbol: this.currentSymbol,
          growthRate,
          proposalId: quote.proposalId,
          referenceSpot: quote.spot,
          highBarrier: quote.highBarrier,
          lowBarrier: quote.lowBarrier,
          halfCorridorAbs: quote.barrierWidth / 2,
          barrierDistancePct: quote.barrierDistancePct,
          maximumTicks: quote.maximumTicks,
          fetchedAt: Date.now(),
          source,
        };
        const latest = this.marketData.getLatestTick(this.currentSymbol);
        if (latest) {
          this.lastBarrierEval = evaluateBarrierEntryCondition({
            spot: latest.quote,
            reference: this.barrierReference,
            config: this.config.barrierScalper,
            recentTicks: this.marketData.getTicks(this.currentSymbol, 24),
          });
        }
      }
      return this.barrierReference;
    } catch (err) {
      this.logger.warn('api', `Reference barrier refresh failed for ${this.currentSymbol}: ${(err as Error).message}`);
      return this.barrierReference;
    } finally {
      this.barrierRefreshInFlight = false;
    }
  }

  private handleIncomingTick(tick: { symbol: string; epoch: number; quote: number; pip_size?: number }): void {
    const t: Tick = {
      symbol: tick.symbol,
      epoch: tick.epoch,
      quote: tick.quote,
      receivedAt: Date.now(),
      pipSize: tick.pip_size,
    };
    this.marketData.ingestTick(t);

    const signalStart = performance.now();
    this.evaluateCurrentMarketState();
    const tickToSignalMs = Math.round((performance.now() - signalStart) * 100) / 100;
    const dataQuality = this.marketData.assessQuality(this.currentSymbol);

    // Keep reference barrier fresh while flat
    const anyFlat = !this.slots.demo.openContract && !this.slots.live.openContract;
    if (anyFlat) {
      const refAge = this.barrierReference ? Date.now() - this.barrierReference.fetchedAt : Infinity;
      const breached = Boolean(this.lastBarrierEval?.isBreached);
      if (breached || !this.barrierReference || refAge >= this.config.barrierScalper.referenceRefreshMs) {
        this.refreshReferenceBarrier(breached).catch(() => {});
      }
    }

    for (const slot of [this.slots.demo, this.slots.live]) {
      this.updateLatency(slot, { tickToSignalMs });
      if (slot.openContract && !slot.openContract.isSold) {
        // Continuous monitoring on incoming ticks; sell_evaluated logs throttled to exitIntervalMs (2s)
        this.evaluateOpenContractAndExit(slot, dataQuality, false).catch((err) => {
          this.logger.error('system', `[${slot.mode.toUpperCase()}] Tick exit check failed: ${(err as Error).message}`);
        });
      } else if (
        slot.automationEnabled &&
        slot.accountAuthorized &&
        dataQuality.isHealthy &&
        this.lastBarrierEval?.shouldAttemptEntry
      ) {
        // Fast immediate entry trigger when tick enters the valid barrier entry zone
        this.scheduleSlotEvaluation(slot, 25);
      }
    }
    this.broadcast();
  }

  private handleOpenContractUpdate(slot: AccountSlotRuntime, poc: DerivOpenContractData): void {
    const contractId = String(poc.contract_id);
    const now = Date.now();
    const toNum = (raw: unknown): number | null => {
      if (raw === undefined || raw === null) return null;
      if (typeof raw === 'string' && raw.trim() === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };

    // Guard against duplicate/late updates for an already finalized contract
    if (slot.store.hasClosedContractId(contractId)) {
      this.clearPendingSellForContract(slot, contractId);
      if (slot.openContract?.contractId === contractId) {
        slot.openContract = null;
        slot.store.setOpenContract(null);
        slot.riskEngine.setOpenContractsCount(0);
      }
      this.syncSellSummaryCounters(slot);
      return;
    }

    // Prevent stale updates for a different contract from overwriting the active one
    if (slot.openContract && slot.openContract.contractId !== contractId) {
      this.logger.warn(
        'system',
        `[${slot.mode.toUpperCase()}] Ignoring contract update for #${contractId} while #${slot.openContract.contractId} is active`
      );
      return;
    }

    const prev = slot.openContract;
    const buyPrice = toNum(poc.buy_price) ?? prev?.buyPrice ?? 0;
    const profit = toNum(poc.profit) ?? 0;
    const isSold =
      Boolean(poc.is_sold) && Number(poc.is_sold) !== 0
        ? true
        : poc.status === 'won' || poc.status === 'lost' || poc.status === 'sold';
    const isValidToSell = Boolean(poc.is_valid_to_sell) && Number(poc.is_valid_to_sell) !== 0;

    // Preserve active sell lifecycle states while the contract remains open
    const preservedLifecycle =
      prev?.lifecycleState === 'SELL_PENDING' ||
      prev?.lifecycleState === 'SELL_TIMED_OUT' ||
      prev?.lifecycleState === 'SELL_SIGNALLED' ||
      prev?.lifecycleState === 'SELL_REJECTED'
        ? prev.lifecycleState
        : 'ACTIVE';

    const updated: OpenContractState = {
      contractId,
      proposalId: prev?.proposalId ?? '',
      clientOrderId: prev?.clientOrderId ?? '',
      symbol: poc.underlying_symbol ?? poc.underlying ?? poc.symbol ?? prev?.symbol ?? this.currentSymbol,
      growthRate: (toNum(poc.growth_rate) ?? prev?.growthRate ?? 0.01) as OpenContractState['growthRate'],
      currency: poc.currency ?? prev?.currency ?? slot.accountCurrency,
      buyPrice,
      currentSpot: toNum(poc.current_spot ?? poc.spot) ?? prev?.currentSpot ?? 0,
      highBarrier: toNum(poc.high_barrier) ?? prev?.highBarrier ?? null,
      lowBarrier: toNum(poc.low_barrier) ?? prev?.lowBarrier ?? null,
      bidPrice: toNum(poc.bid_price ?? poc.sell_price),
      profit,
      profitPct: buyPrice > 0 ? (profit / buyPrice) * 100 : 0,
      tickCount: toNum(poc.tick_count) ?? prev?.tickCount ?? 0,
      tickPassed: toNum(poc.tick_passed) ?? prev?.tickPassed ?? 0,
      maximumTicks: toNum(poc.maximum_ticks) ?? prev?.maximumTicks ?? null,
      isValidToSell,
      isSold,
      status: isSold ? (poc.status === 'won' ? 'won' : poc.status === 'lost' ? 'lost' : 'sold') : 'open',
      entryTime: prev?.entryTime ?? (poc.date_start ? poc.date_start * 1000 : now),
      lastUpdateTime: now,
      sellUnavailableSince: !isSold && !isValidToSell ? (prev?.sellUnavailableSince ?? now) : null,
      sellAttemptCount: prev?.sellAttemptCount ?? 0,
      lastSellError: prev?.lastSellError ?? null,
      emergencyMonitoring:
        !isSold &&
        (!isValidToSell ||
          Boolean(prev?.awaitingReconciliation) ||
          prev?.lifecycleState === 'SELL_REJECTED' ||
          prev?.lifecycleState === 'SELL_TIMED_OUT'),
      entryEnsembleScore: prev?.entryEnsembleScore ?? 0,
      entryRegime: prev?.entryRegime ?? 'unknown',
      entryVolatility: prev?.entryVolatility ?? null,
      lifecycleState: isSold ? (poc.status === 'sold' ? 'CLOSED' : 'SETTLED') : preservedLifecycle,
      sellSignalledAt: prev?.sellSignalledAt ?? null,
      sellRequestId: prev?.sellRequestId ?? null,
      sellRequestedAt: prev?.sellRequestedAt ?? null,
      sellTransactionId: prev?.sellTransactionId ?? null,
      sellResponseAt: prev?.sellResponseAt ?? null,
      sellErrorCode: prev?.sellErrorCode ?? null,
      sellSoldFor: prev?.sellSoldFor ?? null,
      awaitingReconciliation: prev?.awaitingReconciliation ?? false,
      reconciledAt: prev?.reconciledAt ?? null,
      strategyVersion: prev?.strategyVersion,
      entryScore: prev?.entryScore ?? null,
      entryDirection: prev?.entryDirection,
      entryAdaptiveRegime: prev?.entryAdaptiveRegime,
      entryMovementDirection: prev?.entryMovementDirection,
      entryComponents: prev?.entryComponents ?? null,
    };

    slot.openContract = updated;

    if (isSold) {
      const existing = slot.store.getState().trades.find((t) => t.contractId === contractId);
      const wasPendingOurSell =
        slot.confirmedSellContractIds.has(contractId) ||
        (slot.pendingSell?.contractId === contractId && poc.status === 'sold');
      const settledBy: 'confirmed_sell' | 'deriv_settlement' = wasPendingOurSell
        ? 'confirmed_sell'
        : 'deriv_settlement';
      const sellPrice = toNum(poc.sell_price ?? poc.bid_price);
      this.finalizeContractClosed(slot, {
        contractId,
        symbol: updated.symbol,
        proposalId: updated.proposalId,
        clientOrderId: updated.clientOrderId,
        growthRate: updated.growthRate,
        currency: updated.currency,
        buyPrice: updated.buyPrice,
        soldFor: sellPrice,
        profit,
        exitSpot: updated.currentSpot,
        ticksPassed: updated.tickPassed,
        entryTime: updated.entryTime,
        statusLabel: updated.status === 'won' ? 'won' : updated.status === 'lost' ? 'lost' : 'sold',
        exitAction:
          existing?.exitAction ??
          (wasPendingOurSell
            ? (slot.pendingSell?.action ?? 'RECONCILED')
            : poc.status === 'lost'
              ? 'BARRIER_BREACH'
              : 'RECONCILED'),
        reasons:
          existing?.exitReasons?.length
            ? existing.exitReasons
            : [`Deriv reported ${updated.status} via proposal_open_contract`],
        settledBy,
        settlementSource: settledBy === 'confirmed_sell' ? 'confirmed_sell' : 'poc_reconciled',
        transactionId: updated.sellTransactionId ?? null,
      });

      if (slot.authClient.isOpen() && slot.accountAuthorized) {
        slot.authClient
          .getBalance()
          .then((b) => {
            slot.accountBalance = b.balance;
            slot.accountCurrency = b.currency;
            slot.riskEngine.setAccountBalance(b.balance, b.currency);
            this.broadcast();
          })
          .catch(() => {});
      }
    } else {
      slot.store.setOpenContract(updated);
      slot.riskEngine.setOpenContractsCount(1);
      this.syncSellSummaryCounters(slot);
      // Immediately evaluate early-sale conditions against the fresh real Deriv sell offer
      this.evaluateOpenContractAndExit(slot, this.marketData.assessQuality(updated.symbol)).catch(() => {});
    }

    this.broadcast();
  }

  private recordDecisionEvent(
    slot: AccountSlotRuntime,
    intel: StrategyIntelligenceSnapshot
  ): void {
    const now = Date.now();
    const primaryReason = intel.reasons[0] ?? intel.adaptiveRegime;
    const key = `${intel.decision}:${intel.adaptiveRegime}:${intel.barriers.nearestBarrier}:${intel.hardRejections.length}`;
    if (
      slot.lastDecisionEventKey === key &&
      now - slot.lastDecisionEventAt < DECISION_EVENT_DEDUP_MS
    ) {
      return;
    }
    slot.lastDecisionEventKey = key;
    slot.lastDecisionEventAt = now;
    const evt: StrategyDecisionEvent = {
      id: crypto.randomUUID(),
      timestamp: now,
      mode: slot.mode,
      symbol: intel.symbol,
      decision: intel.decision,
      score: intel.entryScore,
      regime: intel.adaptiveRegime,
      direction: intel.barriers.nearestBarrier,
      movementDirection: intel.momentum.movementDirection,
      corridorPositionPct: intel.barriers.corridorPositionPct,
      hardBlockCount: intel.hardRejections.length,
      primaryReason,
      strategyVersion: STRATEGY_VERSION,
    };
    slot.decisionHistory.unshift(evt);
    if (slot.decisionHistory.length > MAX_DECISION_HISTORY) {
      slot.decisionHistory.length = MAX_DECISION_HISTORY;
    }
  }

  private evaluateCurrentMarketState(): void {
    const latestTick = this.marketData.getLatestTick(this.currentSymbol);
    if (!latestTick) return;
    const recentTicks = this.marketData.getTicks(this.currentSymbol, 60);
    this.lastBarrierEval = evaluateBarrierEntryCondition({
      spot: latestTick.quote,
      reference: this.barrierReference,
      config: this.config.barrierScalper,
      recentTicks,
    });
    const dq = this.marketData.assessQuality(this.currentSymbol);
    for (const slot of [this.slots.demo, this.slots.live]) {
      const intel = evaluateAdaptiveEntry({
        symbol: this.currentSymbol,
        ticks: recentTicks,
        dataQuality: dq,
        reference: this.barrierReference,
        scalperConfig: this.config.barrierScalper,
        riskSnapshot: slot.riskEngine.getSnapshot(this.minSymbolStake, dq, this.maxSymbolStake),
        riskConfig: slot.riskEngine.getConfig(),
        recentTrades: slot.store.getTrades(20),
        hasOpenContract: Boolean(slot.openContract && !slot.openContract.isSold),
        hasPendingSellOrReconciliation: Boolean(
          slot.pendingSell || slot.awaitingReconciliationContractIds.size > 0
        ),
        decisionHistory: slot.decisionHistory,
      });
      this.recordDecisionEvent(slot, intel);
      slot.lastStrategyIntelligence = {
        ...intel,
        decisionHistory: [...slot.decisionHistory],
      };
    }
  }

  private async runEvaluationCycle(): Promise<void> {
    if (!this.running || this.evalInFlight) return;
    this.evalInFlight = true;
    try {
      this.evaluateCurrentMarketState();
      const dataQuality = this.marketData.assessQuality(this.currentSymbol);

      for (const slot of [this.slots.demo, this.slots.live]) {
        await this.evaluateSlot(slot, dataQuality);
      }
    } finally {
      this.evalInFlight = false;
    }
  }

  private async evaluateOpenContractAndExit(
    slot: AccountSlotRuntime,
    dataQuality: ReturnType<MarketDataEngine['assessQuality']>,
    forceLogEval = false
  ): Promise<void> {
    if (!slot.openContract || slot.openContract.isSold) return;

    const recentTicks = this.marketData.getTicks(slot.openContract.symbol || this.currentSymbol, 60);

    const exitStart = performance.now();
    const sale = evaluateAdaptiveExit({
      contract: slot.openContract,
      dataQuality,
      riskConfig: this.config.risk,
      scalperConfig: this.config.barrierScalper,
      recentTicks,
    });
    const tickToExitDecisionMs = Math.round((performance.now() - exitStart) * 100) / 100;
    this.updateLatency(slot, { tickToExitDecisionMs });
    slot.lastEarlySale = sale;

    const nowMs = Date.now();
    slot.lastSellEvaluationAt = nowMs;
    slot.lastSellEvaluationReason = sale.reasons[0] ?? sale.action;

    // Log sell evaluation every 2 seconds (exitIntervalMs) while holding an active contract
    if (forceLogEval || nowMs - slot.lastSellEvalEventAt >= this.config.barrierScalper.exitIntervalMs) {
      slot.lastSellEvalEventAt = nowMs;
      this.recordActivity(slot, {
        status: 'sell_evaluated',
        symbol: slot.openContract.symbol,
        contractId: slot.openContract.contractId,
        proposalId: slot.openContract.proposalId || null,
        clientOrderId: slot.openContract.clientOrderId || null,
        growthRate: slot.openContract.growthRate,
        stake: slot.openContract.buyPrice,
        entryPrice: slot.openContract.buyPrice,
        sellPrice: sale.metrics.saleValue,
        unrealisedPnl: sale.metrics.netProfit ?? sale.metrics.profit,
        realisedPnl: null,
        currency: slot.openContract.currency,
        durationSec: Math.round(sale.metrics.heldSeconds),
        barrierDistancePct: sale.metrics.minBarrierDistPct,
        momentumRatio: sale.metrics.approachSpeedRatio,
        reason: `${sale.action}: ${sale.reasons[0] ?? 'Evaluated sell offer'}`,
        source: 'engine',
      });
    }

    if (sale.shouldSell) {
      const cid = slot.openContract.contractId;
      // Mark SELL_SIGNALLED if not already pending/timed out/awaiting reconciliation
      if (
        slot.openContract.lifecycleState !== 'SELL_PENDING' &&
        slot.openContract.lifecycleState !== 'SELL_TIMED_OUT' &&
        !slot.openContract.awaitingReconciliation
      ) {
        slot.openContract.lifecycleState = 'SELL_SIGNALLED';
        slot.openContract.sellSignalledAt = slot.openContract.sellSignalledAt ?? nowMs;
      }

      const signalKey = `${cid}:${sale.action}`;
      if (
        slot.lastEarlySaleSignalKey !== signalKey ||
        nowMs - slot.lastEarlySaleSignalAt >= EARLY_SALE_SIGNAL_DEDUP_MS
      ) {
        slot.lastEarlySaleSignalKey = signalKey;
        slot.lastEarlySaleSignalAt = nowMs;
        this.recordActivity(slot, {
          status: 'early_sale_signal',
          symbol: slot.openContract.symbol,
          contractId: cid,
          proposalId: slot.openContract.proposalId || null,
          clientOrderId: slot.openContract.clientOrderId || null,
          growthRate: slot.openContract.growthRate,
          stake: slot.openContract.buyPrice,
          entryPrice: slot.openContract.buyPrice,
          sellPrice: sale.metrics.saleValue,
          unrealisedPnl: sale.metrics.netProfit ?? sale.metrics.profit,
          realisedPnl: null,
          currency: slot.openContract.currency,
          durationSec: Math.round(sale.metrics.heldSeconds),
          barrierDistancePct: sale.metrics.minBarrierDistPct,
          momentumRatio: sale.metrics.approachSpeedRatio,
          reason: `${sale.action} (${sale.urgency}): ${sale.reasons[0] ?? 'Exit condition triggered'}`,
          source: 'engine',
        });
      }

      if (slot.openContract.awaitingReconciliation) {
        // Reconcile before retrying after timeout or ContractNotFound
        await this.reconcileSingleContract(slot, cid, 'exit_loop_awaiting_reconcile');
        return;
      }

      if (sale.canSellNow && slot.authClient.isOpen() && slot.accountAuthorized) {
        await this.attemptConfirmedSell(slot, sale.action, sale.reasons);
      } else {
        slot.openContract.emergencyMonitoring = true;
        this.logger.warn(
          'risk',
          `[${slot.mode.toUpperCase()}] Emergency monitoring: ${sale.action} requested for #${cid}`
        );
      }
    }
  }

  private async evaluateSlot(
    slot: AccountSlotRuntime,
    dataQuality: ReturnType<MarketDataEngine['assessQuality']>
  ): Promise<void> {
    if (slot.slotEvalInFlight) return;
    slot.slotEvalInFlight = true;
    const cycleStart = performance.now();
    try {
      if (slot.openContract && !slot.openContract.isSold) {
        await this.evaluateOpenContractAndExit(slot, dataQuality, true);
        this.broadcast();
        return;
      }

      if (slot.pendingSell || slot.awaitingReconciliationContractIds.size > 0) {
        const pendingCid =
          slot.pendingSell?.contractId ?? [...slot.awaitingReconciliationContractIds][0];
        if (pendingCid && slot.authClient.isOpen() && slot.accountAuthorized) {
          await this.reconcileSingleContract(slot, pendingCid, 'eval_loop_pending_sell');
        }
        this.broadcast();
        return;
      }

      const modeVerified =
        slot.mode === 'demo'
          ? slot.verificationStatus === 'verified_demo' && slot.accountIsVirtual
          : this.config.allowLiveTrading &&
            slot.verificationStatus === 'verified_live' &&
            !slot.accountIsVirtual &&
            slot.riskEngine.isLiveAuthorized() &&
            Boolean(slot.liveConfirmedAt);

      if (
        slot.automationEnabled &&
        slot.accountAuthorized &&
        modeVerified &&
        slot.authClient.isOpen() &&
        dataQuality.isHealthy
      ) {
        if (
          !this.barrierReference ||
          this.barrierReference.symbol !== this.currentSymbol ||
          Date.now() - this.barrierReference.fetchedAt >= this.config.barrierScalper.referenceRefreshMs
        ) {
          await this.refreshReferenceBarrier(true);
        }

        const res = await slot.entryEngine.attemptBarrierEntry({
          client: slot.authClient,
          symbol: this.currentSymbol,
          reference: this.barrierReference,
          scalperConfig: this.config.barrierScalper,
          accountAuthorized: slot.accountAuthorized,
          accountIsVirtual: slot.accountIsVirtual,
          demoVerified: true,
          currency: slot.accountCurrency,
          minSymbolStake: this.minSymbolStake,
          maxSymbolStake: this.maxSymbolStake,
          hasPendingSellOrReconciliation: Boolean(
            slot.pendingSell || slot.awaitingReconciliationContractIds.size > 0
          ),
        });
        if (res.barrierEvaluation) {
          this.lastBarrierEval = res.barrierEvaluation;
        }
        if (res.needsBarrierRefresh) {
          this.barrierReference = null;
          this.refreshReferenceBarrier(true).catch(() => {});
        }
        if (res.entered && res.openContract) {
          res.openContract.lifecycleState = 'ACTIVE';
          slot.openContract = res.openContract;
          this.syncSellSummaryCounters(slot);
          try {
            await slot.authClient.subscribeOpenContract(res.openContract.contractId);
          } catch (err) {
            this.logger.error(
              'api',
              `[${slot.mode.toUpperCase()}] Failed to subscribe to open contract #${res.openContract.contractId}: ${(err as Error).message}`
            );
          }
        }
        this.broadcast();
      }
    } finally {
      slot.slotEvalInFlight = false;
      this.recordEvalCycle(slot, performance.now() - cycleStart);
    }
  }

  private async attemptConfirmedSell(
    slot: AccountSlotRuntime,
    action: NonNullable<EarlySaleDecision['action']>,
    reasons: string[],
    bypassCooldown = false
  ): Promise<boolean> {
    if (!slot.openContract || slot.openContract.isSold) return false;
    const contractSnap = slot.openContract;
    const contractId = contractSnap.contractId;

    // Never sell an already finalized contract, a contract with an in-flight sell,
    // or a contract awaiting reconciliation after a timeout / ContractNotFound.
    if (
      slot.store.hasClosedContractId(contractId) ||
      slot.sellInFlightContractIds.has(contractId) ||
      slot.awaitingReconciliationContractIds.has(contractId) ||
      contractSnap.awaitingReconciliation
    ) {
      return false;
    }

    const nowMs = Date.now();
    const lastAttempt = slot.lastSellAttemptByContract.get(contractId) ?? 0;
    if (!bypassCooldown && nowMs - lastAttempt < 3000) return false;

    const sellRequestId = crypto.randomUUID();
    slot.sellInFlightContractIds.add(contractId);
    slot.lastSellAttemptAt = nowMs;
    slot.lastSellAttemptByContract.set(contractId, nowMs);

    const pendingRecord: PendingSellRecord = {
      contractId,
      sellRequestId,
      action,
      reasons,
      requestedAt: nowMs,
      status: 'SELL_PENDING',
      lastError: null,
      lastErrorCode: null,
    };
    slot.pendingSell = pendingRecord;
    slot.store.setPendingSell(pendingRecord);

    contractSnap.sellAttemptCount += 1;
    contractSnap.lifecycleState = 'SELL_PENDING';
    contractSnap.sellRequestId = sellRequestId;
    contractSnap.sellRequestedAt = nowMs;
    contractSnap.sellErrorCode = null;
    contractSnap.lastSellError = null;
    slot.store.setOpenContract(contractSnap);

    slot.executionStatus = {
      stage: 'selling',
      message: `[${slot.mode.toUpperCase()}] Submitting confirmed early sell (${action}) for #${contractId}`,
      proposalId: contractSnap.proposalId,
      growthRate: contractSnap.growthRate,
      stake: contractSnap.buyPrice,
      barrierSafetyScore: null,
      contractId,
      updatedAt: nowMs,
    };

    this.recordActivity(slot, {
      status: 'sell_pending',
      symbol: contractSnap.symbol,
      contractId,
      proposalId: contractSnap.proposalId || null,
      clientOrderId: contractSnap.clientOrderId || null,
      growthRate: contractSnap.growthRate,
      stake: contractSnap.buyPrice,
      entryPrice: contractSnap.buyPrice,
      sellPrice: contractSnap.bidPrice,
      unrealisedPnl: contractSnap.profit,
      realisedPnl: null,
      currency: contractSnap.currency,
      durationSec: Math.max(0, Math.round((nowMs - contractSnap.entryTime) / 1000)),
      barrierDistancePct: null,
      momentumRatio: null,
      reason: `SELL_PENDING (${action}) req=${sellRequestId.slice(0, 8)}: ${reasons[0] ?? 'exit triggered'}`,
      source: 'engine',
    });

    try {
      this.logger.info('trade', `[${slot.mode.toUpperCase()}] Requesting confirmed sell (${action}) for #${contractId}`, {
        sellRequestId,
        reasons,
      });
      const sellStart = performance.now();
      const sellRes = await slot.authClient.sellContract(contractId, 0);
      const exitDecisionToConfirmedSaleMs = Math.round((performance.now() - sellStart) * 100) / 100;
      this.updateLatency(slot, { exitDecisionToConfirmedSaleMs });

      const profit = Math.round((sellRes.sold_for - contractSnap.buyPrice) * 100) / 100;
      const transactionId =
        sellRes.transaction_id !== undefined && sellRes.transaction_id !== null
          ? String(sellRes.transaction_id)
          : null;

      if (slot.openContract?.contractId === contractId) {
        slot.openContract.lifecycleState = 'SELL_CONFIRMED';
        slot.openContract.sellTransactionId = transactionId;
        slot.openContract.sellResponseAt = Date.now();
        slot.openContract.sellSoldFor = sellRes.sold_for;
      }

      this.finalizeContractClosed(slot, {
        contractId,
        symbol: contractSnap.symbol,
        proposalId: contractSnap.proposalId,
        clientOrderId: contractSnap.clientOrderId,
        growthRate: contractSnap.growthRate,
        currency: contractSnap.currency,
        buyPrice: contractSnap.buyPrice,
        soldFor: sellRes.sold_for,
        profit,
        exitSpot: contractSnap.currentSpot,
        ticksPassed: contractSnap.tickPassed,
        entryTime: contractSnap.entryTime,
        statusLabel: 'sold',
        exitAction: action,
        reasons,
        settledBy: 'confirmed_sell',
        settlementSource: 'confirmed_sell',
        transactionId,
        balanceAfter: sellRes.balance_after,
      });

      this.logger.info(
        'trade',
        `[${slot.mode.toUpperCase()}] Confirmed sell for #${contractId} soldFor=${sellRes.sold_for} pnl=${profit} txn=${transactionId ?? 'n/a'} (${exitDecisionToConfirmedSaleMs}ms)`
      );
      return true;
    } catch (err) {
      const errMsg = (err as Error).message;
      const errCode = (err as DerivClientError)?.derivCode ?? null;
      const isTimeout = this.isTimeoutError(err);
      const isNotFound = this.isContractNotFoundError(err);
      const durationSec = Math.max(0, Math.round((Date.now() - contractSnap.entryTime) / 1000));

      if (isTimeout) {
        const timedOutRecord: PendingSellRecord = {
          ...pendingRecord,
          status: 'SELL_TIMED_OUT',
          lastError: errMsg,
          lastErrorCode: 'Timeout',
        };
        slot.pendingSell = timedOutRecord;
        slot.store.setPendingSell(timedOutRecord);
        slot.awaitingReconciliationContractIds.add(contractId);
        if (slot.openContract?.contractId === contractId) {
          slot.openContract.lifecycleState = 'SELL_TIMED_OUT';
          slot.openContract.awaitingReconciliation = true;
          slot.openContract.emergencyMonitoring = true;
          slot.openContract.lastSellError = errMsg;
          slot.openContract.sellErrorCode = 'Timeout';
          slot.openContract.sellResponseAt = Date.now();
          slot.store.setOpenContract(slot.openContract);
        }
        this.recordActivity(slot, {
          status: 'sell_timed_out',
          symbol: contractSnap.symbol,
          contractId,
          proposalId: contractSnap.proposalId || null,
          clientOrderId: contractSnap.clientOrderId || null,
          growthRate: contractSnap.growthRate,
          stake: contractSnap.buyPrice,
          entryPrice: contractSnap.buyPrice,
          sellPrice: contractSnap.bidPrice,
          unrealisedPnl: contractSnap.profit,
          realisedPnl: null,
          currency: contractSnap.currency,
          durationSec,
          barrierDistancePct: null,
          momentumRatio: null,
          reason: `SELL_TIMED_OUT: ${errMsg} — reconciling before retrying`,
          source: 'deriv_api',
        });
        this.recordActivity(slot, {
          status: 'reconciliation_required',
          symbol: contractSnap.symbol,
          contractId,
          proposalId: contractSnap.proposalId || null,
          clientOrderId: contractSnap.clientOrderId || null,
          growthRate: contractSnap.growthRate,
          stake: contractSnap.buyPrice,
          entryPrice: contractSnap.buyPrice,
          sellPrice: contractSnap.bidPrice,
          unrealisedPnl: contractSnap.profit,
          realisedPnl: null,
          currency: contractSnap.currency,
          durationSec,
          barrierDistancePct: null,
          momentumRatio: null,
          reason: `Awaiting reconciliation after sell timeout on #${contractId}`,
          source: 'engine',
        });
        this.logger.error('api', `[${slot.mode.toUpperCase()}] Sell TIMED OUT for #${contractId}: ${errMsg} — reconciling before retry`);
        if (slot.authClient.isOpen()) {
          await this.reconcileSingleContract(slot, contractId, 'sell_timeout');
        }
        return false;
      }

      if (isNotFound) {
        const awaitRecord: PendingSellRecord = {
          ...pendingRecord,
          status: 'AWAITING_RECONCILIATION',
          lastError: errMsg,
          lastErrorCode: errCode ?? 'ContractNotFound',
        };
        slot.pendingSell = awaitRecord;
        slot.store.setPendingSell(awaitRecord);
        slot.awaitingReconciliationContractIds.add(contractId);
        if (slot.openContract?.contractId === contractId) {
          slot.openContract.lifecycleState = 'SELL_REJECTED';
          slot.openContract.awaitingReconciliation = true;
          slot.openContract.emergencyMonitoring = true;
          slot.openContract.lastSellError = errMsg;
          slot.openContract.sellErrorCode = errCode ?? 'ContractNotFound';
          slot.openContract.sellResponseAt = Date.now();
          slot.store.setOpenContract(slot.openContract);
        }
        this.recordActivity(slot, {
          status: 'sell_rejected',
          symbol: contractSnap.symbol,
          contractId,
          proposalId: contractSnap.proposalId || null,
          clientOrderId: contractSnap.clientOrderId || null,
          growthRate: contractSnap.growthRate,
          stake: contractSnap.buyPrice,
          entryPrice: contractSnap.buyPrice,
          sellPrice: contractSnap.bidPrice,
          unrealisedPnl: contractSnap.profit,
          realisedPnl: null,
          currency: contractSnap.currency,
          durationSec,
          barrierDistancePct: null,
          momentumRatio: null,
          reason: `SELL_REJECTED (ContractNotFound): ${errMsg}`,
          source: 'deriv_api',
        });
        this.recordActivity(slot, {
          status: 'reconciliation_required',
          symbol: contractSnap.symbol,
          contractId,
          proposalId: contractSnap.proposalId || null,
          clientOrderId: contractSnap.clientOrderId || null,
          growthRate: contractSnap.growthRate,
          stake: contractSnap.buyPrice,
          entryPrice: contractSnap.buyPrice,
          sellPrice: contractSnap.bidPrice,
          unrealisedPnl: contractSnap.profit,
          realisedPnl: null,
          currency: contractSnap.currency,
          durationSec,
          barrierDistancePct: null,
          momentumRatio: null,
          reason: `ContractNotFound on #${contractId} — reconciling open positions & statement`,
          source: 'engine',
        });
        this.logger.error('api', `[${slot.mode.toUpperCase()}] Sell ContractNotFound for #${contractId}: ${errMsg} — reconciling authoritatively`);
        if (slot.authClient.isOpen()) {
          await this.reconcileSingleContract(slot, contractId, 'ContractNotFound');
        }
        return false;
      }

      // Definitive API rejection (contract still open unless reconciliation shows otherwise)
      this.clearPendingSellForContract(slot, contractId);
      if (slot.openContract?.contractId === contractId) {
        slot.openContract.lifecycleState = 'SELL_REJECTED';
        slot.openContract.emergencyMonitoring = true;
        slot.openContract.lastSellError = errMsg;
        slot.openContract.sellErrorCode = errCode;
        slot.openContract.sellResponseAt = Date.now();
        slot.store.setOpenContract(slot.openContract);
      }
      this.recordActivity(slot, {
        status: 'sell_rejected',
        symbol: contractSnap.symbol,
        contractId,
        proposalId: contractSnap.proposalId || null,
        clientOrderId: contractSnap.clientOrderId || null,
        growthRate: contractSnap.growthRate,
        stake: contractSnap.buyPrice,
        entryPrice: contractSnap.buyPrice,
        sellPrice: contractSnap.bidPrice,
        unrealisedPnl: contractSnap.profit,
        realisedPnl: null,
        currency: contractSnap.currency,
        durationSec,
        barrierDistancePct: null,
        momentumRatio: null,
        reason: `SELL_REJECTED${errCode ? ` [${errCode}]` : ''}: ${errMsg}`,
        source: 'deriv_api',
      });
      slot.executionStatus = {
        stage: 'monitoring',
        message: `[${slot.mode.toUpperCase()}] Early sell rejected for #${contractId}: ${errMsg} — reconciling`,
        proposalId: slot.openContract?.proposalId ?? null,
        growthRate: slot.openContract?.growthRate ?? null,
        stake: slot.openContract?.buyPrice ?? null,
        barrierSafetyScore: null,
        contractId,
        updatedAt: Date.now(),
      };
      this.logger.error('api', `[${slot.mode.toUpperCase()}] Sell REJECTED for #${contractId}: ${errMsg} — reconciling`);
      if (slot.authClient.isOpen()) {
        await this.reconcileSingleContract(slot, contractId, 'sell_rejected');
      }
      return false;
    } finally {
      slot.sellInFlightContractIds.delete(contractId);
      this.syncSellSummaryCounters(slot);
      this.broadcast();
    }
  }

  private buildSlotSnapshot(
    slot: AccountSlotRuntime,
    dataQuality: ReturnType<MarketDataEngine['assessQuality']>
  ): AccountModeSnapshot {
    const trades = slot.store.getTrades(100);
    const closed = trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
    const wins = closed.filter((t) => (t.profit ?? 0) > 0).length;
    const losses = closed.filter((t) => (t.profit ?? 0) < 0).length;
    const netPnl = Math.round(closed.reduce((acc, t) => acc + (t.profit ?? 0), 0) * 100) / 100;

    let runningBal = slot.riskEngine.getSnapshot().dailyStartingBalance || slot.accountBalance || 0;
    let peak = runningBal;
    let maxDd = 0;
    for (const t of [...closed].reverse()) {
      runningBal += t.profit ?? 0;
      peak = Math.max(peak, runningBal);
      maxDd = Math.max(maxDd, peak - runningBal);
    }

    const stats: AccountStats = {
      totalTrades: closed.length,
      wins,
      losses,
      winRatePct: closed.length > 0 ? Math.round((wins / closed.length) * 1000) / 10 : 0,
      netPnl,
      maxDrawdown: Math.round(maxDd * 100) / 100,
      maxDrawdownPct: peak > 0 ? Math.round((maxDd / peak) * 10000) / 100 : 0,
    };

    return {
      mode: slot.mode,
      hasToken: slot.token.length > 0,
      connected: slot.authClient.isOpen(),
      authorized: slot.accountAuthorized,
      isVirtual: slot.accountIsVirtual,
      loginId: slot.accountLoginId,
      balance: slot.accountBalance,
      currency: slot.accountCurrency,
      verificationStatus: slot.verificationStatus,
      verifiedAt: slot.verifiedAt,
      verificationNote: slot.verificationNote,
      authConnectionStatus: slot.authStatus,
      authLastError: slot.authLastError,
      authLastHeartbeatAt: slot.authLastHeartbeatAt,
      automationEnabled: slot.automationEnabled,
      liveAuthorized: slot.riskEngine.isLiveAuthorized(),
      liveConfirmedAt: slot.liveConfirmedAt,
      execution: slot.executionStatus,
      openContract: slot.openContract,
      lastEarlySale: slot.lastEarlySale,
      risk: slot.riskEngine.getSnapshot(this.minSymbolStake, dataQuality, this.maxSymbolStake),
      recentTrades: trades.slice(0, 30),
      stats,
      activity: [...slot.activity],
      activitySummary: (() => {
        this.syncSellSummaryCounters(slot);
        return { ...slot.activitySummary };
      })(),
      latency: { ...slot.latency },
      stakeAuditLog: slot.store.getStakeAuditLog(20),
    };
  }

  getActivityPayload(): {
    activeMode: TradingMode;
    demo: {
      activity: ContractActivityItem[];
      activitySummary: ContractActivitySummary;
      latency: LatencyMetrics;
      openContract: OpenContractState | null;
      lastEarlySale: EarlySaleDecision | null;
      recentTrades: AccountModeSnapshot['recentTrades'];
    };
    live: {
      activity: ContractActivityItem[];
      activitySummary: ContractActivitySummary;
      latency: LatencyMetrics;
      openContract: OpenContractState | null;
      lastEarlySale: EarlySaleDecision | null;
      recentTrades: AccountModeSnapshot['recentTrades'];
    };
  } {
    const build = (slot: AccountSlotRuntime) => {
      this.syncSellSummaryCounters(slot);
      return {
        activity: [...slot.activity],
        activitySummary: { ...slot.activitySummary },
        latency: { ...slot.latency },
        openContract: slot.openContract,
        lastEarlySale: slot.lastEarlySale,
        recentTrades: slot.store.getTrades(50),
      };
    };
    return {
      activeMode: this.activeMode,
      demo: build(this.slots.demo),
      live: build(this.slots.live),
    };
  }

  getAnalyticsBundle(mode: TradingMode = this.activeMode): AnalyticsBundle {
    const safeMode: TradingMode = mode === 'live' ? 'live' : 'demo';
    const slot = this.slots[safeMode];
    const trades = slot.store.getTrades(1000);
    const startingBalanceRef =
      slot.riskEngine.getSnapshot().dailyStartingBalance ||
      slot.accountBalance ||
      1000;
    return computeAnalyticsBundle({
      mode: safeMode,
      trades,
      startingBalanceRef,
    });
  }

  getIntelligenceSnapshot(mode: TradingMode = this.activeMode): StrategyIntelligenceSnapshot {
    const safeMode: TradingMode = mode === 'live' ? 'live' : 'demo';
    const slot = this.slots[safeMode];
    if (slot.lastStrategyIntelligence) {
      return {
        ...slot.lastStrategyIntelligence,
        decisionHistory: [...slot.decisionHistory],
      };
    }
    const dq = this.marketData.assessQuality(this.currentSymbol);
    const ticks = this.marketData.getTicks(this.currentSymbol, 60);
    return evaluateAdaptiveEntry({
      symbol: this.currentSymbol,
      ticks,
      dataQuality: dq,
      reference: this.barrierReference,
      scalperConfig: this.config.barrierScalper,
      riskSnapshot: slot.riskEngine.getSnapshot(this.minSymbolStake, dq, this.maxSymbolStake),
      riskConfig: slot.riskEngine.getConfig(),
      recentTrades: slot.store.getTrades(20),
      hasOpenContract: Boolean(slot.openContract && !slot.openContract.isSold),
      hasPendingSellOrReconciliation: Boolean(
        slot.pendingSell || slot.awaitingReconciliationContractIds.size > 0
      ),
      decisionHistory: [...slot.decisionHistory],
    });
  }

  getSnapshot(): EngineSnapshot {
    const dataQuality = this.marketData.assessQuality(this.currentSymbol);
    const demoSnap = this.buildSlotSnapshot(this.slots.demo, dataQuality);
    const liveSnap = this.buildSlotSnapshot(this.slots.live, dataQuality);
    const active = this.activeMode === 'live' ? liveSnap : demoSnap;
    const activeSlot = this.activeMode === 'live' ? this.slots.live : this.slots.demo;

    return {
      timestamp: Date.now(),
      phase: 1,
      version: '2.0.0-apex-accumulator',
      running: this.running,
      activeMode: this.activeMode,
      liveAllowedByEnv: this.config.allowLiveTrading,
      automationEnabled: active.automationEnabled,
      tradingMode: active.mode,
      liveAuthorized: liveSnap.liveAuthorized,
      symbol: this.currentSymbol,
      enabledSymbols: this.config.enabledSymbols,
      supportedGrowthRates: this.supportedGrowthRates,
      account: {
        connected: active.connected,
        authorized: active.authorized,
        isVirtual: active.isVirtual,
        loginId: active.loginId,
        balance: active.balance,
        currency: active.currency,
        hasToken: active.hasToken,
        demoVerificationStatus: active.verificationStatus,
        demoVerifiedAt: active.verifiedAt,
        demoVerificationNote: active.verificationNote,
        authConnectionStatus: active.authConnectionStatus,
        authLastError: active.authLastError,
        authLastHeartbeatAt: active.authLastHeartbeatAt,
      },
      accounts: {
        demo: demoSnap,
        live: liveSnap,
      },
      connection: {
        wsUrl: this.config.derivWsUrl,
        appId: this.config.derivAppId,
        status: this.publicStatus,
        reconnectAttempts: this.publicReconnectAttempts,
        lastError: this.publicLastError,
        lastHeartbeatAt: this.publicLastHeartbeatAt,
      },
      execution: active.execution,
      dataQuality,
      latestTick: this.marketData.getLatestTick(this.currentSymbol),
      recentTicks: this.marketData.getTicks(this.currentSymbol, 120),
      ensemble: this.lastEnsemble,
      accumulator: this.lastAccumulator,
      openContract: active.openContract,
      lastEarlySale: active.lastEarlySale,
      risk: active.risk,
      recentTrades: active.recentTrades,
      stats: active.stats,
      latency: active.latency,
      barrierScalper: {
        engineMode: 'barrier_scalper',
        config: { ...this.config.barrierScalper },
        reference: this.barrierReference ? { ...this.barrierReference } : null,
        evaluation: this.lastBarrierEval ? { ...this.lastBarrierEval } : null,
        lastSellEvaluationAt: activeSlot.lastSellEvaluationAt,
        lastSellEvaluationReason: activeSlot.lastSellEvaluationReason,
      } satisfies BarrierScalperSnapshot,
      strategyIntelligence: activeSlot.lastStrategyIntelligence
        ? {
            ...activeSlot.lastStrategyIntelligence,
            decisionHistory: activeSlot.decisionHistory.slice(0, 40),
          }
        : null,
      strategyVersions: buildStrategyVersionRecords(activeSlot.store.getTrades(1000)),
    };
  }

  private broadcast(): void {
    if (this.snapshotListeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}
