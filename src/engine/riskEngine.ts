import type {
  DataQualityReport,
  RiskConfig,
  RiskSnapshot,
  TradingMode,
} from '../shared/types';
import type { EngineLogger } from './logger';
import type { EngineStore, PersistedRiskState } from './store';

export interface EntryRiskCheckResult {
  allowed: boolean;
  plannedStake: number;
  reasons: string[];
}

/**
 * Conservative, non-bypassable, account-isolated risk engine (DEMO or LIVE).
 * - Each account mode (demo / live) MUST use its own RiskEngine and EngineStore instance.
 * - Cross-mode trading is blocked: DEMO rejects real accounts; LIVE rejects demo accounts.
 * - LIVE requires explicit backend policy + verified real account + typed confirmation phrase.
 * - Zero martingale, grid recovery, loss chasing, or stake multiplication.
 * - Halts on API execution uncertainty until reconciliation completes.
 * - Never treats planned stake % as a guaranteed max loss if early selling fails.
 */
export class RiskEngine {
  private readonly config: RiskConfig;
  private readonly logger: EngineLogger;
  private readonly store: EngineStore | null;

  private readonly tradingMode: TradingMode;
  private liveAuthorized: boolean;
  private demoVerified = false;
  private accountBalance: number;
  private currency: string;
  private openContractsCount = 0;

  private dailyKey: string;
  private weeklyKey: string;
  private dailyStartingBalance: number;
  private weeklyStartingBalance: number;
  private dailyPnl = 0;
  private weeklyPnl = 0;
  private consecutiveLosses = 0;
  private emergencyShutdown = false;
  private shutdownReason: string | null = null;
  private executionUncertain = false;
  private uncertaintyReason: string | null = null;

  constructor(options: {
    config: RiskConfig;
    logger: EngineLogger;
    store?: EngineStore;
    tradingMode?: TradingMode;
    liveAuthorized?: boolean;
    initialBalance?: number;
    currency?: string;
    now?: Date;
  }) {
    this.config = { ...options.config };
    this.logger = options.logger;
    this.store = options.store ?? null;
    this.tradingMode = options.tradingMode === 'live' ? 'live' : 'demo';
    this.liveAuthorized = this.tradingMode === 'live' && Boolean(options.liveAuthorized);
    this.accountBalance = options.initialBalance ?? 0;
    this.currency = options.currency ?? 'USD';

    const now = options.now ?? new Date();
    this.dailyKey = getDayKey(now);
    this.weeklyKey = getWeekKey(now);
    this.dailyStartingBalance = this.accountBalance;
    this.weeklyStartingBalance = this.accountBalance;

    const saved = this.store?.getState().riskState;
    if (saved) {
      this.dailyKey = saved.dailyKey;
      this.weeklyKey = saved.weeklyKey;
      this.dailyStartingBalance = saved.dailyStartingBalance;
      this.weeklyStartingBalance = saved.weeklyStartingBalance;
      this.dailyPnl = saved.dailyPnl;
      this.weeklyPnl = saved.weeklyPnl;
      this.consecutiveLosses = saved.consecutiveLosses;
      this.emergencyShutdown = saved.emergencyShutdown;
      this.shutdownReason = saved.shutdownReason;
      this.executionUncertain = Boolean(saved.executionUncertain);
      this.uncertaintyReason = saved.uncertaintyReason ?? null;
    }
  }

  getConfig(): RiskConfig {
    return { ...this.config };
  }

  setDemoVerified(verified: boolean): void {
    this.demoVerified = verified;
  }

  isDemoVerified(): boolean {
    return this.demoVerified;
  }

  setLiveAuthorized(authorized: boolean): void {
    this.liveAuthorized = this.tradingMode === 'live' && authorized;
    if (!this.liveAuthorized && this.tradingMode === 'live') {
      this.logger.warn('risk', 'LIVE real-money trading authorization revoked');
    }
  }

  isLiveAuthorized(): boolean {
    return this.liveAuthorized;
  }

  isExecutionUncertain(): boolean {
    return this.executionUncertain;
  }

  markExecutionUncertain(reason: string): void {
    this.executionUncertain = true;
    this.uncertaintyReason = reason;
    this.logger.error('risk', `EXECUTION UNCERTAINTY HALT: ${reason}`);
    this.persist();
  }

  clearExecutionUncertainty(): void {
    if (!this.executionUncertain) return;
    this.executionUncertain = false;
    this.uncertaintyReason = null;
    this.logger.info('risk', 'Execution uncertainty cleared after verified Deriv reconciliation');
    this.persist();
  }

