export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  let variance = 0;
  for (const v of values) {
    const d = v - m;
    variance += d * d;
  }
  return Math.sqrt(variance / (values.length - 1));
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

export function ema(values: number[], period: number): number[] {
  if (values.length === 0 || period <= 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function emaSlope(values: number[], period: number, lookback = 3): number {
  const series = ema(values, period);
  if (series.length <= lookback) return 0;
  const curr = series[series.length - 1];
  const prev = series[series.length - 1 - lookback];
  if (prev === 0) return 0;
  return (curr - prev) / prev / lookback;
}

export function returns(prices: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i - 1] !== 0) {
      out.push((prices[i] - prices[i - 1]) / prices[i - 1]);
    }
  }
  return out;
}

export function absDeltas(prices: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    out.push(Math.abs(prices[i] - prices[i - 1]));
  }
  return out;
}

export function rsi(prices: number[], period = 14): number {
  if (prices.length < period + 1) return 50;
  let gains = 0;
  let losses = 0;
  const start = prices.length - period;
  for (let i = start; i < prices.length; i++) {
    const diff = prices[i] - prices[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

export function linearRegressionSlope(values: number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += values[i];
    sumXY += i * values[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

export interface SwingPoint {
  index: number;
  price: number;
  type: 'high' | 'low';
}

export function findSwings(prices: number[], leftRight = 2): SwingPoint[] {
  const swings: SwingPoint[] = [];
  if (prices.length < leftRight * 2 + 1) return swings;
  for (let i = leftRight; i < prices.length - leftRight; i++) {
    const p = prices[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - leftRight; j <= i + leftRight; j++) {
      if (j === i) continue;
      if (prices[j] >= p) isHigh = false;
      if (prices[j] <= p) isLow = false;
    }
    if (isHigh) swings.push({ index: i, price: p, type: 'high' });
    if (isLow) swings.push({ index: i, price: p, type: 'low' });
  }
  return swings;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export function zScore(value: number, series: number[]): number {
  if (series.length < 3) return 0;
  const s = stdDev(series);
  if (s === 0) return 0;
  return (value - mean(series)) / s;
}
