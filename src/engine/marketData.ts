import type { Candle, DataQualityReport, Tick } from '../shared/types';
import { mean, stdDev } from './indicators';

export class MarketDataEngine {
  private readonly ticksBySymbol = new Map<string, Tick[]>();
  private readonly maxTicksPerSymbol: number;
  private readonly maxTickStaleMs: number;
  private connected = false;

  constructor(maxTicksPerSymbol = 600, maxTickStaleMs = 5000) {
    this.maxTicksPerSymbol = maxTicksPerSymbol;
    this.maxTickStaleMs = maxTickStaleMs;
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
  }

  isConnected(): boolean {
    return this.connected;
  }

  clearSymbol(symbol: string): void {
    this.ticksBySymbol.delete(symbol);
  }

  ingestTick(tick: Tick): void {
    if (!Number.isFinite(tick.quote) || tick.quote <= 0 || !Number.isFinite(tick.epoch)) {
      return;
    }
    let buffer = this.ticksBySymbol.get(tick.symbol);
    if (!buffer) {
      buffer = [];
      this.ticksBySymbol.set(tick.symbol, buffer);
    }

    // Deduplicate identical epoch/quote pairs received on reconnect replay
    const last = buffer[buffer.length - 1];
    if (last && last.epoch === tick.epoch && last.quote === tick.quote) {
      return;
    }
    if (last && tick.epoch < last.epoch) {
      // Out-of-order stale tick — ignore
      return;
    }

    buffer.push(tick);
    if (buffer.length > this.maxTicksPerSymbol) {
      buffer.splice(0, buffer.length - this.maxTicksPerSymbol);
    }
  }

  ingestHistory(symbol: string, epochs: number[], quotes: number[], receivedAt = Date.now()): number {
    const count = Math.min(epochs.length, quotes.length);
    let added = 0;
    for (let i = 0; i < count; i++) {
      const epoch = Number(epochs[i]);
      const quote = Number(quotes[i]);
      if (!Number.isFinite(epoch) || !Number.isFinite(quote) || quote <= 0) continue;
      this.ingestTick({
        symbol,
        epoch,
        quote,
        // Assign approximate arrival times for historical ticks so gap monitoring reflects epoch spacing
        receivedAt: receivedAt - (count - 1 - i) * 1000,
      });
      added++;
    }
    return added;
  }

  getTicks(symbol: string, limit?: number): Tick[] {
    const buffer = this.ticksBySymbol.get(symbol) ?? [];
    if (!limit || limit >= buffer.length) return [...buffer];
    return buffer.slice(-limit);
  }

  getPrices(symbol: string, limit?: number): number[] {
    return this.getTicks(symbol, limit).map((t) => t.quote);
  }

  getLatestTick(symbol: string): Tick | null {
    const buffer = this.ticksBySymbol.get(symbol);
    if (!buffer || buffer.length === 0) return null;
    return buffer[buffer.length - 1];
  }

  getCandles(symbol: string, timeframeSeconds: number): Candle[] {
    const ticks = this.ticksBySymbol.get(symbol) ?? [];
    if (ticks.length === 0) return [];
    const buckets = new Map<number, Candle>();
    for (const tick of ticks) {
      const bucketStart = Math.floor(tick.epoch / timeframeSeconds) * timeframeSeconds;
      const existing = buckets.get(bucketStart);
      if (!existing) {
        buckets.set(bucketStart, {
          openTime: bucketStart,
          closeTime: bucketStart + timeframeSeconds,
          open: tick.quote,
          high: tick.quote,
          low: tick.quote,
          close: tick.quote,
          tickCount: 1,
        });
      } else {
        existing.high = Math.max(existing.high, tick.quote);
        existing.low = Math.min(existing.low, tick.quote);
        existing.close = tick.quote;
        existing.tickCount += 1;
      }
    }
    return [...buckets.values()].sort((a, b) => a.openTime - b.openTime);
  }

  assessQuality(symbol: string, nowMs = Date.now()): DataQualityReport {
    const ticks = this.ticksBySymbol.get(symbol) ?? [];
    const reasons: string[] = [];

    if (!this.connected) {
      reasons.push('WebSocket disconnected');
    }

    if (ticks.length < 30) {
      reasons.push(`Insufficient tick history (${ticks.length}/30 minimum)`);
    }

    const last = ticks[ticks.length - 1];
    const lastTickAgeMs = last ? Math.max(0, nowMs - last.receivedAt) : null;
    const isStale = lastTickAgeMs === null || lastTickAgeMs > this.maxTickStaleMs;
    if (isStale) {
      reasons.push(
        lastTickAgeMs === null
          ? 'No ticks received'
          : `Tick feed stale (${Math.round(lastTickAgeMs)}ms > ${this.maxTickStaleMs}ms)`
      );
    }

    // Measure tick spacing and gaps over the last 40 ticks
    const sample = ticks.slice(-40);
    const intervalsMs: number[] = [];
    for (let i = 1; i < sample.length; i++) {
      const dt = (sample[i].epoch - sample[i - 1].epoch) * 1000;
      if (dt > 0) intervalsMs.push(dt);
    }
    const avgIntervalMs = intervalsMs.length > 0 ? mean(intervalsMs) : null;
    const maxGapMs = intervalsMs.length > 0 ? Math.max(...intervalsMs) : null;
    const tickRatePerMin = avgIntervalMs && avgIntervalMs > 0 ? 60000 / avgIntervalMs : 0;

    const isDelayed = maxGapMs !== null && avgIntervalMs !== null && maxGapMs > Math.max(10000, avgIntervalMs * 5);
    if (isDelayed) {
      reasons.push(`Abnormal feed gap detected (${Math.round(maxGapMs)}ms)`);
    }

    // Detect abnormal price jumps (> 5 std dev in recent returns)
    const deltas: number[] = [];
    for (let i = 1; i < sample.length; i++) {
      deltas.push(Math.abs(sample[i].quote - sample[i - 1].quote));
    }
    let abnormalJumpCount = 0;
    if (deltas.length >= 10) {
      const base = deltas.slice(0, -3);
      const m = mean(base);
      const s = stdDev(base);
      const recent = deltas.slice(-3);
      if (s > 0) {
        for (const d of recent) {
          if (d > m + 5 * s) abnormalJumpCount++;
        }
      }
    }
    const isAbnormal = abnormalJumpCount > 0;
    if (isAbnormal) {
      reasons.push(`Abnormal price jump detected (${abnormalJumpCount} jump(s) > 5σ)`);
    }

    const isHealthy = this.connected && ticks.length >= 30 && !isStale && !isDelayed && !isAbnormal;

    return {
      isHealthy,
      isConnected: this.connected,
      isStale,
      isDelayed,
      isAbnormal,
      tickCount: ticks.length,
      tickRatePerMin,
      lastTickAgeMs,
      avgIntervalMs,
      maxGapMs,
      abnormalJumpCount,
      reasons,
    };
  }
}
