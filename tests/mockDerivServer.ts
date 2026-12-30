import { WebSocketServer, type WebSocket } from 'ws';

export interface MockDerivOptions {
  failSell?: boolean;
  sellErrorCode?: string;
  sellErrorMessage?: string;
  sellDelayMs?: number;
  dropSellResponse?: boolean;
  emitSettledDuringSell?: boolean;
  failPocErrorCode?: string;
  failStatement?: boolean;
  statementTransactions?: Array<{
    contract_id: string;
    transaction_id: string;
    action_type: 'buy' | 'sell';
    amount: number;
    balance_after: number;
    payout?: number;
  }>;
  failProposalOnCall?: number;
  isValidToSell?: number;
  isVirtual?: number;
  balance?: number;
  minStake?: number;
  barrierHalfWidthPct?: number;
  tickQuote?: number;
  proposalSpot?: number;
  pocStatusOverride?: 'open' | 'won' | 'lost' | 'sold';
  pocProfitOverride?: number;
  pocBidPriceOverride?: number;
}

export class MockDerivServer {
  private wss: WebSocketServer | null = null;
  port = 0;
  buyCount = 0;
  sellCount = 0;
  proposalCount = 0;
  statementCount = 0;
  activeContracts = new Map<string, { symbol: string; buy_price: number; spot: number; high: number; low: number }>();
  settledContracts = new Map<string, { symbol: string; buy_price: number; spot: number; high: number; low: number; status: 'won' | 'lost' | 'sold'; profit: number; sell_price: number }>();
  opts: MockDerivOptions & {
    failSell: boolean;
    isValidToSell: number;
    isVirtual: number;
    balance: number;
    minStake: number;
    barrierHalfWidthPct: number;
  };

