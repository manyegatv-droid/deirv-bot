import type {
  AccumulatorEvaluation,
  DemoVerificationStatus,
  EarlySaleDecision,
  EngineSnapshot,
  EnsembleDecision,
  ExecutionStatusSnapshot,
  GrowthRate,
  OpenContractState,
  Tick,
} from '../shared/types';
import { ALLOWED_GROWTH_RATES, loadEngineConfig, type EngineEnvConfig } from './config';
import { createDerivDemoOtpSession } from './derivAuth';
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

  /** Public market-data WebSocket client (NO token ever sent on this socket). */
  readonly publicClient: DerivWsClient;
  /** Separate authenticated WebSocket client (backend-only DERIV_API_TOKEN). */
  readonly authClient: DerivWsClient;

  private running = false;
  private automationEnabled = false;
  private currentSymbol: string;
  private minSymbolStake: number | null = null;
  private supportedGrowthRates: GrowthRate[] = [...ALLOWED_GROWTH_RATES];

  private publicStatus: EngineSnapshot['connection']['status'] = 'disconnected';
  private publicReconnectAttempts = 0;
  private publicLastError: string | null = null;
  private publicLastHeartbeatAt: number | null = null;

  private authStatus: EngineSnapshot['account']['authConnectionStatus'] = 'disconnected';
  private authLastError: string | null = null;
  private authLastHeartbeatAt: number | null = null;

  private accountAuthorized = false;
  private accountIsVirtual = false;
  private accountLoginId: string | null = null;
  private accountBalance = 0;
  private accountCurrency = 'USD';
  private demoVerificationStatus: DemoVerificationStatus = 'no_token';
  private demoVerifiedAt: number | null = null;
  private demoVerificationNote: string | null = null;

  private lastEnsemble: EnsembleDecision | null = null;
  private lastAccumulator: AccumulatorEvaluation | null = null;
  private lastEarlySale: EarlySaleDecision | null = null;
  private executionStatus: ExecutionStatusSnapshot = {
    stage: 'idle',
    message: 'Engine initialized — awaiting live feed and verified demo account',
    proposalId: null,
    growthRate: null,
    stake: null,
    barrierSafetyScore: null,
    contractId: null,
    updatedAt: Date.now(),
  };

  private openContract: OpenContractState | null = null;
  private sellInFlight = false;
  private lastSellAttemptAt = 0;
  private evalTimer: NodeJS.Timeout | null = null;
  private authReconnectTimer: NodeJS.Timeout | null = null;
  private authReconnectAttempts = 0;
  private authSocketMode: 'none' | 'otp' | 'legacy' = 'none';
  private authRejectedLive = false;

  private readonly snapshotListeners = new Set<(snap: EngineSnapshot) => void>();

  constructor(configOverride?: Partial<EngineEnvConfig>) {
    const base = loadEngineConfig();
    this.config = {
      ...base,
      ...configOverride,
      // Enforce permanent demo-only lock even if overrides are supplied
      tradingMode: 'demo',
      allowLiveTrading: false,
    };
    this.currentSymbol = this.config.defaultSymbol;

    this.logger = new EngineLogger(this.config.dataDir);
    if (this.config.derivApiToken) {
      this.logger.registerSecret(this.config.derivApiToken);
      this.demoVerificationStatus = 'unverified';
      this.demoVerificationNote = 'DERIV_API_TOKEN present — awaiting demo account verification';
    } else {
      this.demoVerificationStatus = 'no_token';
      this.demoVerificationNote = 'Set DERIV_API_TOKEN on backend to verify a Deriv DEMO account';
    }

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
      tradingMode: 'demo',
      liveAuthorized: false,
      initialBalance: 0,
      currency: 'USD',
    });
    this.entryEngine = new EntryEngine({
      marketData: this.marketData,
      ensembleEngine: this.ensembleEngine,
      riskEngine: this.riskEngine,
      store: this.store,
      logger: this.logger,
      onStatus: (status) => {
        this.executionStatus = status;
      },
    });

    // Restore persisted open contract so restarts never forget active positions
    this.openContract = this.store.getState().openContract;
    this.riskEngine.setOpenContractsCount(this.openContract && !this.openContract.isSold ? 1 : 0);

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
          if (status !== 'connected' && this.automationEnabled) {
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

    // 2. Separate authenticated WebSocket (demo execution, portfolio, open contract stream)
    // Uses skipAutoReconnect because modern Deriv OTP URLs are single-use (120s TTL);
    // reconnects always request a fresh OTP via verifyDemoAccountAndReconcile().
    this.authClient = new DerivWsClient({
      label: 'demo-auth',
      wsUrl: this.config.derivWsUrl,
      appId: this.config.derivAppId,
      logger: this.logger,
      skipAutoReconnect: this.config.derivAuthMode !== 'legacy_ws',
      events: {
        onStatus: (status, err) => {
          this.authStatus = status;
          this.authLastError = err;
          if (status !== 'connected') {
            this.accountAuthorized = false;
            this.riskEngine.setDemoVerified(false);
            if (this.demoVerificationStatus === 'verified_demo') {
              this.demoVerificationStatus = 'unverified';
              this.demoVerificationNote = 'Authenticated connection dropped — re-verification pending on reconnect';
            }
            if (
              status === 'disconnected' &&
              this.running &&
              this.config.derivApiToken &&
              !this.authRejectedLive &&
              this.config.derivAuthMode !== 'legacy_ws'
            ) {
              this.scheduleAuthReconnect();
            }
          } else {
            this.authReconnectAttempts = 0;
            this.clearAuthReconnectTimer();
          }
          this.broadcast();
        },
        onHeartbeat: (ts) => {
          this.authLastHeartbeatAt = ts;
        },
        onOpenContract: (data) => this.handleOpenContractUpdate(data),
        onBalance: (balance, currency) => {
          this.accountBalance = balance;
          this.accountCurrency = currency;
          this.riskEngine.setAccountBalance(balance, currency);
          this.broadcast();
        },
        onReconnected: () => {
          if (this.config.derivApiToken && !this.authRejectedLive && this.authSocketMode === 'legacy') {
            this.logger.info('system', 'Authenticated Deriv socket reconnected — re-verifying demo account & reconciling');
            this.verifyDemoAccountAndReconcile().catch((err) => {
              this.logger.error('system', `Auth reconnect reconciliation failed: ${(err as Error).message}`);
            });
          }
        },
      },
    });
  }

  private clearAuthReconnectTimer(): void {
    if (this.authReconnectTimer) {
      clearTimeout(this.authReconnectTimer);
      this.authReconnectTimer = null;
    }
  }

  private scheduleAuthReconnect(): void {
    if (this.authReconnectTimer || !this.running || this.authRejectedLive) return;
    const delayMs = Math.min(30000, 2000 * Math.pow(2, Math.min(this.authReconnectAttempts, 4)));
    this.authReconnectAttempts += 1;
    this.authReconnectTimer = setTimeout(() => {
      this.authReconnectTimer = null;
      if (!this.running || this.authRejectedLive || !this.config.derivApiToken) return;
      this.verifyDemoAccountAndReconcile().catch((err) => {
        this.logger.error('api', `Scheduled demo auth reconnect failed: ${(err as Error).message}`);
      });
    }, delayMs);
  }

  onSnapshot(listener: (snap: EngineSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.logger.info(
      'system',
      `Starting APEX Engine (DEMO-ONLY hard lock, app_id=${this.config.derivAppId}, symbol=${this.currentSymbol})`
    );

    // Connect public feed independently of token auth
    try {
      await this.publicClient.connect();
      await this.bootstrapSymbolData(this.currentSymbol);
    } catch (err) {
      this.logger.error('api', `Initial public feed connection failed (retrying): ${(err as Error).message}`);
    }

    // Connect separate authenticated demo channel only when backend token is configured
    if (this.config.derivApiToken) {
      try {
        await this.verifyDemoAccountAndReconcile();
      } catch (err) {
        this.demoVerificationStatus = 'failed';
        this.demoVerificationNote = `Auth connection failed: ${(err as Error).message}`;
        this.logger.error('api', `Initial authenticated connection failed (retrying): ${(err as Error).message}`);
      }
    } else {
      this.logger.info('api', 'No DERIV_API_TOKEN configured — public feed active; automated demo execution locked');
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
    this.clearAuthReconnectTimer();
    if (this.evalTimer) {
      clearInterval(this.evalTimer);
      this.evalTimer = null;
    }
    this.publicClient.disconnect();
    this.authClient.disconnect();
    this.logger.info('system', 'APEX Engine stopped');
    this.broadcast();
  }

  /**
   * Explicitly connects/authorizes and verifies the backend DERIV_API_TOKEN belongs
   * to a virtual DEMO account before allowing automated trading.
   */
  async verifyDemoAccountAndReconcile(): Promise<{ ok: boolean; message: string; status: DemoVerificationStatus }> {
    this.clearAuthReconnectTimer();
    if (!this.config.derivApiToken) {
      this.demoVerificationStatus = 'no_token';
      this.demoVerificationNote = 'No DERIV_API_TOKEN configured in backend environment variables';
      this.riskEngine.setDemoVerified(false);
      this.broadcast();
      return { ok: false, message: this.demoVerificationNote, status: this.demoVerificationStatus };
    }

    if (this.authRejectedLive) {
      return {
        ok: false,
        message: this.demoVerificationNote || 'Real-money account rejected permanently.',
        status: 'rejected_live',
      };
    }

    this.demoVerificationStatus = 'verifying';
    this.demoVerificationNote = 'Verifying Deriv DEMO account identity via backend token...';
    this.broadcast();

    const isModernPublicWs = /\/trading\/v1\/options\/ws\//i.test(this.config.derivWsUrl);
    const shouldTryOtp =
      this.config.derivAuthMode === 'otp_rest' ||
      (this.config.derivAuthMode === 'auto' && (isModernPublicWs || !/websockets\/v3/i.test(this.config.derivWsUrl)));

    let lastOtpError: string | null = null;

    if (shouldTryOtp) {
      const otpRes = await createDerivDemoOtpSession({
        restBaseUrl: this.config.derivRestBaseUrl,
        appId: this.config.derivAppId,
        token: this.config.derivApiToken,
      });

      if (otpRes.ok) {
        try {
          const otpMatch = otpRes.wsUrl.match(/[?&]otp=([^&]+)/i);
          if (otpMatch?.[1]) {
            this.logger.registerSecret(decodeURIComponent(otpMatch[1]));
          }
          this.authSocketMode = 'otp';
          this.authClient.disconnect();
          await this.authClient.connect(otpRes.wsUrl);

          const bal = await this.authClient.getBalance();
          await this.authClient.subscribeBalance().catch(() => {});

          this.accountLoginId = otpRes.account.accountId;
          this.accountBalance = bal.balance;
          this.accountCurrency = bal.currency || otpRes.account.currency;
          this.accountIsVirtual = true;
          this.authRejectedLive = false;
          this.accountAuthorized = true;
          this.demoVerificationStatus = 'verified_demo';
          this.demoVerifiedAt = Date.now();
          this.demoVerificationNote = `Verified Deriv DEMO account ${otpRes.account.accountId} via Options API OTP (${this.accountCurrency})`;
          this.riskEngine.setDemoVerified(true);
          this.riskEngine.setAccountBalance(this.accountBalance, this.accountCurrency);
          this.logger.info('api', this.demoVerificationNote);

          const reconcileRes = await this.reconcileOpenContracts();
          this.broadcast();
          if (!reconcileRes.ok) {
            return {
              ok: true,
              message: `${this.demoVerificationNote}, reconciliation pending: ${reconcileRes.message}`,
              status: 'verified_demo',
            };
          }
          return { ok: true, message: this.demoVerificationNote, status: 'verified_demo' };
        } catch (err) {
          this.accountAuthorized = false;
          this.riskEngine.setDemoVerified(false);
          this.demoVerificationStatus = 'failed';
          this.demoVerificationNote = `Deriv OTP WebSocket failed: ${(err as Error).message}`;
          this.logger.error('api', this.demoVerificationNote);
          this.broadcast();
          return { ok: false, message: this.demoVerificationNote, status: 'failed' };
        }
      }

      if (otpRes.reason === 'rejected_live') {
        this.authRejectedLive = true;
        this.accountAuthorized = false;
        this.automationEnabled = false;
        this.riskEngine.setDemoVerified(false);
        this.demoVerificationStatus = 'rejected_live';
        this.demoVerificationNote = otpRes.message;
        this.riskEngine.triggerEmergencyShutdown(this.demoVerificationNote);
        this.authClient.disconnect();
        this.broadcast();
        return { ok: false, message: this.demoVerificationNote, status: 'rejected_live' };
      }

      lastOtpError = otpRes.message;
      // Do NOT fall back to legacy WS if explicitly set to otp_rest or if configured URL is modern Options public WS (legacy /v3 returns HTTP 530)
      if (this.config.derivAuthMode === 'otp_rest' || isModernPublicWs) {
        this.accountAuthorized = false;
        this.riskEngine.setDemoVerified(false);
        this.demoVerificationStatus = 'failed';
        this.demoVerificationNote = `Demo verification failed: ${otpRes.message}`;
        this.logger.error('api', this.demoVerificationNote);
        this.broadcast();
        return { ok: false, message: this.demoVerificationNote, status: 'failed' };
      }
    }

    // Legacy WebSocket v3 authorize flow (used for mock WS servers or explicit DERIV_AUTH_MODE=legacy_ws)
    try {
      this.authSocketMode = 'legacy';
      if (!this.authClient.isOpen()) {
        await this.authClient.connect(this.config.derivWsUrl);
      }
      const auth = await this.authClient.authorize(this.config.derivApiToken);
      const isVirtualFlag = auth.is_virtual === 1;
      const isVirtualLoginId = /^VR/i.test(auth.loginid.trim());

      this.accountLoginId = auth.loginid;
      this.accountBalance = auth.balance;
      this.accountCurrency = auth.currency;
      this.accountIsVirtual = isVirtualFlag && isVirtualLoginId;

      if (!this.accountIsVirtual) {
        // Hard permanent block against real-money tokens
        this.authRejectedLive = true;
        this.accountAuthorized = false;
        this.automationEnabled = false;
        this.riskEngine.setDemoVerified(false);
        this.demoVerificationStatus = 'rejected_live';
        this.demoVerificationNote = `REJECTED: Account ${auth.loginid} is NOT a verified Deriv DEMO account. Real-money execution is permanently disabled.`;
        this.riskEngine.triggerEmergencyShutdown(this.demoVerificationNote);
        this.authClient.disconnect();
        this.broadcast();
        return { ok: false, message: this.demoVerificationNote, status: 'rejected_live' };
      }

      this.authRejectedLive = false;
      this.accountAuthorized = true;
      this.demoVerificationStatus = 'verified_demo';
      this.demoVerifiedAt = Date.now();
      this.demoVerificationNote = `Verified Deriv DEMO account ${auth.loginid} (${auth.currency})`;
      this.riskEngine.setDemoVerified(true);
      this.riskEngine.setAccountBalance(auth.balance, auth.currency);

      await this.authClient.subscribeBalance();
      this.logger.info('api', this.demoVerificationNote);

      const reconcileRes = await this.reconcileOpenContracts();
      if (!reconcileRes.ok) {
        this.broadcast();
        return {
          ok: true,
          message: `${this.demoVerificationNote}, but reconciliation needs retry: ${reconcileRes.message}`,
          status: 'verified_demo',
        };
      }

      this.broadcast();
      return { ok: true, message: this.demoVerificationNote, status: 'verified_demo' };
    } catch (err) {
      this.accountAuthorized = false;
      this.riskEngine.setDemoVerified(false);
      this.demoVerificationStatus = 'failed';
      const detail = lastOtpError ? `${(err as Error).message} (OTP flow: ${lastOtpError})` : (err as Error).message;
      this.demoVerificationNote = `Verification failed: ${detail}`;
      this.logger.error('api', this.demoVerificationNote);
      this.broadcast();
      return { ok: false, message: this.demoVerificationNote, status: 'failed' };
    }
  }

  /**
   * Explicitly reconciles open contracts, persisted trades, and account balance with Deriv.
   * Clears execution-uncertainty halt ONLY after Deriv confirms portfolio state cleanly.
   */
  async reconcileOpenContracts(): Promise<{ ok: boolean; message: string }> {
    if (!this.authClient.isOpen() || !this.accountAuthorized) {
      return { ok: false, message: 'Authenticated DEMO connection is not ready' };
    }

    try {
      const bal = await this.authClient.getBalance();
      this.accountBalance = bal.balance;
      this.accountCurrency = bal.currency;
      this.riskEngine.setAccountBalance(bal.balance, bal.currency);

      const portfolio = await this.authClient.getPortfolio();
      const accuContracts = portfolio.filter((c) => c.contract_type.toUpperCase() === 'ACCU');

      if (accuContracts.length > 0) {
        const c = accuContracts[0];
        this.logger.warn('system', `Reconciled active ACCU contract #${c.contract_id} from Deriv portfolio`);
        const poc = await this.authClient.subscribeOpenContract(c.contract_id);
        this.handleOpenContractUpdate(poc);
      } else if (this.openContract && !this.openContract.isSold) {
        const snap = await this.authClient.getOpenContractSnapshot(this.openContract.contractId);
        this.handleOpenContractUpdate(snap);
      } else {
        this.riskEngine.setOpenContractsCount(0);
      }

      this.riskEngine.clearExecutionUncertainty();
      if (this.executionStatus.stage === 'uncertainty_halt') {
        this.executionStatus = {
          stage: 'idle',
          message: 'Account reconciled cleanly — execution uncertainty cleared',
          proposalId: null,
          growthRate: null,
          stake: null,
          barrierSafetyScore: null,
          contractId: this.openContract?.contractId ?? null,
          updatedAt: Date.now(),
        };
      }
      this.broadcast();
      return {
        ok: true,
        message:
          accuContracts.length > 0
            ? `Reconciled ${accuContracts.length} active ACCU contract(s) and balance ${bal.balance.toFixed(2)} ${bal.currency}`
            : `Reconciled clean portfolio (0 active ACCU contracts) and balance ${bal.balance.toFixed(2)} ${bal.currency}`,
      };
    } catch (err) {
      const msg = `Portfolio reconciliation error: ${(err as Error).message}`;
      this.logger.error('system', msg);
      return { ok: false, message: msg };
    }
  }

  setAutomationEnabled(enabled: boolean): { ok: boolean; message: string } {
    if (!enabled) {
      this.automationEnabled = false;
      this.logger.info('system', 'Automated DEMO trading paused by operator');
      this.broadcast();
      return { ok: true, message: 'Automation paused' };
    }

    const dataQuality = this.marketData.assessQuality(this.currentSymbol);
    const riskSnap = this.riskEngine.getSnapshot(this.minSymbolStake, dataQuality);

    if (riskSnap.emergencyShutdown) {
      return {
        ok: false,
        message: `Cannot enable automation while emergency shutdown is active: ${riskSnap.shutdownReason || 'Operator halt'}`,
      };
    }
    if (riskSnap.executionUncertain) {
      return {
        ok: false,
        message: `Cannot enable automation while execution uncertainty is active. Run reconciliation first.`,
      };
    }
    if (!this.accountAuthorized || this.demoVerificationStatus !== 'verified_demo' || !this.accountIsVirtual) {
      return {
        ok: false,
        message: 'DEMO account verification is required before enabling Auto Trading. Configure DERIV_API_TOKEN (demo account) and click Verify Demo.',
      };
    }
    if (!this.authClient.isOpen()) {
      return {
        ok: false,
        message: 'Authenticated Deriv DEMO WebSocket is disconnected.',
      };
    }
    if (!dataQuality.isHealthy) {
      return {
        ok: false,
        message: `Cannot enable automation while market data is unhealthy: ${dataQuality.reasons.join('; ')}`,
      };
    }

    this.automationEnabled = true;
    this.logger.info('system', `Automated DEMO trading ENABLED for ${this.accountLoginId} on ${this.currentSymbol}`);
    this.broadcast();
    return { ok: true, message: `Auto Trading enabled on verified DEMO account ${this.accountLoginId}` };
  }

  emergencyStop(reason = 'Manual operator emergency stop'): void {
    this.automationEnabled = false;
    this.riskEngine.triggerEmergencyShutdown(reason);
    if (this.openContract && !this.openContract.isSold && this.openContract.isValidToSell && this.authClient.isOpen()) {
      this.attemptConfirmedSell('EMERGENCY_EXIT', [reason]).catch(() => {
        // Logged inside attemptConfirmedSell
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
    this.supportedGrowthRates = [...ALLOWED_GROWTH_RATES];
    if (this.publicClient.isOpen()) {
      await this.publicClient.forgetAllTicks();
      await this.bootstrapSymbolData(symbol);
    }
    this.broadcast();
    return { ok: true, message: `Switched market feed to ${symbol}` };
  }

  async triggerManualSell(): Promise<{ ok: boolean; message: string }> {
    if (!this.openContract || this.openContract.isSold) {
      return { ok: false, message: 'No open contract to sell' };
    }
    if (!this.authClient.isOpen() || !this.accountAuthorized) {
      return { ok: false, message: 'Authenticated DEMO connection is offline — cannot submit sell' };
    }
    if (!this.openContract.isValidToSell) {
      return {
        ok: false,
        message: 'Contract currently reports selling unavailable — emergency monitoring active',
      };
    }
    const ok = await this.attemptConfirmedSell('EMERGENCY_EXIT', ['Manual early sell requested by operator'], true);
    return ok
      ? { ok: true, message: 'Sell confirmed by Deriv API' }
      : { ok: false, message: 'Sell was not confirmed — contract reconciled and remains monitored' };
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
        this.supportedGrowthRates = specs.supportedGrowthRates;
      } else {
        this.minSymbolStake = null;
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
    const isSold =
      Number(poc.is_sold ?? 0) === 1 ||
      poc.status === 'won' ||
      poc.status === 'lost' ||
      poc.status === 'sold';

    const updated: OpenContractState = {
      contractId,
      proposalId: this.openContract?.proposalId ?? '',
      clientOrderId: this.openContract?.clientOrderId ?? '',
      symbol: poc.underlying ?? poc.symbol ?? this.openContract?.symbol ?? this.currentSymbol,
      growthRate: (Number(
        poc.growth_rate ?? this.openContract?.growthRate ?? 0.01
      ) as OpenContractState['growthRate']),
      currency: poc.currency ?? this.openContract?.currency ?? this.accountCurrency,
      buyPrice,
      currentSpot: Number(poc.current_spot ?? this.openContract?.currentSpot ?? 0),
      highBarrier:
        poc.high_barrier !== undefined
          ? Number(poc.high_barrier)
          : (this.openContract?.highBarrier ?? null),
      lowBarrier:
        poc.low_barrier !== undefined
          ? Number(poc.low_barrier)
          : (this.openContract?.lowBarrier ?? null),
      bidPrice: poc.bid_price !== undefined ? Number(poc.bid_price) : null,
      profit,
      profitPct: buyPrice > 0 ? (profit / buyPrice) * 100 : 0,
      tickCount: Number(poc.tick_count ?? this.openContract?.tickCount ?? 0),
      tickPassed: Number(poc.tick_passed ?? this.openContract?.tickPassed ?? 0),
      maximumTicks:
        poc.maximum_ticks !== undefined
          ? Number(poc.maximum_ticks)
          : (this.openContract?.maximumTicks ?? null),
      isValidToSell: Number(poc.is_valid_to_sell ?? 0) === 1,
      isSold,
      status: isSold
        ? poc.status === 'won'
          ? 'won'
          : poc.status === 'lost'
            ? 'lost'
            : 'sold'
        : 'open',
      entryTime: this.openContract?.entryTime ?? (poc.date_start ? poc.date_start * 1000 : now),
      lastUpdateTime: now,
      sellUnavailableSince:
        !isSold && Number(poc.is_valid_to_sell ?? 0) !== 1
          ? (this.openContract?.sellUnavailableSince ?? now)
          : null,
      sellAttemptCount: this.openContract?.sellAttemptCount ?? 0,
      lastSellError: this.openContract?.lastSellError ?? null,
      emergencyMonitoring: !isSold && Number(poc.is_valid_to_sell ?? 0) !== 1,
      entryEnsembleScore: this.openContract?.entryEnsembleScore ?? 0,
      entryRegime: this.openContract?.entryRegime ?? 'unknown',
      entryVolatility: this.openContract?.entryVolatility ?? null,
    };

    this.openContract = updated;

    if (isSold) {
      // Exactly-once PnL accounting guard against duplicate sell + stream events
      if (this.store.markContractClosed(contractId)) {
        this.logger.info(
          'trade',
          `Contract #${contractId} closed (${updated.status}) PnL=${profit.toFixed(2)} ${updated.currency}`
        );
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
      }
      this.store.setOpenContract(null);
      this.riskEngine.setOpenContractsCount(0);
      this.openContract = null;
      this.lastEarlySale = null;
      this.executionStatus = {
        stage: 'idle',
        message: `Contract #${contractId} closed (${updated.status}) — PnL ${profit.toFixed(2)} ${updated.currency}`,
        proposalId: null,
        growthRate: null,
        stake: null,
        barrierSafetyScore: null,
        contractId,
        updatedAt: now,
      };
      // Refresh authoritative balance after close
      if (this.authClient.isOpen() && this.accountAuthorized) {
        this.authClient.getBalance()
          .then((b) => {
            this.accountBalance = b.balance;
            this.accountCurrency = b.currency;
            this.riskEngine.setAccountBalance(b.balance, b.currency);
            this.broadcast();
          })
          .catch(() => {});
      }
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

    // 1. Monitor open contract continuously for adaptive early exit
    if (this.openContract && !this.openContract.isSold) {
      const recentTicks = this.marketData.getTicks(this.currentSymbol, 24);
      const speedTail = recentTicks.slice(-8);
      let approachSpeed = 0;
      if (speedTail.length >= 2) {
        const dt = Math.max(1, speedTail[speedTail.length - 1].epoch - speedTail[0].epoch);
        let sumAbs = 0;
        for (let i = 1; i < speedTail.length; i++) {
          sumAbs += Math.abs(speedTail[i].quote - speedTail[i - 1].quote);
        }
        approachSpeed = sumAbs / dt;
      }

      const sale = evaluateEarlySale({
        contract: this.openContract,
        ensemble: this.lastEnsemble,
        dataQuality,
        barrierApproachSpeed: approachSpeed,
        riskConfig: this.config.risk,
        recentTicks,
      });
      this.lastEarlySale = sale;

      if (sale.shouldSell) {
        if (sale.canSellNow && this.authClient.isOpen() && this.accountAuthorized) {
          await this.attemptConfirmedSell(sale.action, sale.reasons);
        } else {
          this.openContract.emergencyMonitoring = true;
          this.logger.warn(
            'risk',
            `Emergency monitoring: ${sale.action} requested for #${this.openContract.contractId} (sellable=${sale.canSellNow}, authOpen=${this.authClient.isOpen()})`
          );
        }
      }
      this.broadcast();
      return;
    }

    // 2. Automated DEMO entry only when enabled, verified demo, auth open, and healthy feed
    if (
      this.automationEnabled &&
      this.accountAuthorized &&
      this.accountIsVirtual &&
      this.demoVerificationStatus === 'verified_demo' &&
      this.authClient.isOpen() &&
      dataQuality.isHealthy
    ) {
      const res = await this.entryEngine.attemptEntry({
        client: this.authClient,
        symbol: this.currentSymbol,
        accountAuthorized: this.accountAuthorized,
        accountIsVirtual: this.accountIsVirtual,
        demoVerified: this.demoVerificationStatus === 'verified_demo',
        currency: this.accountCurrency,
        minSymbolStake: this.minSymbolStake,
        growthRatesToEvaluate: this.supportedGrowthRates,
      });
      if (res.ensemble) this.lastEnsemble = res.ensemble;
      if (res.accumulator) this.lastAccumulator = res.accumulator;
      if (res.entered && res.openContract) {
        this.openContract = res.openContract;
        try {
          await this.authClient.subscribeOpenContract(res.openContract.contractId);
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
    reasons: string[],
    bypassCooldown = false
  ): Promise<boolean> {
    if (!this.openContract || this.openContract.isSold || this.sellInFlight) return false;
    const nowMs = Date.now();
    // Prevent duplicate rapid sell requests (3-second cooldown unless manual operator request)
    if (!bypassCooldown && nowMs - this.lastSellAttemptAt < 3000) return false;

    this.sellInFlight = true;
    this.lastSellAttemptAt = nowMs;
    const contractId = this.openContract.contractId;
    this.openContract.sellAttemptCount += 1;

    this.executionStatus = {
      stage: 'selling',
      message: `Submitting confirmed early sell (${action}) for #${contractId}`,
      proposalId: this.openContract.proposalId,
      growthRate: this.openContract.growthRate,
      stake: this.openContract.buyPrice,
      barrierSafetyScore: null,
      contractId,
      updatedAt: nowMs,
    };

    try {
      this.logger.info('trade', `Requesting confirmed sell (${action}) for #${contractId}`, { reasons });
      const sellRes = await this.authClient.sellContract(contractId, 0);
      const profit = Math.round((sellRes.sold_for - this.openContract.buyPrice) * 100) / 100;
      const closeTime = Date.now();

      if (this.store.markContractClosed(contractId)) {
        const existing = this.store.getState().trades.find((t) => t.contractId === contractId);
        if (existing) {
          this.store.upsertTrade({
            ...existing,
            exitTime: closeTime,
            exitSpot: this.openContract.currentSpot,
            profit,
            profitPct: this.openContract.buyPrice > 0 ? (profit / this.openContract.buyPrice) * 100 : 0,
            outcome: profit > 0 ? 'win' : profit < 0 ? 'loss' : 'breakeven',
            exitAction: action,
            exitReasons: reasons,
            ticksPassed: this.openContract.tickPassed,
          });
        }
        this.riskEngine.recordTradeOutcome(profit);
      }

      this.openContract = null;
      this.lastEarlySale = null;
      this.store.setOpenContract(null);
      this.riskEngine.setOpenContractsCount(0);
      this.accountBalance = sellRes.balance_after;
      this.riskEngine.setAccountBalance(sellRes.balance_after, this.accountCurrency);
      this.executionStatus = {
        stage: 'idle',
        message: `Confirmed early sell #${contractId} for ${sellRes.sold_for.toFixed(2)} ${this.accountCurrency} (PnL ${profit.toFixed(2)})`,
        proposalId: null,
        growthRate: null,
        stake: null,
        barrierSafetyScore: null,
        contractId,
        updatedAt: closeTime,
      };
      this.logger.info('trade', `Confirmed sell for #${contractId} soldFor=${sellRes.sold_for} pnl=${profit}`);
      return true;
    } catch (err) {
      const errMsg = (err as Error).message;
      // NEVER assume the contract closed — reconcile immediately and continue monitoring safely
      if (this.openContract) {
        this.openContract.emergencyMonitoring = true;
        this.openContract.lastSellError = errMsg;
        this.store.setOpenContract(this.openContract);
      }
      this.executionStatus = {
        stage: 'monitoring',
        message: `Early sell rejected for #${contractId}: ${errMsg} — reconciling`,
        proposalId: this.openContract?.proposalId ?? null,
        growthRate: this.openContract?.growthRate ?? null,
        stake: this.openContract?.buyPrice ?? null,
        barrierSafetyScore: null,
        contractId,
        updatedAt: Date.now(),
      };
      this.logger.error('api', `Sell FAILED for #${contractId}: ${errMsg} — reconciling snapshot`);
      // Safe snapshot reconciliation after sell error
      if (this.authClient.isOpen()) {
        this.authClient
          .getOpenContractSnapshot(contractId)
          .then((poc) => this.handleOpenContractUpdate(poc))
          .catch(() => {});
      }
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
      version: '1.1.0-demo-hardened',
      running: this.running,
      automationEnabled: this.automationEnabled,
      tradingMode: 'demo',
      liveAuthorized: false,
      symbol: this.currentSymbol,
      enabledSymbols: this.config.enabledSymbols,
      supportedGrowthRates: this.supportedGrowthRates,
      account: {
        connected: this.authClient.isOpen(),
        authorized: this.accountAuthorized,
        isVirtual: this.accountIsVirtual,
        loginId: this.accountLoginId,
        balance: this.accountBalance,
        currency: this.accountCurrency,
        hasToken: this.config.derivApiToken.length > 0,
        demoVerificationStatus: this.demoVerificationStatus,
        demoVerifiedAt: this.demoVerifiedAt,
        demoVerificationNote: this.demoVerificationNote,
        authConnectionStatus: this.authStatus,
        authLastError: this.authLastError,
        authLastHeartbeatAt: this.authLastHeartbeatAt,
      },
      connection: {
        wsUrl: this.config.derivWsUrl,
        appId: this.config.derivAppId,
        status: this.publicStatus,
        reconnectAttempts: this.publicReconnectAttempts,
        lastError: this.publicLastError,
        lastHeartbeatAt: this.publicLastHeartbeatAt,
      },
      execution: this.executionStatus,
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
