import WebSocket from 'ws';
import type { GrowthRate } from '../shared/types';
import { ALLOWED_GROWTH_RATES, isValidDerivAppId } from './config';
import type { EngineLogger } from './logger';

export interface DerivResponse {
  msg_type?: string;
  req_id?: number;
  error?: { code: string; message: string };
  [key: string]: unknown;
}

export interface DerivTickMessage {
  symbol: string;
  epoch: number;
  quote: number;
  pip_size?: number;
}

export interface DerivAuthorizeData {
  account_list?: Array<{
    loginid: string;
    is_virtual: number;
    currency: string;
  }>;
  balance: number;
  currency: string;
  email?: string;
  is_virtual: number;
  loginid: string;
}

export interface DerivProposalData {
  id: string;
  ask_price: number;
  spot: number;
  payout?: number;
  contract_details?: {
    high_barrier?: string | number;
    low_barrier?: string | number;
    last_tick_epoch?: number;
    maximum_stake?: number;
    maximum_ticks?: number;
    tick_size_barrier_percentage?: string | number;
    ticks_stayed_in?: number[];
  };
  high_barrier?: string | number;
  low_barrier?: string | number;
}

export interface DerivBuyData {
  contract_id: number | string;
  buy_price: number;
  balance_after: number;
  payout?: number;
  longcode?: string;
  purchase_time: number;
  start_time?: number;
  transaction_id: number | string;
}

export interface DerivOpenContractData {
  contract_id: number | string;
  underlying?: string;
  symbol?: string;
  growth_rate?: number;
  currency?: string;
  buy_price?: number;
  current_spot?: number | string;
  high_barrier?: number | string;
  low_barrier?: number | string;
  bid_price?: number;
  profit?: number;
  profit_percentage?: number;
  tick_count?: number;
  tick_passed?: number;
  maximum_ticks?: number;
  is_valid_to_sell?: number;
  is_sold?: number;
  status?: 'open' | 'won' | 'lost' | 'sold';
  date_start?: number;
  entry_tick_time?: number;
}

export interface DerivSellData {
  contract_id: number | string;
  sold_for: number;
  transaction_id: number | string;
  balance_after: number;
}

export interface DerivClientEvents {
  onStatus?: (
    status: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error',
    error: string | null,
    attempts: number
  ) => void;
  onTick?: (tick: DerivTickMessage) => void;
  onOpenContract?: (contract: DerivOpenContractData) => void;
  onBalance?: (balance: number, currency: string) => void;
  onHeartbeat?: (timestamp: number) => void;
  onReconnected?: () => void;
}

interface PendingRequest {
  resolve: (value: DerivResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  msgType: string;
}

function redactUrlForLog(url: string): string {
  return url.replace(/([?&]otp=)[^&]+/gi, '$1[REDACTED]');
}

/**
 * Hardened official Deriv WebSocket client supporting:
 * - Current Options API public endpoint (wss://api.derivws.com/trading/v1/options/ws/public)
 * - Current Options API OTP demo endpoint (wss://api.derivws.com/trading/v1/options/ws/demo?otp=...)
 * - Legacy WebSocket v3 endpoints (?app_id=...)
 * - Alphanumeric & numeric Deriv app IDs
 * - Heartbeat watchdog & automatic backoff reconnection
 */
export class DerivWsClient {
  private ws: WebSocket | null = null;
  private readonly label: string;
  private wsUrl: string;
  private readonly appId: string;
  private readonly logger: EngineLogger;
  private readonly events: DerivClientEvents;
  private reqSeq = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private shouldReconnect = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private readonly requestTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly activeSubscriptions = new Map<string, string>();
  private hasConnectedOnce = false;
  private lastMessageAt: number | null = null;
  private skipAutoReconnect = false;

  constructor(options: {
    label?: string;
    wsUrl: string;
    appId: string;
    logger: EngineLogger;
    events?: DerivClientEvents;
    requestTimeoutMs?: number;
    pingIntervalMs?: number;
    heartbeatTimeoutMs?: number;
    skipAutoReconnect?: boolean;
  }) {
    if (!isValidDerivAppId(options.appId)) {
      throw new Error(`Invalid Deriv app_id format: ${options.appId}`);
    }
    this.label = options.label ?? 'deriv';
    this.wsUrl = options.wsUrl;
    this.appId = options.appId.trim();
    this.logger = options.logger;
    this.events = options.events ?? {};
    this.requestTimeoutMs = options.requestTimeoutMs ?? 12000;
    this.pingIntervalMs = options.pingIntervalMs ?? 20000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 55000;
    this.skipAutoReconnect = Boolean(options.skipAutoReconnect);
  }