  constructor(opts: MockDerivOptions = {}) {
    this.opts = {
      ...opts,
      failSell: opts.failSell ?? false,
      isValidToSell: opts.isValidToSell ?? 1,
      isVirtual: opts.isVirtual ?? 1,
      balance: opts.balance ?? 10000,
      minStake: opts.minStake ?? 1,
      barrierHalfWidthPct: opts.barrierHalfWidthPct ?? 0.25,
    };
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }, () => {
        const addr = this.wss!.address();
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
      this.wss.on('connection', (socket) => this.handleConnection(socket));
    });
    return `ws://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    if (!this.wss) return;
    await new Promise<void>((resolve) => {
      for (const client of this.wss!.clients) client.terminate();
      this.wss!.close(() => resolve());
    });
    this.wss = null;
  }

  private handleConnection(ws: WebSocket): void {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      const reqId = msg.req_id;

      if (msg.ping) {
        ws.send(JSON.stringify({ msg_type: 'ping', req_id: reqId, ping: 'pong' }));
        return;
      }

      if (msg.authorize) {
        ws.send(
          JSON.stringify({
            msg_type: 'authorize',
            req_id: reqId,
            authorize: {
              loginid: this.opts.isVirtual ? 'VRTC999001' : 'CR999001',
              is_virtual: this.opts.isVirtual,
              balance: this.opts.balance,
              currency: 'USD',
            },
          })
        );
        return;
      }

      if (msg.balance) {
        ws.send(
          JSON.stringify({
            msg_type: 'balance',
            req_id: reqId,
            balance: { balance: this.opts.balance, currency: 'USD' },
          })
        );
        return;
      }

      if (msg.contracts_for) {
        ws.send(
          JSON.stringify({
            msg_type: 'contracts_for',
            req_id: reqId,
            contracts_for: {
              available: [
                {
                  contract_type: 'ACCU',
                  min_contract_stake: this.opts.minStake,
                  max_contract_stake: 500,
                },
              ],
            },
          })
        );
        return;
      }

      if (msg.ticks_history) {
        const count = Number(msg.count ?? 80);
        const now = Math.floor(Date.now() / 1000);
        const times: number[] = [];
        const prices: number[] = [];
        const target = this.opts.tickQuote;
        const settleLen = target !== undefined ? Math.min(22, Math.floor(count * 0.4)) : 0;
        const rampLen =
          target !== undefined
            ? Math.min(count - settleLen, Math.max(15, Math.ceil(Math.abs(target - 1000) / 0.08)))
            : 0;
        for (let i = count; i >= 1; i--) {
          times.push(now - i);
          if (target !== undefined && i <= settleLen) {
            // Price arrived at target and oscillates calmly inside the zone
            prices.push(target + Math.sin(i * 0.9) * 0.035);
          } else if (target !== undefined && i <= settleLen + rampLen) {
            const rampIdx = settleLen + rampLen - i + 1;
            const progress = rampIdx / (rampLen + 1);
            const drift = (target - 1000) * progress;
            prices.push(1000 + drift + Math.sin(i * 0.6) * 0.04);
          } else {
            prices.push(1000 + Math.sin(i * 0.4) * 0.15);
          }
        }
        ws.send(
          JSON.stringify({
            msg_type: 'history',
            req_id: reqId,
            history: { times, prices },
          })
        );
        return;
      }

      if (msg.ticks) {
        const now = Math.floor(Date.now() / 1000);
        ws.send(
          JSON.stringify({
            msg_type: 'tick',
            req_id: reqId,
            subscription: { id: 'sub-tick-1' },
            tick: { symbol: msg.ticks, epoch: now, quote: this.opts.tickQuote ?? 1000.01 },
          })
        );
        return;
      }

      if (msg.forget_all) {
        ws.send(JSON.stringify({ msg_type: 'forget_all', req_id: reqId, forget_all: [] }));
        return;
      }

      if (msg.proposal) {
        this.proposalCount += 1;
        if (this.opts.failProposalOnCall && this.proposalCount === this.opts.failProposalOnCall) {
          ws.send(
            JSON.stringify({
              msg_type: 'proposal',
              req_id: reqId,
              error: { code: 'RateLimit', message: 'Temporary proposal failure' },
            })
          );
          return;
        }
        const amount = Number(msg.amount ?? 10);
        const gr = Number(msg.growth_rate ?? 0.01);
        const spot = this.opts.proposalSpot ?? 1000;
        // Narrower barriers for higher growth rates just like Deriv
        const halfPct = this.opts.barrierHalfWidthPct * (1 - (gr - 0.01) * 10);
        const high = spot * (1 + halfPct / 100);
        const low = spot * (1 - halfPct / 100);
        ws.send(
          JSON.stringify({
            msg_type: 'proposal',
            req_id: reqId,
            proposal: {
              id: `prop-${gr}-${Date.now()}`,
              ask_price: amount,
              // Matches live Deriv Options API v1: ACCU returns payout: 0
              payout: 0,
              spot,
              contract_details: {
                barrier_spot_distance: ((high - low) / 2).toFixed(3),
                high_barrier: high.toFixed(4),
                low_barrier: low.toFixed(4),
                minimum_stake: this.opts.minStake.toFixed(2),
                maximum_stake: '1000.00',
                maximum_payout: 6000,
                maximum_ticks: 100,
                tick_size_barrier_percentage: `${(halfPct * 2).toFixed(5)}%`,
                last_tick_epoch: Math.floor(Date.now() / 1000),
              },
              validation_params: {
                max_payout: '6000.00',
                max_ticks: 100,
                stake: { min: this.opts.minStake.toFixed(2), max: '1000.00' },
                take_profit: { min: '0.01', max: '5990.00' },
              },
            },
          })
        );
        return;
      }

      if (msg.buy) {
        this.buyCount += 1;
        const cid = `C-${this.buyCount}`;
        const price = Number(msg.price ?? 10);
        this.opts.balance -= price;
        this.activeContracts.set(cid, {
          symbol: 'R_100',
          buy_price: price,
          spot: 1000,
          high: 1002.5,
          low: 997.5,
        });
        ws.send(
          JSON.stringify({
            msg_type: 'buy',
            req_id: reqId,
            buy: {
              contract_id: cid,
              buy_price: price,
              balance_after: this.opts.balance,
              purchase_time: Math.floor(Date.now() / 1000),
              transaction_id: `TX-${this.buyCount}`,
            },
          })
        );
        return;
      }

      if (msg.proposal_open_contract) {
        const cid = String(msg.contract_id);
        if (this.opts.failPocErrorCode) {
          ws.send(
            JSON.stringify({
              msg_type: 'proposal_open_contract',
              req_id: reqId,
              error: { code: this.opts.failPocErrorCode, message: 'Contract snapshot unavailable' },
            })
          );
          return;
        }
        const settled = this.settledContracts.get(cid);
        if (settled) {
          ws.send(
            JSON.stringify({
              msg_type: 'proposal_open_contract',
              req_id: reqId,
              proposal_open_contract: {
                contract_id: cid,
                underlying_symbol: settled.symbol,
                buy_price: settled.buy_price,
                current_spot: String(settled.spot),
                high_barrier: String(settled.high),
                low_barrier: String(settled.low),
                bid_price: settled.sell_price.toFixed(2),
                sell_price: settled.sell_price.toFixed(2),
                profit: settled.profit.toFixed(2),
                tick_count: 5,
                tick_passed: 5,
                is_valid_to_sell: 0,
                is_sold: 1,
                status: settled.status,
                currency: 'USD',
                growth_rate: 0.01,
              },
            })
          );
          return;
        }
        const c = this.activeContracts.get(cid);
        if (!c) {
          ws.send(
            JSON.stringify({
              msg_type: 'proposal_open_contract',
              req_id: reqId,
              error: { code: 'InvalidContractID', message: 'Contract not found' },
            })
          );
          return;
        }
        const status = this.opts.pocStatusOverride ?? 'open';
        const isSold = status === 'won' || status === 'lost' || status === 'sold';
        const profit = this.opts.pocProfitOverride ?? c.buy_price * 0.15;
        const bid = this.opts.pocBidPriceOverride ?? c.buy_price + profit;
        ws.send(
          JSON.stringify({
            msg_type: 'proposal_open_contract',
            req_id: reqId,
            proposal_open_contract: {
              contract_id: cid,
              underlying_symbol: c.symbol,
              buy_price: c.buy_price,
              current_spot: String(c.spot),
              high_barrier: String(c.high),
              low_barrier: String(c.low),
              bid_price: bid.toFixed(2),
              profit: profit.toFixed(2),
              tick_count: 5,
              tick_passed: 5,
              is_valid_to_sell: isSold ? 0 : this.opts.isValidToSell,
              is_sold: isSold ? 1 : 0,
              status,
              currency: 'USD',
              growth_rate: 0.01,
            },
          })
        );
        return;
      }

      if (msg.sell) {
        this.sellCount += 1;
        const cid = String(msg.sell);
        if (this.opts.emitSettledDuringSell) {
          const c = this.activeContracts.get(cid);
          if (c) {
            this.activeContracts.delete(cid);
            this.settledContracts.set(cid, {
              ...c,
              status: 'lost',
              profit: -c.buy_price,
              sell_price: 0,
            });
            ws.send(
              JSON.stringify({
                msg_type: 'proposal_open_contract',
                proposal_open_contract: {
                  contract_id: cid,
                  underlying_symbol: c.symbol,
                  buy_price: c.buy_price,
                  current_spot: String(c.high + 0.5),
                  high_barrier: String(c.high),
                  low_barrier: String(c.low),
                  bid_price: '0.00',
                  sell_price: '0.00',
                  profit: (-c.buy_price).toFixed(2),
                  tick_count: 6,
                  tick_passed: 6,
                  is_valid_to_sell: 0,
                  is_sold: 1,
                  status: 'lost',
                  currency: 'USD',
                  growth_rate: 0.01,
                },
              })
            );
          }
        }
        if (this.opts.dropSellResponse) {
          return;
        }
        const respond = () => {
          if (this.opts.failSell || this.opts.sellErrorCode) {
            ws.send(
              JSON.stringify({
                msg_type: 'sell',
                req_id: reqId,
                error: {
                  code: this.opts.sellErrorCode ?? 'InvalidSellContractProposal',
                  message: this.opts.sellErrorMessage ?? 'Resale temporarily unavailable',
                },
              })
            );
            return;
          }
          const c = this.activeContracts.get(cid);
          const soldFor = c ? c.buy_price * 1.15 : 0;
          this.activeContracts.delete(cid);
          this.opts.balance += soldFor;
          ws.send(
            JSON.stringify({
              msg_type: 'sell',
              req_id: reqId,
              sell: {
                contract_id: cid,
                sold_for: soldFor,
                transaction_id: `SELL-${this.sellCount}`,
                balance_after: this.opts.balance,
              },
            })
          );
        };
        if (this.opts.sellDelayMs && this.opts.sellDelayMs > 0) {
          setTimeout(respond, this.opts.sellDelayMs);
        } else {
          respond();
        }
        return;
      }

      if (msg.statement) {
        this.statementCount += 1;
        if (this.opts.failStatement) {
          ws.send(
            JSON.stringify({
              msg_type: 'statement',
              req_id: reqId,
              error: { code: 'RateLimit', message: 'Statement unavailable' },
            })
          );
          return;
        }
        ws.send(
          JSON.stringify({
            msg_type: 'statement',
            req_id: reqId,
            statement: {
              count: (this.opts.statementTransactions ?? []).length,
              transactions: this.opts.statementTransactions ?? [],
            },
          })
        );
        return;
      }

      if (msg.portfolio) {
        const contracts = [...this.activeContracts.entries()].map(([id, c]) => ({
          contract_id: id,
          underlying_symbol: c.symbol,
          contract_type: 'ACCU',
          buy_price: c.buy_price,
          currency: 'USD',
        }));
        ws.send(
          JSON.stringify({
            msg_type: 'portfolio',
            req_id: reqId,
            portfolio: { contracts },
          })
        );
      }
    });
  }
}
