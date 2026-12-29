import type {
  AccumulatorEvaluation,
  EarlySaleDecision,
  EngineSnapshot,
  EnsembleDecision,
  OpenContractState,
  Tick,
} from '../shared/types';
import { loadEngineConfig, type EngineEnvConfig } from './config';
import { DerivWsClient, type DerivOpenContractData } from './derivClient';
import { evaluateEarlySale } from './earlySale';
import { EnsembleEngine } from './ensemble';
import { EntryEngine } from './entryEngine';
import { EngineLogger } from './logger';
import { MarketDataEngine } from './marketData';
import { RiskEngine } from './riskEngine';
import { EngineStore } from './store';
import { classifyMarketRegime, runAllStrategies } from './strategies';

export class ApexTradingOrchestrator {
  readonly config: EngineEnvConfig;
  readonly logger: EngineLogger;
  readonly store: EngineStore;
  readonly marketData: MarketDataEngine;
  readonly ensembleEngine: EnsembleEngine;
  readonly riskEngine: RiskEngine;
  readonly entryEngine: EntryEngine;
  readonly client: DerivWsClient;

  private running = false;
  private automationEnabled = false;
  private currentSymbol: string;
  private minSymbolStake: number | null = null;

  private connectionStatus: EngineSnapshot['connection']['status'] = 'disconnected';
  private reconnectAttempts = 0;
  private lastConnectionError: string | null = null;

  private accountAuthorized = false;
  private accountIsVirtual = true;
  private accountLoginId: string | null = null;
  private accountBalance = 0;
  private accountCurrency = 'USD';

  private lastEnsemble: EnsembleDecision | null = null;
  private lastAccumulator: AccumulatorEvaluation | null = null;
  private lastEarlySale: EarlySaleDecision | null = null;
  private openContract: OpenContractState | null = null;
  private sellInFlight = false;
  private evalTimer: NodeJS.Timeout | null = null;

  private readonly snapshotListeners = new Set<(snap: EngineSnapshot) => void>();

  constructor(configOverride?: Partial<EngineEnvConfig>) {
    const base = loadEngineConfig();
    this.config = { ...base, ...configOverride };
    this.currentSymbol = this.config.defaultSymbol;

    this.logger = new EngineLogger(this.config.dataDir);
    this.store = new EngineStore(this.config.dataDir);
    this.marketData = new MarketDataEngine(600, this.config.risk.maxTickStaleMs);
    this.ensembleEngine = new EnsembleEngine(
      this.config.weights,
      this.config.risk.minEnsembleScore
    );
    this.riskEngine = new RiskEngine({
      config: this.config.risk,
      logger: this.logger,
      store: this.store,
      tradingMode: this.config.tradingMode,
      liveAuthorized: this.config.tradingMode === 'live' && this.config.allowLiveTrading,
      initialBalance: 0,
      currency: 'USD',
    });
    this.entryEngine = new EntryEngine({
      marketData: this.marketData,
      ensembleEngine: this.ensembleEngine,
      riskEngine: this.riskEngine,
      store: this.store,
      logger: this.logger,
    });

    // Restore persisted open contract so restarts never forget active positions
    this.openContract = this.store.getState().openContract;
    this.riskEngine.setOpenContractsCount(this.openContract && !this.openContract.isSold ? 1 : 0);

    this.client = new DerivWsClient({
      wsUrl: this.config.derivWsUrl,
      appId: this.config.derivAppId,
      logger: this.logger,
      events: {
        onStatus: (status, err, attempts) => {
          this.connectionStatus = status;
          this.lastConnectionError = err;
          this.reconnectAttempts = attempts;
          this.marketData.setConnected(status === 'connected');
          this.broadcast();
        },
        onTick: (tick) => this.handleIncomingTick(tick),
        onOpenContract: (data) => this.handleOpenContractUpdate(data),
        onBalance: (balance, currency) => {
          this.accountBalance = balance;
          this.accountCurrency = currency;
          this.riskEngine.setAccountBalance(balance, currency);
          this.broadcast();
        },
        onReconnected: () => {
          this.logger.info('system', 'Deriv WS reconnected — running safe state reconciliation');
          this.reconcileAfterConnect().catch((err) => {
            this.logger.error('system', `Reconciliation failed: ${(err as Error).message}`);
          });
        },
      },
    });
  }