  getAppId(): string {
    return this.appId;
  }

  getLastHeartbeatAt(): number | null {
    return this.lastMessageAt;
  }

  setWsUrl(nextUrl: string): void {
    this.wsUrl = nextUrl;
  }

  getFullUrl(): string {
    // Do NOT append app_id to OTP URLs or the Options API public WS URL
    if (
      /[?&]otp=/i.test(this.wsUrl) ||
      /\/trading\/v1\/options\/ws\/(public|demo|real)/i.test(this.wsUrl) ||
      /[?&]app_id=/i.test(this.wsUrl)
    ) {
      return this.wsUrl;
    }
    const sep = this.wsUrl.includes('?') ? '&' : '?';
    return `${this.wsUrl}${sep}app_id=${encodeURIComponent(this.appId)}`;
  }

  isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(overrideUrl?: string): Promise<void> {
    if (overrideUrl) {
      this.wsUrl = overrideUrl;
    }
    this.shouldReconnect = !this.skipAutoReconnect;
    this.clearReconnectTimer();

    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.events.onStatus?.(
      this.hasConnectedOnce ? 'reconnecting' : 'connecting',
      null,
      this.reconnectAttempts
    );

    await new Promise<void>((resolve, reject) => {
      const url = this.getFullUrl();
      let settled = false;

      const ws = new WebSocket(url);
      this.ws = ws;

      const connectTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.terminate();
          const err = new Error(`[${this.label}] Deriv WebSocket connection timeout`);
          this.events.onStatus?.('error', err.message, this.reconnectAttempts);
          reject(err);
        }
      }, 15000);

      ws.on('open', () => {
        if (this.ws !== ws) return;
        clearTimeout(connectTimeout);
        const wasReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.reconnectAttempts = 0;
        this.lastMessageAt = Date.now();
        this.events.onHeartbeat?.(this.lastMessageAt);
        this.startPing();
        this.events.onStatus?.('connected', null, 0);
        this.logger.info('api', `[${this.label}] Connected to Deriv WebSocket (${redactUrlForLog(url)})`);
        if (!settled) {
          settled = true;
          resolve();
        }
        if (wasReconnect) {
          this.events.onReconnected?.();
        }
      });

      ws.on('message', (raw: WebSocket.RawData) => {
        if (this.ws !== ws) return;
        this.lastMessageAt = Date.now();
        this.events.onHeartbeat?.(this.lastMessageAt);
        this.handleMessage(raw.toString('utf8'));
      });

