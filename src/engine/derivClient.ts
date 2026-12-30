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
  ask_price: number | string;
  spot: number | string;
  payout?: number | string | null;
  date_start?: number;
  date_expiry?: number;
  spot_time?: number;
  longcode?: string;
  contract_details?: {
    barrier_spot_distance?: string | number;
    high_barrier?: string | number;
    low_barrier?: string | number;
    last_tick_epoch?: number;
    minimum_stake?: string | number;
    maximum_stake?: string | number;
    maximum_payout?: string | number;
    maximum_ticks?: number;
    tick_size_barrier?: string | number;
    tick_size_barrier_percentage?: string | number;
    ticks_stayed_in?: number[];
  };
  validation_params?: {
    max_payout?: string | number;
    max_ticks?: number;
    stake?: {
      min?: string | number;
      max?: string | number;
    };
    take_profit?: {
      min?: string | number;
      max?: string | number;
    };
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
  underlying_symbol?: string;
  underlying?: string;
  symbol?: string;
  growth_rate?: number | string;
  currency?: string;
  buy_price?: number | string;
  current_spot?: number | string | null;
  spot?: number | string | null;
  high_barrier?: number | string | null;
  low_barrier?: number | string | null;
  bid_price?: number | string | null;
  sell_price?: number | string | null;
  profit?: number | string | null;
  profit_percentage?: number | string | null;
  tick_count?: number | string;
  tick_passed?: number | string;
  maximum_ticks?: number | string | null;
  is_valid_to_sell?: number | boolean;
  is_sold?: number | boolean;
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

export interface DerivStatementTransaction {
  contract_id?: number | string;
  transaction_id?: number | string;
  action_type?: string;
  amount: number;
  balance_after: number;
  payout?: number;
  purchase_time?: number;
  transaction_time?: number;
  longcode?: string;
}

export type DerivErrorKind = 'api_error' | 'invalid_response' | 'timeout';

export interface DerivClientError extends Error {
  derivCode?: string;
  errorKind?: DerivErrorKind;
}

function createDerivError(
  message: string,
  errorKind: DerivErrorKind,
  derivCode?: string
): DerivClientError {
  const err = new Error(message) as DerivClientError;
  err.errorKind = errorKind;
  if (derivCode) err.derivCode = derivCode;
  return err;
}

function sanitizeProposalRequest(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    contract_type: payload.contract_type,
    currency: payload.currency,
    basis: payload.basis,
    amount: payload.amount,
    growth_rate: payload.growth_rate,
  };
  if (payload.underlying_symbol !== undefined) out.underlying_symbol = payload.underlying_symbol;
  if (payload.symbol !== undefined) out.symbol = payload.symbol;
  if (payload.limit_order !== undefined) out.limit_order = payload.limit_order;
  if (payload.duration !== undefined) out.duration = payload.duration;
  if (payload.duration_unit !== undefined) out.duration_unit = payload.duration_unit;
  if (payload.barrier !== undefined) out.barrier = payload.barrier;
  return out;
}