  setAccountBalance(balance: number, currency = this.currency, now = new Date()): void {
    if (!Number.isFinite(balance) || balance < 0) return;
    this.accountBalance = balance;
    this.currency = currency;
    this.rollPeriodsIfNeeded(now);
    if (this.dailyStartingBalance <= 0 && balance > 0) {
      this.dailyStartingBalance = balance;
    }
    if (this.weeklyStartingBalance <= 0 && balance > 0) {
      this.weeklyStartingBalance = balance;
    }
    this.persist();
  }

  setOpenContractsCount(count: number): void {
    this.openContractsCount = Math.max(0, Math.floor(count));
  }

  /**
   * Authorizes LIVE real-money trading ONLY for a LIVE-mode RiskEngine instance
   * after explicit confirmation phrase ("ENABLE LIVE TRADING").
   */
  authorizeLiveTrading(authorized: boolean, confirmText?: string): { ok: boolean; message: string } {
    if (this.tradingMode !== 'live') {
      return {
        ok: false,
        message: 'Cannot authorize live trading on a DEMO-mode risk engine instance.',
      };
    }
    if (!authorized) {
      this.liveAuthorized = false;
      this.logger.info('risk', 'LIVE real-money trading authorization disabled by operator');
      return { ok: true, message: 'LIVE trading authorization revoked' };
    }
    if ((confirmText || '').trim() !== 'ENABLE LIVE TRADING') {
      return {
        ok: false,
        message: 'Exact confirmation phrase "ENABLE LIVE TRADING" is required.',
      };
    }
    this.liveAuthorized = true;
    this.logger.warn('risk', 'LIVE real-money trading explicitly authorized by operator');
    return { ok: true, message: 'LIVE trading explicitly authorized (conservative risk limits enforced).' };
  }

  triggerEmergencyShutdown(reason: string): void {
    this.emergencyShutdown = true;
    this.shutdownReason = reason;
    this.logger.error('risk', `EMERGENCY SHUTDOWN: ${reason}`);
    this.persist();
  }

  manualRestart(): { ok: boolean; message: string } {
    if (this.executionUncertain) {
      return {
        ok: false,
        message: `Cannot restart: API execution uncertainty active (${this.uncertaintyReason || 'reconcile first'}). Run account reconciliation first.`,
      };
    }
    const dailyLimit = this.dailyStartingBalance * this.config.dailyLossLimitPct;
    const weeklyLimit = this.weeklyStartingBalance * this.config.weeklyLossLimitPct;
    if (this.dailyStartingBalance > 0 && this.dailyPnl <= -dailyLimit) {
      return {
        ok: false,
        message: `Cannot restart: daily loss limit reached (${this.dailyPnl.toFixed(2)} <= -${dailyLimit.toFixed(2)})`,
      };
    }
    if (this.weeklyStartingBalance > 0 && this.weeklyPnl <= -weeklyLimit) {
      return {
        ok: false,
        message: `Cannot restart: weekly loss limit reached (${this.weeklyPnl.toFixed(2)} <= -${weeklyLimit.toFixed(2)})`,
      };
    }
    this.emergencyShutdown = false;
    this.shutdownReason = null;
    this.consecutiveLosses = 0;
    this.logger.info('risk', 'Manual restart completed after operator review');
    this.persist();
    return { ok: true, message: 'Trading engine reset and cleared for manual start' };
  }

  recordTradeOutcome(profit: number, now = new Date()): void {
    this.rollPeriodsIfNeeded(now);
    if (!Number.isFinite(profit)) return;

    this.dailyPnl = Math.round((this.dailyPnl + profit) * 100) / 100;
    this.weeklyPnl = Math.round((this.weeklyPnl + profit) * 100) / 100;

    if (profit < 0) {
      this.consecutiveLosses += 1;
      if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
        this.triggerEmergencyShutdown(
          `Maximum consecutive losses reached (${this.consecutiveLosses}/${this.config.maxConsecutiveLosses})`
        );
      }
    } else if (profit > 0) {
      this.consecutiveLosses = 0;
    }

    const dailyLimit = this.dailyStartingBalance * this.config.dailyLossLimitPct;
    if (this.dailyStartingBalance > 0 && this.dailyPnl <= -dailyLimit) {
      this.triggerEmergencyShutdown(
        `Daily loss limit reached (${this.dailyPnl.toFixed(2)} ${this.currency} / limit -${dailyLimit.toFixed(2)})`
      );
    }

