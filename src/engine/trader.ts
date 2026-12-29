import type {
  AccountModeSnapshot,
  AccountStats,
  AccountVerificationStatus,
  AccumulatorEvaluation,
  EarlySaleDecision,
  EngineSnapshot,
  EnsembleDecision,
  ExecutionStatusSnapshot,
  GrowthRate,
  OpenContractState,
  ProposalPreviewResult,
  Tick,
  TradingMode,
} from '../shared/types';
import { ALLOWED_GROWTH_RATES, loadEngineConfig, type EngineEnvConfig } from './config';
import { createDerivOtpSession } from './derivAuth';
import { DerivWsClient, type DerivOpenContractData } from './derivClient';
import { evaluateEarlySale } from './earlySale';
import { EnsembleEngine } from './ensemble';
import { EntryEngine } from './entryEngine';
import { EngineLogger } from './logger';
import { MarketDataEngine } from './marketData';
import { RiskEngine } from './riskEngine';
import { EngineStore } from './store';
import { classifyMarketRegime, runAllStrategies } from './strategies';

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
  sellInFlight: boolean;
  lastSellAttemptAt: number;
}

export class ApexTradingOrchestrator {
  readonly config: EngineEnvConfig;
  readonly logger: EngineLogger;
  readonly marketData: MarketDataEngine;
  readonly ensembleEngine: EnsembleEngine;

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
  private supportedGrowthRates: GrowthRate[] = [...ALLOWED_GROWTH_RATES];

  private publicStatus: EngineSnapshot['connection']['status'] = 'disconnected';
  private publicReconnectAttempts = 0;
  private publicLastError: string | null = null;
  private publicLastHeartbeatAt: number | null = null;

