import { WebSocketServer, type WebSocket } from 'ws';

export interface MockDerivOptions {
  failSell?: boolean;
  isValidToSell?: number;
  isVirtual?: number;
  balance?: number;
  minStake?: number;
  barrierHalfWidthPct?: number;
}

export class MockDerivServer {
  private wss: WebSocketServer | null = null;
  port = 0;
  buyCount = 0;
  sellCount = 0;
  activeContracts = new Map<string, { symbol: string; buy_price: number; spot: number; high: number; low: number }>();
  opts: Required<MockDerivOptions>;

  constructor(opts: MockDerivOptions = {}) {
    this.opts = {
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
        for (let i = count; i >= 1; i--) {
          times.push(now - i);
          prices.push(1000 + Math.sin(i * 0.4) * 0.15);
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
            tick: { symbol: msg.ticks, epoch: now, quote: 1000.01 },
          })
        );
        return;
      }

      if (msg.forget_all) {
        ws.send(JSON.stringify({ msg_type: 'forget_all', req_id: reqId, forget_all: [] }));
        return;
      }

      if (msg.proposal) {
        const amount = Number(msg.amount ?? 10);
        const gr = Number(msg.growth_rate ?? 0.01);
        const spot = 1000;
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
              spot,
              contract_details: {
                high_barrier: high.toFixed(4),
                low_barrier: low.toFixed(4),
                maximum_stake: 500,
                maximum_ticks: 100,
                tick_size_barrier_percentage: (halfPct * 2).toFixed(4),
                last_tick_epoch: Math.floor(Date.now() / 1000),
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
        ws.send(
          JSON.stringify({
            msg_type: 'proposal_open_contract',
            req_id: reqId,
            proposal_open_contract: {
              contract_id: cid,
              underlying: c.symbol,
              buy_price: c.buy_price,
              current_spot: c.spot,
              high_barrier: c.high,
              low_barrier: c.low,
              bid_price: c.buy_price * 1.15,
              profit: c.buy_price * 0.15,
              tick_count: 5,
              tick_passed: 5,
              is_valid_to_sell: this.opts.isValidToSell,
              is_sold: 0,
              status: 'open',
              currency: 'USD',
              growth_rate: 0.01,
            },
          })
        );
        return;
      }

      if (msg.sell) {
        if (this.opts.failSell) {
          ws.send(
            JSON.stringify({
              msg_type: 'sell',
              req_id: reqId,
              error: { code: 'InvalidSellContractProposal', message: 'Resale temporarily unavailable' },
            })
          );
          return;
        }
        this.sellCount += 1;
        const cid = String(msg.sell);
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
        return;
      }

      if (msg.portfolio) {
        const contracts = [...this.activeContracts.entries()].map(([id, c]) => ({
          contract_id: id,
          symbol: c.symbol,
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