    const weeklyLimit = this.weeklyStartingBalance * this.config.weeklyLossLimitPct;
    if (this.weeklyStartingBalance > 0 && this.weeklyPnl <= -weeklyLimit) {
      this.triggerEmergencyShutdown(
        `Weekly loss limit reached (${this.weeklyPnl.toFixed(2)} ${this.currency} / limit -${weeklyLimit.toFixed(2)})`
      );
    }

    this.persist();
  }

  /**
   * Computes strictly conservative stake size (0.25% of balance by default).
   * Never increases stake after a loss (zero martingale / recovery staking).
   * Never exceeds available account balance.
   */
  computePlannedStake(): number {
    if (this.accountBalance <= 0) return 0;
    const raw = this.accountBalance * this.config.stakeTargetPct;
    const floored = Math.floor(raw * 100) / 100;
    return Math.min(floored, Math.floor(this.accountBalance * 100) / 100);
  }

  checkCanOpenTrade(params: {
    dataQuality: DataQualityReport;
    minSymbolStake: number | null;
    accountAuthorized: boolean;
    accountIsVirtual: boolean;
    demoVerified?: boolean;
    now?: Date;
  }): EntryRiskCheckResult {
    this.rollPeriodsIfNeeded(params.now ?? new Date());
    const reasons: string[] = [];
    const plannedStake = this.computePlannedStake();
    const isDemoVerified = params.demoVerified ?? this.demoVerified;

    if (this.emergencyShutdown) {
      reasons.push(`Emergency shutdown active: ${this.shutdownReason || 'Operator halt'}`);
    }

    if (this.executionUncertain) {
      reasons.push(`API execution uncertainty halt: ${this.uncertaintyReason || 'Reconciliation required'}`);
    }

    if (!params.accountAuthorized) {
      reasons.push('Deriv account is not authorized for trading');
    }

    // Strict cross-mode account-type enforcement
    if (this.tradingMode === 'demo') {
      if (!params.accountIsVirtual) {
        reasons.push('Real-money account rejected in DEMO mode (cross-mode safety lock)');
      }
      if (!isDemoVerified) {
        reasons.push('Explicit DEMO account verification required before opening trades');
      }
    } else {
      if (params.accountIsVirtual) {
        reasons.push('Virtual/DEMO account rejected in LIVE mode (cross-mode safety lock)');
      }
      if (!isDemoVerified) {
        reasons.push('Explicit LIVE real account verification required before opening trades');
      }
      if (!this.liveAuthorized) {
        reasons.push('Explicit LIVE real-money trading authorization required before opening trades');
      }
    }

    if (!params.dataQuality.isHealthy) {
      reasons.push(`Market data unreliable: ${params.dataQuality.reasons.join('; ')}`);
    }

    if (this.openContractsCount >= this.config.maxOpenContracts) {
      reasons.push(
        `Maximum open contracts reached (${this.openContractsCount}/${this.config.maxOpenContracts})`
      );
    }

    if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
      reasons.push(
        `Consecutive loss limit hit (${this.consecutiveLosses}/${this.config.maxConsecutiveLosses})`
      );
    }

    const dailyLimit = this.dailyStartingBalance * this.config.dailyLossLimitPct;
    if (this.dailyStartingBalance > 0 && this.dailyPnl <= -dailyLimit) {
      reasons.push(
        `Daily loss limit breached (${this.dailyPnl.toFixed(2)} <= -${dailyLimit.toFixed(2)} ${this.currency})`
      );
    }

    const weeklyLimit = this.weeklyStartingBalance * this.config.weeklyLossLimitPct;
    if (this.weeklyStartingBalance > 0 && this.weeklyPnl <= -weeklyLimit) {
      reasons.push(
        `Weekly loss limit breached (${this.weeklyPnl.toFixed(2)} <= -${weeklyLimit.toFixed(2)} ${this.currency})`
      );
    }

    if (this.accountBalance <= 0 || plannedStake <= 0) {
      reasons.push('Account balance insufficient to compute a valid risk-budgeted stake');
    }

    if (plannedStake > this.accountBalance) {
      reasons.push('Computed stake exceeds available account balance');
    }

    if (params.minSymbolStake !== null && plannedStake < params.minSymbolStake) {
      reasons.push(
        `Minimum symbol stake (${params.minSymbolStake} ${this.currency}) exceeds permitted risk budget (${plannedStake.toFixed(2)} ${this.currency} = ${(this.config.stakeTargetPct * 100).toFixed(2)}%)`
      );
    }

    return {
      allowed: reasons.length === 0,
      plannedStake,
      reasons,
    };
  }

  getSnapshot(minSymbolStake: number | null = null, dataQuality?: DataQualityReport): RiskSnapshot {
    const activeBlocks: string[] = [];
    if (this.emergencyShutdown) {
      activeBlocks.push(this.shutdownReason || 'Emergency shutdown active');
    }
    if (this.executionUncertain) {
      activeBlocks.push(`Execution uncertainty: ${this.uncertaintyReason || 'Reconcile required'}`);
    }
    if (!this.demoVerified) {
      activeBlocks.push(
        this.tradingMode === 'live'
          ? 'LIVE account verification pending'
          : 'DEMO account verification pending'
      );
    }
    if (this.tradingMode === 'live' && !this.liveAuthorized) {
      activeBlocks.push('LIVE authorization confirmation required');
    }
    if (this.openContractsCount >= this.config.maxOpenContracts) {
      activeBlocks.push(`Open contract limit (${this.openContractsCount}/${this.config.maxOpenContracts})`);
    }
    if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
      activeBlocks.push(`Max consecutive losses (${this.consecutiveLosses})`);
    }
    const dailyLimit = this.dailyStartingBalance * this.config.dailyLossLimitPct;
    if (this.dailyStartingBalance > 0 && this.dailyPnl <= -dailyLimit) {
      activeBlocks.push('Daily loss limit reached');
    }
    const weeklyLimit = this.weeklyStartingBalance * this.config.weeklyLossLimitPct;
    if (this.weeklyStartingBalance > 0 && this.weeklyPnl <= -weeklyLimit) {
      activeBlocks.push('Weekly loss limit reached');
    }
    const plannedStake = this.computePlannedStake();
    if (minSymbolStake !== null && plannedStake < minSymbolStake) {
      activeBlocks.push(`Min stake (${minSymbolStake}) exceeds ${(this.config.stakeTargetPct * 100).toFixed(2)}% budget (${plannedStake.toFixed(2)})`);
    }
    if (dataQuality && !dataQuality.isHealthy) {
      activeBlocks.push('Unreliable market data feed');
    }

    return {
      tradingAllowed: activeBlocks.length === 0,
      emergencyShutdown: this.emergencyShutdown,
      shutdownReason: this.shutdownReason,
      executionUncertain: this.executionUncertain,
      uncertaintyReason: this.uncertaintyReason,
      demoVerified: this.demoVerified,
      tradingMode: this.tradingMode,
      liveAuthorized: this.liveAuthorized,
      openContractsCount: this.openContractsCount,
      accountBalance: this.accountBalance,
      currency: this.currency,
      dailyStartingBalance: this.dailyStartingBalance,
      weeklyStartingBalance: this.weeklyStartingBalance,
      dailyPnl: this.dailyPnl,
      dailyPnlPct:
        this.dailyStartingBalance > 0 ? (this.dailyPnl / this.dailyStartingBalance) * 100 : 0,
      weeklyPnl: this.weeklyPnl,
      weeklyPnlPct:
        this.weeklyStartingBalance > 0 ? (this.weeklyPnl / this.weeklyStartingBalance) * 100 : 0,
      consecutiveLosses: this.consecutiveLosses,
      plannedStake,
      minSymbolStake,
      maxStakeBudgetRiskNote:
        'An Accumulator contract can lose the ENTIRE stake if a barrier is breached and early selling is unavailable or too late. Planned stake % is a position-sizing target, NOT a guaranteed maximum loss.',
      activeBlocks,
      lastUpdated: Date.now(),
    };
  }

  private rollPeriodsIfNeeded(now: Date): void {
    const dk = getDayKey(now);
    const wk = getWeekKey(now);
    if (dk !== this.dailyKey) {
      this.dailyKey = dk;
      this.dailyStartingBalance = this.accountBalance;
      this.dailyPnl = 0;
      this.consecutiveLosses = 0;
    }
    if (wk !== this.weeklyKey) {
      this.weeklyKey = wk;
      this.weeklyStartingBalance = this.accountBalance;
      this.weeklyPnl = 0;
    }
  }

  private persist(): void {
    if (!this.store) return;
    const state: PersistedRiskState = {
      dailyKey: this.dailyKey,
      weeklyKey: this.weeklyKey,
      dailyStartingBalance: this.dailyStartingBalance,
      weeklyStartingBalance: this.weeklyStartingBalance,
      dailyPnl: this.dailyPnl,
      weeklyPnl: this.weeklyPnl,
      consecutiveLosses: this.consecutiveLosses,
      emergencyShutdown: this.emergencyShutdown,
      shutdownReason: this.shutdownReason,
      executionUncertain: this.executionUncertain,
      uncertaintyReason: this.uncertaintyReason,
    };
    this.store.setRiskState(state);
  }
}

function getDayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function getWeekKey(d: Date): string {
  const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