  private lastEnsemble: EnsembleDecision | null = null;
  private lastAccumulator: AccumulatorEvaluation | null = null;
  private evalTimer: NodeJS.Timeout | null = null;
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
    this.ensembleEngine = new EnsembleEngine(
      this.config.weights,
      this.config.risk.minEnsembleScore
    );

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
      sellInFlight: false,
      lastSellAttemptAt: 0,
    };

    slot.entryEngine = new EntryEngine({
      marketData: this.marketData,
      ensembleEngine: this.ensembleEngine,
      riskEngine,
      store,
      logger: this.logger,
      onStatus: (status) => {
        slot.executionStatus = status;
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
    const res = live.riskEngine.authorizeLiveTrading(true, params.confirmationText);
    if (res.ok) {
      live.liveConfirmedAt = Date.now();
      this.logger.warn('risk', `LIVE trading authorized for real account ${live.accountLoginId}`);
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

  async reconcileOpenContracts(mode: TradingMode = this.activeMode): Promise<{ ok: boolean; message: string }> {
    const slot = this.slots[mode === 'live' ? 'live' : 'demo'];
    if (!slot.authClient.isOpen() || !slot.accountAuthorized) {
      return { ok: false, message: `${mode.toUpperCase()} authenticated connection is not ready` };
    }

    try {
      const bal = await slot.authClient.getBalance();
      slot.accountBalance = bal.balance;
      slot.accountCurrency = bal.currency;
      slot.riskEngine.setAccountBalance(bal.balance, bal.currency);

      const portfolio = await slot.authClient.getPortfolio();
      const accuContracts = portfolio.filter((c) => c.contract_type.toUpperCase() === 'ACCU');

      if (accuContracts.length > 0) {
        const c = accuContracts[0];
        this.logger.warn('system', `[${mode.toUpperCase()}] Reconciled active ACCU contract #${c.contract_id}`);
        const poc = await slot.authClient.subscribeOpenContract(c.contract_id);
        this.handleOpenContractUpdate(slot, poc);
      } else if (slot.openContract && !slot.openContract.isSold) {
        const snap = await slot.authClient.getOpenContractSnapshot(slot.openContract.contractId);
        this.handleOpenContractUpdate(slot, snap);
      } else {
        slot.riskEngine.setOpenContractsCount(0);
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
    const plannedStake = Math.max(
      this.minSymbolStake ?? 0,
      slot.riskEngine.getSnapshot(this.minSymbolStake).plannedStake
    );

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
    const riskSnap = slot.riskEngine.getSnapshot(this.minSymbolStake, dataQuality);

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
    this.minSymbolStake = null;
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
    if (!slot.authClient.isOpen() || !slot.accountAuthorized) {
      return { ok: false, message: `${mode.toUpperCase()} authenticated connection is offline — cannot submit sell` };
    }
    if (!slot.openContract.isValidToSell) {
      return {
        ok: false,
        message: 'Contract currently reports selling unavailable — emergency monitoring active',
      };
    }
    const ok = await this.attemptConfirmedSell(slot, 'EMERGENCY_EXIT', ['Manual early sell requested by operator'], true);
    return ok
      ? { ok: true, message: `[${mode.toUpperCase()}] Sell confirmed by Deriv API` }
      : { ok: false, message: `[${mode.toUpperCase()}] Sell was not confirmed — contract reconciled and remains monitored` };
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

  private handleOpenContractUpdate(slot: AccountSlotRuntime, poc: DerivOpenContractData): void {
    const contractId = String(poc.contract_id);
    const now = Date.now();
    const buyPrice = Number(poc.buy_price ?? slot.openContract?.buyPrice ?? 0);
    const profit = Number(poc.profit ?? 0);
    const isSold =
      Number(poc.is_sold ?? 0) === 1 ||
      poc.status === 'won' ||
      poc.status === 'lost' ||
      poc.status === 'sold';

    const updated: OpenContractState = {
      contractId,
      proposalId: slot.openContract?.proposalId ?? '',
      clientOrderId: slot.openContract?.clientOrderId ?? '',
      symbol: poc.underlying ?? poc.symbol ?? slot.openContract?.symbol ?? this.currentSymbol,
      growthRate: Number(poc.growth_rate ?? slot.openContract?.growthRate ?? 0.01) as OpenContractState['growthRate'],
      currency: poc.currency ?? slot.openContract?.currency ?? slot.accountCurrency,
      buyPrice,
      currentSpot: Number(poc.current_spot ?? slot.openContract?.currentSpot ?? 0),
      highBarrier: poc.high_barrier !== undefined ? Number(poc.high_barrier) : (slot.openContract?.highBarrier ?? null),
      lowBarrier: poc.low_barrier !== undefined ? Number(poc.low_barrier) : (slot.openContract?.lowBarrier ?? null),
      bidPrice: poc.bid_price !== undefined ? Number(poc.bid_price) : null,
      profit,
      profitPct: buyPrice > 0 ? (profit / buyPrice) * 100 : 0,
      tickCount: Number(poc.tick_count ?? slot.openContract?.tickCount ?? 0),
      tickPassed: Number(poc.tick_passed ?? slot.openContract?.tickPassed ?? 0),
      maximumTicks: poc.maximum_ticks !== undefined ? Number(poc.maximum_ticks) : (slot.openContract?.maximumTicks ?? null),
      isValidToSell: Number(poc.is_valid_to_sell ?? 0) === 1,
      isSold,
      status: isSold ? (poc.status === 'won' ? 'won' : poc.status === 'lost' ? 'lost' : 'sold') : 'open',
      entryTime: slot.openContract?.entryTime ?? (poc.date_start ? poc.date_start * 1000 : now),
      lastUpdateTime: now,
      sellUnavailableSince:
        !isSold && Number(poc.is_valid_to_sell ?? 0) !== 1 ? (slot.openContract?.sellUnavailableSince ?? now) : null,
      sellAttemptCount: slot.openContract?.sellAttemptCount ?? 0,
      lastSellError: slot.openContract?.lastSellError ?? null,
      emergencyMonitoring: !isSold && Number(poc.is_valid_to_sell ?? 0) !== 1,
      entryEnsembleScore: slot.openContract?.entryEnsembleScore ?? 0,
      entryRegime: slot.openContract?.entryRegime ?? 'unknown',
      entryVolatility: slot.openContract?.entryVolatility ?? null,
    };

    slot.openContract = updated;

    if (isSold) {
      if (slot.store.markContractClosed(contractId)) {
        this.logger.info(
          'trade',
          `[${slot.mode.toUpperCase()}] Contract #${contractId} closed (${updated.status}) PnL=${profit.toFixed(2)} ${updated.currency}`
        );
        slot.riskEngine.recordTradeOutcome(profit);
        const existing = slot.store.getState().trades.find((t) => t.contractId === contractId);
        if (existing) {
          slot.store.upsertTrade({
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
      slot.store.setOpenContract(null);
      slot.riskEngine.setOpenContractsCount(0);
      slot.openContract = null;
      slot.lastEarlySale = null;
      slot.executionStatus = {
        stage: 'idle',
        message: `[${slot.mode.toUpperCase()}] Contract #${contractId} closed (${updated.status}) — PnL ${profit.toFixed(2)} ${updated.currency}`,
        proposalId: null,
        growthRate: null,
        stake: null,
        barrierSafetyScore: null,
        contractId,
        updatedAt: now,
      };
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

    for (const slot of [this.slots.demo, this.slots.live]) {
      await this.evaluateSlot(slot, dataQuality);
    }
  }

  private async evaluateSlot(
    slot: AccountSlotRuntime,
    dataQuality: ReturnType<MarketDataEngine['assessQuality']>
  ): Promise<void> {
    if (slot.openContract && !slot.openContract.isSold) {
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
        contract: slot.openContract,
        ensemble: this.lastEnsemble,
        dataQuality,
        barrierApproachSpeed: approachSpeed,
        riskConfig: this.config.risk,
        recentTicks,
      });
      slot.lastEarlySale = sale;

      if (sale.shouldSell) {
        if (sale.canSellNow && slot.authClient.isOpen() && slot.accountAuthorized) {
          await this.attemptConfirmedSell(slot, sale.action, sale.reasons);
        } else {
          slot.openContract.emergencyMonitoring = true;
          this.logger.warn(
            'risk',
            `[${slot.mode.toUpperCase()}] Emergency monitoring: ${sale.action} requested for #${slot.openContract.contractId}`
          );
        }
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
      const res = await slot.entryEngine.attemptEntry({
        client: slot.authClient,
        symbol: this.currentSymbol,
        accountAuthorized: slot.accountAuthorized,
        accountIsVirtual: slot.accountIsVirtual,
        demoVerified: true,
        currency: slot.accountCurrency,
        minSymbolStake: this.minSymbolStake,
        growthRatesToEvaluate: this.supportedGrowthRates,
      });
      if (res.ensemble) this.lastEnsemble = res.ensemble;
      if (res.accumulator) this.lastAccumulator = res.accumulator;
      if (res.entered && res.openContract) {
        slot.openContract = res.openContract;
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
  }

  private async attemptConfirmedSell(
    slot: AccountSlotRuntime,
    action: NonNullable<EarlySaleDecision['action']>,
    reasons: string[],
    bypassCooldown = false
  ): Promise<boolean> {
    if (!slot.openContract || slot.openContract.isSold || slot.sellInFlight) return false;
    const nowMs = Date.now();
    if (!bypassCooldown && nowMs - slot.lastSellAttemptAt < 3000) return false;

    slot.sellInFlight = true;
    slot.lastSellAttemptAt = nowMs;
    const contractId = slot.openContract.contractId;
    slot.openContract.sellAttemptCount += 1;

    slot.executionStatus = {
      stage: 'selling',
      message: `[${slot.mode.toUpperCase()}] Submitting confirmed early sell (${action}) for #${contractId}`,
      proposalId: slot.openContract.proposalId,
      growthRate: slot.openContract.growthRate,
      stake: slot.openContract.buyPrice,
      barrierSafetyScore: null,
      contractId,
      updatedAt: nowMs,
    };

    try {
      this.logger.info('trade', `[${slot.mode.toUpperCase()}] Requesting confirmed sell (${action}) for #${contractId}`, { reasons });
      const sellRes = await slot.authClient.sellContract(contractId, 0);
      const profit = Math.round((sellRes.sold_for - slot.openContract.buyPrice) * 100) / 100;
      const closeTime = Date.now();

      if (slot.store.markContractClosed(contractId)) {
        const existing = slot.store.getState().trades.find((t) => t.contractId === contractId);
        if (existing) {
          slot.store.upsertTrade({
            ...existing,
            exitTime: closeTime,
            exitSpot: slot.openContract.currentSpot,
            profit,
            profitPct: slot.openContract.buyPrice > 0 ? (profit / slot.openContract.buyPrice) * 100 : 0,
            outcome: profit > 0 ? 'win' : profit < 0 ? 'loss' : 'breakeven',
            exitAction: action,
            exitReasons: reasons,
            ticksPassed: slot.openContract.tickPassed,
          });
        }
        slot.riskEngine.recordTradeOutcome(profit);
      }

      slot.openContract = null;
      slot.lastEarlySale = null;
      slot.store.setOpenContract(null);
      slot.riskEngine.setOpenContractsCount(0);
      slot.accountBalance = sellRes.balance_after;
      slot.riskEngine.setAccountBalance(sellRes.balance_after, slot.accountCurrency);
      slot.executionStatus = {
        stage: 'idle',
        message: `[${slot.mode.toUpperCase()}] Confirmed early sell #${contractId} for ${sellRes.sold_for.toFixed(2)} ${slot.accountCurrency} (PnL ${profit.toFixed(2)})`,
        proposalId: null,
        growthRate: null,
        stake: null,
        barrierSafetyScore: null,
        contractId,
        updatedAt: closeTime,
      };
      this.logger.info('trade', `[${slot.mode.toUpperCase()}] Confirmed sell for #${contractId} soldFor=${sellRes.sold_for} pnl=${profit}`);
      return true;
    } catch (err) {
      const errMsg = (err as Error).message;
      if (slot.openContract) {
        slot.openContract.emergencyMonitoring = true;
        slot.openContract.lastSellError = errMsg;
        slot.store.setOpenContract(slot.openContract);
      }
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
      this.logger.error('api', `[${slot.mode.toUpperCase()}] Sell FAILED for #${contractId}: ${errMsg} — reconciling`);
      if (slot.authClient.isOpen()) {
        slot.authClient
          .getOpenContractSnapshot(contractId)
          .then((poc) => this.handleOpenContractUpdate(slot, poc))
          .catch(() => {});
      }
      return false;
    } finally {
      slot.sellInFlight = false;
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
      risk: slot.riskEngine.getSnapshot(this.minSymbolStake, dataQuality),
      recentTrades: trades.slice(0, 30),
      stats,
    };
  }

  getSnapshot(): EngineSnapshot {
    const dataQuality = this.marketData.assessQuality(this.currentSymbol);
    const demoSnap = this.buildSlotSnapshot(this.slots.demo, dataQuality);
    const liveSnap = this.buildSlotSnapshot(this.slots.live, dataQuality);
    const active = this.activeMode === 'live' ? liveSnap : demoSnap;

    return {
      timestamp: Date.now(),
      phase: 1,
      version: '2.0.0-dual-demo-live',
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