      ws.on('error', (err: Error) => {
        if (this.ws !== ws) return;
        clearTimeout(connectTimeout);
        this.logger.error('api', `[${this.label}] Deriv WebSocket error: ${err.message}`);
        this.events.onStatus?.('error', err.message, this.reconnectAttempts);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.on('close', (code: number) => {
        clearTimeout(connectTimeout);
        if (this.ws !== ws) {
          if (!settled) {
            settled = true;
            reject(new Error(`[${this.label}] Deriv WebSocket closed before open (code ${code})`));
          }
          return;
        }
        this.stopPing();
        this.activeSubscriptions.clear();
        this.rejectAllPending(new Error(`[${this.label}] Deriv WebSocket closed (code ${code})`));
        if (!settled) {
          settled = true;
          reject(new Error(`[${this.label}] Deriv WebSocket closed before open (code ${code})`));
        }
        if (this.shouldReconnect) {
          this.scheduleReconnect();
        } else {
          this.events.onStatus?.('disconnected', null, 0);
        }
      });
    });
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.clearReconnectTimer();
    this.stopPing();
    this.activeSubscriptions.clear();
    const oldWs = this.ws;
    this.ws = null;
    if (oldWs) {
      try {
        oldWs.close(1000, 'Client disconnect');
      } catch {
        oldWs.terminate();
      }
    }
    this.rejectAllPending(new Error(`[${this.label}] Client disconnected`));
    this.events.onStatus?.('disconnected', null, 0);
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectAttempts += 1;
    const delayMs = Math.min(30000, 1000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 5)));
    this.events.onStatus?.(
      'reconnecting',
      `Reconnecting in ${Math.round(delayMs / 1000)}s`,
      this.reconnectAttempts
    );
    this.logger.warn(
      'api',
      `[${this.label}] Scheduling Deriv WS reconnect attempt #${this.reconnectAttempts} in ${delayMs}ms`
    );
    this.reconnectTimer = setTimeout(() => {
      this.connect().catch(() => {
        // Error/close handlers schedule next attempt
      });
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.isOpen()) return;
      if (this.lastMessageAt && Date.now() - this.lastMessageAt > this.heartbeatTimeoutMs) {
        this.logger.warn(
          'api',
          `[${this.label}] Heartbeat timeout (${Date.now() - this.lastMessageAt}ms silence) — recycling socket`
        );
        try {
          this.ws?.terminate();
        } catch {
          // Close handler triggers reconnect
        }
        return;
      }
      this.send({ ping: 1 }).catch(() => {
        // Handled by timeout/close handlers
      });
    }, this.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  private handleMessage(raw: string): void {
    let msg: DerivResponse;
    try {
      msg = JSON.parse(raw) as DerivResponse;
    } catch {
      this.logger.error('api', `[${this.label}] Received malformed JSON from Deriv WebSocket`);
      return;
    }

    const reqId = typeof msg.req_id === 'number' ? msg.req_id : undefined;

    const sub = msg.subscription as { id?: string } | undefined;
    if (sub?.id && msg.msg_type === 'tick' && msg.tick && typeof msg.tick === 'object') {
      const symbol = String((msg.tick as { symbol?: string }).symbol ?? '');
      if (symbol) this.activeSubscriptions.set(`tick:${symbol}`, sub.id);
    }
    if (
      sub?.id &&
      msg.msg_type === 'proposal_open_contract' &&
      msg.proposal_open_contract &&
      typeof msg.proposal_open_contract === 'object'
    ) {
      const cid = String(
        (msg.proposal_open_contract as { contract_id?: string | number }).contract_id ?? ''
      );
      if (cid) this.activeSubscriptions.set(`poc:${cid}`, sub.id);
    }

    if (msg.msg_type === 'tick' && msg.tick && typeof msg.tick === 'object') {
      const t = msg.tick as Partial<DerivTickMessage>;
      if (t.symbol && Number.isFinite(Number(t.epoch)) && Number.isFinite(Number(t.quote))) {
        this.events.onTick?.({
          symbol: t.symbol,
          epoch: Number(t.epoch),
          quote: Number(t.quote),
          pip_size: t.pip_size !== undefined ? Number(t.pip_size) : undefined,
        });
      }
    } else if (
      msg.msg_type === 'proposal_open_contract' &&
      msg.proposal_open_contract &&
      typeof msg.proposal_open_contract === 'object'
    ) {
      this.events.onOpenContract?.(msg.proposal_open_contract as DerivOpenContractData);
    } else if (msg.msg_type === 'balance' && msg.balance && typeof msg.balance === 'object') {
      const b = msg.balance as { balance?: number; currency?: string };
      if (Number.isFinite(Number(b.balance)) && typeof b.currency === 'string') {
        this.events.onBalance?.(Number(b.balance), b.currency);
      }
    }

    if (reqId !== undefined && this.pending.has(reqId)) {
      const pending = this.pending.get(reqId)!;
      clearTimeout(pending.timer);
      this.pending.delete(reqId);
      if (msg.error) {
        const apiErr = new Error(
          `Deriv API error [${msg.error.code}]: ${msg.error.message}`
        ) as Error & { derivCode?: string };
        apiErr.derivCode = msg.error.code;
        pending.reject(apiErr);
      } else {
        pending.resolve(msg);
      }
    }
  }

  async send(payload: Record<string, unknown>): Promise<DerivResponse> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`[${this.label}] Deriv WebSocket is not connected`);
    }
    const reqId = this.reqSeq++;
    const fullPayload = { ...payload, req_id: reqId };

    return new Promise<DerivResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`[${this.label}] Deriv API request timeout (req_id=${reqId})`));
      }, this.requestTimeoutMs);

      this.pending.set(reqId, {
        resolve,
        reject,
        timer,
        msgType: Object.keys(payload)[0] || 'unknown',
      });

      this.ws!.send(JSON.stringify(fullPayload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(reqId);
          reject(err);
        }
      });
    });
  }

  async authorize(token: string): Promise<DerivAuthorizeData> {
    this.logger.registerSecret(token);
    const res = await this.send({ authorize: token });
    const data = res.authorize as DerivAuthorizeData | undefined;
    if (!data || typeof data.loginid !== 'string' || !Number.isFinite(Number(data.balance))) {
      throw new Error('Invalid authorize response from Deriv API');
    }
    return {
      ...data,
      balance: Number(data.balance),
      is_virtual: Number(data.is_virtual),
    };
  }

  async getBalance(): Promise<{ balance: number; currency: string }> {
    const res = await this.send({ balance: 1 });
    const b = res.balance as { balance?: number; currency?: string } | undefined;
    if (!b || !Number.isFinite(Number(b.balance)) || typeof b.currency !== 'string') {
      throw new Error('Invalid balance response from Deriv API');
    }
    return { balance: Number(b.balance), currency: b.currency };
  }

  async subscribeBalance(): Promise<void> {
    await this.send({ balance: 1, subscribe: 1 });
  }

  async getTicksHistory(symbol: string, count = 200): Promise<{ times: number[]; prices: number[] }> {
    const res = await this.send({
      ticks_history: symbol,
      end: 'latest',
      count,
      style: 'ticks',
    });
    const history = res.history as { times?: number[]; prices?: number[] } | undefined;
    if (!history || !Array.isArray(history.times) || !Array.isArray(history.prices)) {
      throw new Error(`Invalid ticks_history response for ${symbol}`);
    }
    return {
      times: history.times.map(Number),
      prices: history.prices.map(Number),
    };
  }

  async subscribeTicks(symbol: string): Promise<void> {
    await this.send({ ticks: symbol, subscribe: 1 });
  }

  async forgetAllTicks(): Promise<void> {
    try {
      await this.send({ forget_all: 'ticks' });
      for (const key of this.activeSubscriptions.keys()) {
        if (key.startsWith('tick:')) this.activeSubscriptions.delete(key);
      }
    } catch {
      // Safe no-op if already disconnected
    }
  }

  async getContractsFor(symbol: string): Promise<{
    hasAccumulator: boolean;
    minStake: number | null;
    maxStake: number | null;
    supportedGrowthRates: GrowthRate[];
  }> {
    const res = await this.send({ contracts_for: symbol });
    const container = res.contracts_for as { available?: Array<Record<string, unknown>> } | undefined;
    const available = Array.isArray(container?.available) ? container!.available : [];
    const accu = available.filter(
      (c) => String(c.contract_type || '').toUpperCase() === 'ACCU'
    );
    if (accu.length === 0) {
      return { hasAccumulator: false, minStake: null, maxStake: null, supportedGrowthRates: [] };
    }
    const minStakes = accu
      .map((c) => Number(c.min_contract_stake ?? c.min_stake ?? c.default_stake))
      .filter((n) => Number.isFinite(n) && n > 0);
    const maxStakes = accu
      .map((c) => Number(c.max_contract_stake ?? c.max_stake))
      .filter((n) => Number.isFinite(n) && n > 0);

    // Support both current Deriv Options API `growth_rate_range` and legacy `growth_rate`
    const foundRates = new Set<GrowthRate>();
    for (const c of accu) {
      const list = Array.isArray(c.growth_rate_range)
        ? c.growth_rate_range
        : Array.isArray(c.growth_rate)
          ? c.growth_rate
          : [];
      for (const r of list) {
        const num = Number(r);
        if ((ALLOWED_GROWTH_RATES as readonly number[]).includes(num)) {
          foundRates.add(num as GrowthRate);
        }
      }
    }
    const supportedGrowthRates =
      foundRates.size > 0
        ? [...foundRates].sort((a, b) => a - b)
        : [...ALLOWED_GROWTH_RATES];

    return {
      hasAccumulator: true,
      minStake: minStakes.length > 0 ? Math.min(...minStakes) : null,
      maxStake: maxStakes.length > 0 ? Math.max(...maxStakes) : null,
      supportedGrowthRates,
    };
  }

  async requestAccumulatorProposal(params: {
    symbol: string;
    amount: number;
    currency: string;
    growthRate: GrowthRate;
    takeProfit?: number;
  }): Promise<DerivProposalData> {
    const isOptionsApi = this.wsUrl.includes('/trading/v1/options/');
    const buildPayload = (useUnderlying: boolean): Record<string, unknown> => {
      const p: Record<string, unknown> = {
        proposal: 1,
        contract_type: 'ACCU',
        [useUnderlying ? 'underlying_symbol' : 'symbol']: params.symbol,
        currency: params.currency,
        basis: 'stake',
        amount: Number(params.amount.toFixed(2)),
        growth_rate: params.growthRate,
      };
      if (params.takeProfit && params.takeProfit > 0) {
        p.limit_order = { take_profit: Number(params.takeProfit.toFixed(2)) };
      }
      return p;
    };

    let res: DerivResponse;
    try {
      res = await this.send(buildPayload(isOptionsApi));
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('InputValidationFailed') && (msg.includes('underlying_symbol') || msg.includes('symbol'))) {
        res = await this.send(buildPayload(!isOptionsApi));
      } else {
        throw err;
      }
    }

    const proposal = res.proposal as DerivProposalData | undefined;
    if (!proposal || typeof proposal.id !== 'string' || !Number.isFinite(Number(proposal.ask_price))) {
      throw new Error('Invalid ACCU proposal response from Deriv API');
    }
    return proposal;
  }

  async buyContract(proposalId: string, maxPrice: number): Promise<DerivBuyData> {
    const res = await this.send({
      buy: proposalId,
      price: Number(maxPrice.toFixed(2)),
    });
    const buy = res.buy as DerivBuyData | undefined;
    if (!buy || buy.contract_id === undefined) {
      throw new Error('Invalid buy confirmation from Deriv API');
    }
    return {
      ...buy,
      buy_price: Number(buy.buy_price),
      balance_after: Number(buy.balance_after),
    };
  }

  async subscribeOpenContract(contractId: string | number): Promise<DerivOpenContractData> {
    const numericId = Number(contractId);
    const res = await this.send({
      proposal_open_contract: 1,
      contract_id: Number.isFinite(numericId) ? numericId : contractId,
      subscribe: 1,
    });
    const poc = res.proposal_open_contract as DerivOpenContractData | undefined;
    if (!poc || poc.contract_id === undefined) {
      throw new Error(`Invalid proposal_open_contract response for ${contractId}`);
    }
    return poc;
  }

  async getOpenContractSnapshot(contractId: string | number): Promise<DerivOpenContractData> {
    const numericId = Number(contractId);
    const res = await this.send({
      proposal_open_contract: 1,
      contract_id: Number.isFinite(numericId) ? numericId : contractId,
    });
    const poc = res.proposal_open_contract as DerivOpenContractData | undefined;
    if (!poc || poc.contract_id === undefined) {
      throw new Error(`Invalid contract snapshot for ${contractId}`);
    }
    return poc;
  }

  async sellContract(contractId: string | number, minPrice = 0): Promise<DerivSellData> {
    const numericId = Number(contractId);
    const res = await this.send({
      sell: Number.isFinite(numericId) ? numericId : contractId,
      price: Number(Math.max(0, minPrice).toFixed(2)),
    });
    const sell = res.sell as DerivSellData | undefined;
    if (!sell || sell.sold_for === undefined) {
      throw new Error(`Invalid sell confirmation for contract ${contractId}`);
    }
    return {
      ...sell,
      sold_for: Number(sell.sold_for),
      balance_after: Number(sell.balance_after),
    };
  }

  async getPortfolio(): Promise<
    Array<{
      contract_id: string | number;
      symbol: string;
      contract_type: string;
      buy_price: number;
      currency: string;
    }>
  > {
    const res = await this.send({ portfolio: 1 });
    const portfolio = res.portfolio as { contracts?: Array<Record<string, unknown>> } | undefined;
    const contracts = Array.isArray(portfolio?.contracts) ? portfolio!.contracts : [];
    return contracts.map((c) => ({
      contract_id: c.contract_id as string | number,
      symbol: String(c.symbol ?? ''),
      contract_type: String(c.contract_type ?? ''),
      buy_price: Number(c.buy_price ?? 0),
      currency: String(c.currency ?? 'USD'),
    }));
  }
}