function summarizeProposalResponse(proposal: DerivProposalData): Record<string, unknown> {
  const d = proposal.contract_details;
  const v = proposal.validation_params;
  return {
    id: proposal.id,
    ask_price: proposal.ask_price,
    payout: proposal.payout ?? null,
    spot: proposal.spot,
    date_start: proposal.date_start ?? null,
    date_expiry: proposal.date_expiry ?? null,
    high_barrier: d?.high_barrier ?? proposal.high_barrier ?? null,
    low_barrier: d?.low_barrier ?? proposal.low_barrier ?? null,
    barrier_spot_distance: d?.barrier_spot_distance ?? null,
    tick_size_barrier_percentage: d?.tick_size_barrier_percentage ?? null,
    maximum_payout: d?.maximum_payout ?? v?.max_payout ?? null,
    minimum_stake: d?.minimum_stake ?? v?.stake?.min ?? null,
    maximum_stake: d?.maximum_stake ?? v?.stake?.max ?? null,
    maximum_ticks: d?.maximum_ticks ?? v?.max_ticks ?? null,
    last_tick_epoch: d?.last_tick_epoch ?? null,
    ticks_stayed_in_count: Array.isArray(d?.ticks_stayed_in) ? d!.ticks_stayed_in.length : null,
  };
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
  private readonly lastProposalLogAt = new Map<string, number>();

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
        const apiErr = createDerivError(
          `Deriv API error [${msg.error.code}]: ${msg.error.message}`,
          'api_error',
          msg.error.code
        );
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
        reject(
          createDerivError(
            `[${this.label}] Deriv API request timeout (req_id=${reqId})`,
            'timeout',
            'Timeout'
          )
        );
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
    traceLabel?: string;
  }): Promise<DerivProposalData> {
    const isOptionsApi = /\/trading\/v1\/options\//i.test(this.wsUrl);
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

    let requestPayload = buildPayload(isOptionsApi);
    let res: DerivResponse;
    try {
      res = await this.send(requestPayload);
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('InputValidationFailed') && (msg.includes('underlying_symbol') || msg.includes('symbol'))) {
        requestPayload = buildPayload(!isOptionsApi);
        res = await this.send(requestPayload);
      } else {
        this.logger.warn('api', `[${this.label}] ACCU proposal API error for ${params.symbol} gr=${params.growthRate}`, {
          errorKind: (err as DerivClientError).errorKind ?? 'api_error',
          derivCode: (err as DerivClientError).derivCode ?? null,
          request: sanitizeProposalRequest(requestPayload),
          error: msg,
        });
        throw err;
      }
    }

    const proposal = res.proposal as DerivProposalData | undefined;
    if (!proposal || typeof proposal !== 'object') {
      this.logger.error('api', `[${this.label}] ACCU proposal returned missing/invalid proposal object`, {
        errorKind: 'invalid_response',
        request: sanitizeProposalRequest(requestPayload),
        responseKeys: Object.keys(res),
      });
      throw createDerivError(
        'Invalid ACCU proposal response from Deriv API: missing proposal object',
        'invalid_response'
      );
    }

    const askPriceNum = Number(proposal.ask_price);
    const spotNum = Number(proposal.spot);
    if (
      typeof proposal.id !== 'string' ||
      proposal.id.trim().length === 0 ||
      !Number.isFinite(askPriceNum) ||
      !Number.isFinite(spotNum)
    ) {
      this.logger.error('api', `[${this.label}] ACCU proposal missing required fields (id/ask_price/spot)`, {
        errorKind: 'invalid_response',
        request: sanitizeProposalRequest(requestPayload),
        response: summarizeProposalResponse(proposal),
      });
      throw createDerivError(
        'Invalid ACCU proposal response from Deriv API: missing or non-numeric id/ask_price/spot',
        'invalid_response'
      );
    }

    const logKey = `${params.symbol}:${params.growthRate}`;
    const now = Date.now();
    const lastLogged = this.lastProposalLogAt.get(logKey) ?? 0;
    if (params.traceLabel === 'fresh_pre_buy' || params.traceLabel === 'preview' || now - lastLogged >= 15000) {
      this.lastProposalLogAt.set(logKey, now);
      this.logger.info(
        'api',
        `[${this.label}] ACCU proposal trace (${params.traceLabel ?? 'scan'}) ${params.symbol} gr=${params.growthRate}`,
        {
          request: sanitizeProposalRequest(requestPayload),
          response: summarizeProposalResponse(proposal),
        }
      );
    }

    return proposal;
  }

  async buyContract(proposalId: string, maxPrice: number): Promise<DerivBuyData> {
    const res = await this.send({
      buy: proposalId,
      price: Number(maxPrice.toFixed(2)),
    });
    const buy = res.buy as DerivBuyData | undefined;
    const buyPrice = Number(buy?.buy_price);
    const balanceAfter = Number(buy?.balance_after);
    if (!buy || buy.contract_id === undefined || !Number.isFinite(buyPrice) || !Number.isFinite(balanceAfter)) {
      throw createDerivError('Invalid buy confirmation from Deriv API', 'invalid_response');
    }
    return {
      ...buy,
      buy_price: buyPrice,
      balance_after: balanceAfter,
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
      throw createDerivError(
        `Invalid proposal_open_contract response for ${contractId}`,
        'invalid_response'
      );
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
      throw createDerivError(
        `Invalid contract snapshot for ${contractId}`,
        'invalid_response'
      );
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
    const soldFor = Number(sell?.sold_for);
    const balanceAfter = Number(sell?.balance_after);
    if (!sell || sell.sold_for === undefined || !Number.isFinite(soldFor) || !Number.isFinite(balanceAfter)) {
      throw createDerivError(
        `Invalid sell confirmation for contract ${contractId}`,
        'invalid_response'
      );
    }
    return {
      ...sell,
      sold_for: soldFor,
      balance_after: balanceAfter,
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
      // Options API v1 returns `underlying_symbol`; legacy WS v3 returns `symbol`
      symbol: String(c.underlying_symbol ?? c.symbol ?? ''),
      contract_type: String(c.contract_type ?? ''),
      buy_price: Number(c.buy_price ?? 0),
      currency: String(c.currency ?? 'USD'),
    }));
  }

  async getStatement(params: {
    limit?: number;
    contractId?: string | number;
  } = {}): Promise<DerivStatementTransaction[]> {
    const res = await this.send({
      statement: 1,
      description: 1,
      limit: params.limit ?? 50,
    });
    const statement = res.statement as { transactions?: Array<Record<string, unknown>> } | undefined;
    const txns = Array.isArray(statement?.transactions) ? statement!.transactions : [];
    const mapped: DerivStatementTransaction[] = txns.map((t) => ({
      contract_id: t.contract_id as string | number | undefined,
      transaction_id: t.transaction_id as string | number | undefined,
      action_type: t.action_type !== undefined ? String(t.action_type) : undefined,
      amount: Number(t.amount ?? 0),
      balance_after: Number(t.balance_after ?? 0),
      payout: t.payout !== undefined && t.payout !== null ? Number(t.payout) : undefined,
      purchase_time: t.purchase_time !== undefined ? Number(t.purchase_time) : undefined,
      transaction_time: t.transaction_time !== undefined ? Number(t.transaction_time) : undefined,
      longcode: t.longcode !== undefined ? String(t.longcode) : undefined,
    }));
    if (params.contractId !== undefined) {
      const targetId = String(params.contractId);
      return mapped.filter((t) => t.contract_id !== undefined && String(t.contract_id) === targetId);
    }
    return mapped;
  }
}