  onSnapshot(listener: (snap: EngineSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.logger.info('system', `Starting APEX Engine (Phase 1) in ${this.config.tradingMode.toUpperCase()} mode`);

    try {
      await this.client.connect();
      await this.reconcileAfterConnect();
    } catch (err) {
      this.logger.error('api', `Initial Deriv connection failed (will keep retrying): ${(err as Error).message}`);
    }

    // Periodic strategy evaluation & safe automated loop (every 2 seconds)
    this.evalTimer = setInterval(() => {
      this.runEvaluationCycle().catch((err) => {
        this.logger.error('system', `Evaluation cycle error: ${(err as Error).message}`);
      });
    }, 2000);

    this.broadcast();
  }

  stop(): void {
    this.running = false;
    this.automationEnabled = false;
    if (this.evalTimer) {
      clearInterval(this.evalTimer);
      this.evalTimer = null;
    }
    this.client.disconnect();
    this.logger.info('system', 'APEX Engine stopped');
    this.broadcast();
  }

  setAutomationEnabled(enabled: boolean): { ok: boolean; message: string } {
    if (enabled) {
      const snap = this.riskEngine.getSnapshot(this.minSymbolStake, this.marketData.assessQuality(this.currentSymbol));
      if (snap.emergencyShutdown) {
        return {
          ok: false,
          message: `Cannot enable automation while emergency shutdown is active: ${snap.shutdownReason || 'Operator halt'}`,
        };
      }
      if (!this.accountAuthorized) {
        this.logger.warn('risk', 'Automation enabled in monitor-only mode (no Deriv API token configured)');
        this.automationEnabled = true;
        this.broadcast();
        return {
          ok: true,
          message: 'Monitor-only mode enabled (set DERIV_API_TOKEN for demo order execution)',
        };
      }
    }
    this.automationEnabled = enabled;
    this.logger.info('system', `Automated trading ${enabled ? 'enabled' : 'paused'}`);
    this.broadcast();
    return { ok: true, message: enabled ? 'Automation enabled' : 'Automation paused' };
  }

  emergencyStop(reason = 'Manual operator emergency stop'): void {
    this.automationEnabled = false;
    this.riskEngine.triggerEmergencyShutdown(reason);
    if (this.openContract && !this.openContract.isSold && this.openContract.isValidToSell) {
      this.attemptConfirmedSell('EMERGENCY_EXIT', [reason]).catch(() => {
        // Logged in attemptConfirmedSell
      });
    }
    this.broadcast();
  }

  manualRestart(): { ok: boolean; message: string } {
    const res = this.riskEngine.manualRestart();
    this.broadcast();
    return res;
  }

  async switchSymbol(symbol: string): Promise<{ ok: boolean; message: string }> {
    if (!this.config.enabledSymbols.includes(symbol)) {
      return { ok: false, message: `Unsupported symbol: ${symbol}` };
    }
    if (this.openContract && !this.openContract.isSold) {
      return {
        ok: false,
        message: 'Cannot switch symbol while an Accumulator contract is open',
      };
    }
    this.currentSymbol = symbol;
    this.lastEnsemble = null;
    this.lastAccumulator = null;
    this.minSymbolStake = null;
    if (this.client.isOpen()) {
      await this.client.forgetAllTicks();
      await this.bootstrapSymbolData(symbol);
    }
    this.broadcast();
    return { ok: true, message: `Switched market feed to ${symbol}` };
  }

  async triggerManualSell(): Promise<{ ok: boolean; message: string }> {
    if (!this.openContract || this.openContract.isSold) {
      return { ok: false, message: 'No open contract to sell' };
    }
    if (!this.openContract.isValidToSell) {
      return {
        ok: false,
        message: 'Contract currently reports selling unavailable — emergency monitoring active',
      };
    }
    const ok = await this.attemptConfirmedSell('EMERGENCY_EXIT', ['Manual early sell requested by operator']);
    return ok
      ? { ok: true, message: 'Sell confirmed by Deriv API' }
      : { ok: false, message: 'Sell was not confirmed — contract remains monitored' };
  }

  private async reconcileAfterConnect(): Promise<void> {
    if (!this.client.isOpen()) return;

    // 1. Authorize if token is provided via env (never hardcoded)
    if (this.config.derivApiToken) {
      try {
        const auth = await this.client.authorize(this.config.derivApiToken);
        this.accountAuthorized = true;
        this.accountIsVirtual = auth.is_virtual === 1;
        this.accountLoginId = auth.loginid;
        this.accountBalance = auth.balance;
        this.accountCurrency = auth.currency;
        this.riskEngine.setAccountBalance(auth.balance, auth.currency);
        await this.client.subscribeBalance();
        this.logger.info(
          'api',
          `Authorized Deriv ${this.accountIsVirtual ? 'DEMO' : 'LIVE'} account ${auth.loginid}`
        );

        // Hard safety gate: if token belongs to a LIVE account without explicit opt-in, halt!
        if (!this.accountIsVirtual && (!this.config.allowLiveTrading || this.config.tradingMode !== 'live')) {
          this.automationEnabled = false;
          this.riskEngine.triggerEmergencyShutdown(
            'Real-money Deriv token detected while system is locked to DEMO mode'
          );
        }

        // Reconcile portfolio so open contracts are never forgotten across reconnects/restarts
        await this.reconcileOpenContracts();
      } catch (err) {
        this.accountAuthorized = false;
        this.logger.error('api', `Deriv authorization failed: ${(err as Error).message}`);
      }
    } else {
      this.logger.info('api', 'No DERIV_API_TOKEN configured — running in public live market data mode');
    }

    // 2. Load history + subscribe to current symbol ticks
    await this.bootstrapSymbolData(this.currentSymbol);
    this.broadcast();
  }

  private async reconcileOpenContracts(): Promise<void> {
    try {
      const portfolio = await this.client.getPortfolio();
      const accuContracts = portfolio.filter((c) => c.contract_type.toUpperCase() === 'ACCU');

      if (accuContracts.length > 0) {
        const c = accuContracts[0];
        this.logger.warn('system', `Reconciled active ACCU contract #${c.contract_id} from Deriv portfolio`);
        const poc = await this.client.subscribeOpenContract(c.contract_id);
        this.handleOpenContractUpdate(poc);
      } else if (this.openContract && !this.openContract.isSold) {
        // Verify persisted contract snapshot before assuming it disappeared
        const snap = await this.client.getOpenContractSnapshot(this.openContract.contractId);
        this.handleOpenContractUpdate(snap);
      }
    } catch (err) {
      this.logger.error('system', `Portfolio reconciliation error: ${(err as Error).message}`);
    }
  }

  private async bootstrapSymbolData(symbol: string): Promise<void> {
    try {
      const history = await this.client.getTicksHistory(symbol, 200);
      this.marketData.clearSymbol(symbol);
      const count = this.marketData.ingestHistory(symbol, history.times, history.prices);
      this.logger.info('api', `Loaded ${count} historical ticks for ${symbol}`);
    } catch (err) {
      this.logger.warn('api', `Failed to load tick history for ${symbol}: ${(err as Error).message}`);
    }

    try {
      const specs = await this.client.getContractsFor(symbol);
      if (specs.hasAccumulator) {
        this.minSymbolStake = specs.minStake;
      } else {
        this.minSymbolStake = null;
        this.logger.warn('risk', `Symbol ${symbol} does not currently report ACCU availability`);
      }
    } catch (err) {
      this.logger.warn('api', `contracts_for failed for ${symbol}: ${(err as Error).message}`);
    }

    try {
      await this.client.subscribeTicks(symbol);
      this.logger.info('api', `Subscribed to live tick stream for ${symbol}`);
    } catch (err) {
      this.logger.error('api', `Failed to subscribe to ticks for ${symbol}: ${(err as Error).message}`);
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
    this.evaluateCurrentMarketState();
    this.broadcast();
  }

  private handleOpenContractUpdate(poc: DerivOpenContractData): void {
    const contractId = String(poc.contract_id);
    const now = Date.now();
    const buyPrice = Number(poc.buy_price ?? this.openContract?.buyPrice ?? 0);
    const profit = Number(poc.profit ?? 0);
    const isSold = Number(poc.is_sold ?? 0) === 1 || poc.status === 'won' || poc.status === 'lost' || poc.status === 'sold';

    const updated: OpenContractState = {
      contractId,
      proposalId: this.openContract?.proposalId ?? '',
      clientOrderId: this.openContract?.clientOrderId ?? '',
      symbol: poc.underlying ?? poc.symbol ?? this.openContract?.symbol ?? this.currentSymbol,
      growthRate: (Number(poc.growth_rate ?? this.openContract?.growthRate ?? 0.01) as OpenContractState['growthRate']),
      currency: poc.currency ?? this.openContract?.currency ?? this.accountCurrency,
      buyPrice,
      currentSpot: Number(poc.current_spot ?? this.openContract?.currentSpot ?? 0),
      highBarrier: poc.high_barrier !== undefined ? Number(poc.high_barrier) : (this.openContract?.highBarrier ?? null),
      lowBarrier: poc.low_barrier !== undefined ? Number(poc.low_barrier) : (this.openContract?.lowBarrier ?? null),
      bidPrice: poc.bid_price !== undefined ? Number(poc.bid_price) : null,
      profit,
      profitPct: buyPrice > 0 ? (profit / buyPrice) * 100 : 0,
      tickCount: Number(poc.tick_count ?? this.openContract?.tickCount ?? 0),
      tickPassed: Number(poc.tick_passed ?? this.openContract?.tickPassed ?? 0),
      isValidToSell: Number(poc.is_valid_to_sell ?? 0) === 1,
      isSold,
      status: isSold ? (poc.status === 'won' ? 'won' : poc.status === 'lost' ? 'lost' : 'sold') : 'open',
      entryTime: this.openContract?.entryTime ?? (poc.date_start ? poc.date_start * 1000 : now),
      lastUpdateTime: now,
      sellUnavailableSince:
        !isSold && Number(poc.is_valid_to_sell ?? 0) !== 1
          ? (this.openContract?.sellUnavailableSince ?? now)
          : null,
      emergencyMonitoring: !isSold && Number(poc.is_valid_to_sell ?? 0) !== 1,
      entryEnsembleScore: this.openContract?.entryEnsembleScore ?? 0,
      entryRegime: this.openContract?.entryRegime ?? 'unknown',
    };

    this.openContract = updated;

    if (isSold) {
      this.logger.info('trade', `Contract #${contractId} closed (${updated.status}) PnL=${profit.toFixed(2)} ${updated.currency}`);
      this.store.setOpenContract(null);
      this.riskEngine.setOpenContractsCount(0);
      this.riskEngine.recordTradeOutcome(profit);

      const existing = this.store.getState().trades.find((t) => t.contractId === contractId);
      if (existing) {
        this.store.upsertTrade({
          ...existing,
          exitTime: now,
          exitSpot: updated.currentSpot,
          profit,
          profitPct: updated.profitPct,
          outcome: profit > 0 ? 'win' : profit < 0 ? 'loss' : 'breakeven',
          exitAction: existing.exitAction ?? (poc.status === 'lost' ? 'BARRIER_BREACH' : 'RECONCILED'),
          ticksPassed: updated.tickPassed,
        });
      }
      this.openContract = null;
      this.lastEarlySale = null;
    } else {
      this.store.setOpenContract(updated);
      this.riskEngine.setOpenContractsCount(1);
    }

    this.broadcast();
  }

  private evaluateCurrentMarketState(): void {
    const ticks = this.marketData.getTicks(this.currentSymbol);
    const prices = ticks.map((t) => t.quote);
    if (prices.length === 0) return;

    const regime = classifyMarketRegime(prices);
    const strategies = runAllStrategies({
      symbol: this.currentSymbol,
      ticks,
      prices,
      candles10s: this.marketData.getCandles(this.currentSymbol, 10),
      candles30s: this.marketData.getCandles(this.currentSymbol, 30),
      candles60s: this.marketData.getCandles(this.currentSymbol, 60),
      regime,
    });

    this.lastEnsemble = this.ensembleEngine.evaluate({
      symbol: this.currentSymbol,
      regime,
      strategies,
    });
  }

  private async runEvaluationCycle(): Promise<void> {
    if (!this.running) return;
    this.evaluateCurrentMarketState();

    const dataQuality = this.marketData.assessQuality(this.currentSymbol);

    // 1. Monitor open contract continuously for early exit
    if (this.openContract && !this.openContract.isSold) {
      const ticks = this.marketData.getTicks(this.currentSymbol, 8);
      let approachSpeed = 0;
      if (ticks.length >= 2) {
        const dt = Math.max(1, ticks[ticks.length - 1].epoch - ticks[0].epoch);
        let sumAbs = 0;
        for (let i = 1; i < ticks.length; i++) {
          sumAbs += Math.abs(ticks[i].quote - ticks[i - 1].quote);
        }
        approachSpeed = sumAbs / dt;
      }

      const sale = evaluateEarlySale({
        contract: this.openContract,
        ensemble: this.lastEnsemble,
        dataQuality,
        barrierApproachSpeed: approachSpeed,
        riskConfig: this.config.risk,
      });
      this.lastEarlySale = sale;

      if (sale.shouldSell) {
        if (sale.canSellNow) {
          await this.attemptConfirmedSell(sale.action, sale.reasons);
        } else {
          this.openContract.emergencyMonitoring = true;
          this.logger.warn(
            'risk',
            `Emergency monitoring: ${sale.action} requested for #${this.openContract.contractId} but selling unavailable`
          );
        }
      }
      this.broadcast();
      return;
    }

    // 2. Automated entry when enabled & authorized
    if (this.automationEnabled && this.accountAuthorized && this.client.isOpen()) {
      const res = await this.entryEngine.attemptEntry({
        client: this.client,
        symbol: this.currentSymbol,
        accountAuthorized: this.accountAuthorized,
        accountIsVirtual: this.accountIsVirtual,
        currency: this.accountCurrency,
        minSymbolStake: this.minSymbolStake,
      });
      if (res.ensemble) this.lastEnsemble = res.ensemble;
      if (res.accumulator) this.lastAccumulator = res.accumulator;
      if (res.entered && res.openContract) {
        this.openContract = res.openContract;
        try {
          await this.client.subscribeOpenContract(res.openContract.contractId);
        } catch (err) {
          this.logger.error(
            'api',
            `Failed to subscribe to open contract #${res.openContract.contractId}: ${(err as Error).message}`
          );
        }
      }
      this.broadcast();
    }
  }

  private async attemptConfirmedSell(
    action: NonNullable<EarlySaleDecision['action']>,
    reasons: string[]
  ): Promise<boolean> {
    if (!this.openContract || this.openContract.isSold || this.sellInFlight) return false;
    this.sellInFlight = true;
    const contractId = this.openContract.contractId;
    try {
      this.logger.info('trade', `Requesting confirmed sell (${action}) for #${contractId}`, { reasons });
      const sellRes = await this.client.sellContract(contractId, 0);
      const profit = Math.round((sellRes.sold_for - this.openContract.buyPrice) * 100) / 100;
      const now = Date.now();

      const existing = this.store.getState().trades.find((t) => t.contractId === contractId);
      if (existing) {
        this.store.upsertTrade({
          ...existing,
          exitTime: now,
          exitSpot: this.openContract.currentSpot,
          profit,
          profitPct: this.openContract.buyPrice > 0 ? (profit / this.openContract.buyPrice) * 100 : 0,
          outcome: profit > 0 ? 'win' : profit < 0 ? 'loss' : 'breakeven',
          exitAction: action,
          exitReasons: reasons,
          ticksPassed: this.openContract.tickPassed,
        });
      }

      this.openContract = null;
      this.lastEarlySale = null;
      this.store.setOpenContract(null);
      this.riskEngine.setOpenContractsCount(0);
      this.riskEngine.recordTradeOutcome(profit);
      this.accountBalance = sellRes.balance_after;
      this.riskEngine.setAccountBalance(sellRes.balance_after, this.accountCurrency);
      this.logger.info('trade', `Confirmed sell for #${contractId} soldFor=${sellRes.sold_for} pnl=${profit}`);
      return true;
    } catch (err) {
      // NEVER falsely assume the contract closed if the sell API call fails
      if (this.openContract) {
        this.openContract.emergencyMonitoring = true;
      }
      this.logger.error('api', `Sell FAILED for #${contractId}: ${(err as Error).message}`);
      return false;
    } finally {
      this.sellInFlight = false;
    }
  }

  getSnapshot(): EngineSnapshot {
    const dataQuality = this.marketData.assessQuality(this.currentSymbol);
    const trades = this.store.getTrades(100);
    const closed = trades.filter((t) => t.outcome !== 'open' && t.profit !== null);
    const wins = closed.filter((t) => (t.profit ?? 0) > 0).length;
    const losses = closed.filter((t) => (t.profit ?? 0) < 0).length;
    const netPnl = Math.round(closed.reduce((acc, t) => acc + (t.profit ?? 0), 0) * 100) / 100;

    let runningBal = this.riskEngine.getSnapshot().dailyStartingBalance || this.accountBalance || 0;
    let peak = runningBal;
    let maxDd = 0;
    for (const t of [...closed].reverse()) {
      runningBal += t.profit ?? 0;
      peak = Math.max(peak, runningBal);
      maxDd = Math.max(maxDd, peak - runningBal);
    }

    return {
      timestamp: Date.now(),
      phase: 1,
      version: '1.0.0-phase1',
      running: this.running,
      automationEnabled: this.automationEnabled,
      tradingMode: this.riskEngine.getSnapshot().tradingMode,
      liveAuthorized: this.riskEngine.getSnapshot().liveAuthorized,
      symbol: this.currentSymbol,
      enabledSymbols: this.config.enabledSymbols,
      account: {
        connected: this.client.isOpen(),
        authorized: this.accountAuthorized,
        isVirtual: this.accountIsVirtual,
        loginId: this.accountLoginId,
        balance: this.accountBalance,
        currency: this.accountCurrency,
        hasToken: this.config.derivApiToken.length > 0,
      },
      connection: {
        wsUrl: this.config.derivWsUrl,
        appId: this.config.derivAppId,
        status: this.connectionStatus,
        reconnectAttempts: this.reconnectAttempts,
        lastError: this.lastConnectionError,
      },
      dataQuality,
      latestTick: this.marketData.getLatestTick(this.currentSymbol),
      recentTicks: this.marketData.getTicks(this.currentSymbol, 120),
      ensemble: this.lastEnsemble,
      accumulator: this.lastAccumulator,
      openContract: this.openContract,
      lastEarlySale: this.lastEarlySale,
      risk: this.riskEngine.getSnapshot(this.minSymbolStake, dataQuality),
      recentTrades: trades.slice(0, 30),
      stats: {
        totalTrades: closed.length,
        wins,
        losses,
        winRatePct: closed.length > 0 ? Math.round((wins / closed.length) * 1000) / 10 : 0,
        netPnl,
        maxDrawdown: Math.round(maxDd * 100) / 100,
        maxDrawdownPct: peak > 0 ? Math.round((maxDd / peak) * 10000) / 100 : 0,
      },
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
