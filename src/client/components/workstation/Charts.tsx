import { useState } from 'react';
import type {
  DailyPnlPoint,
  DistributionBucket,
  EquityPoint,
  Tick,
} from '../../../shared/types';
import { fmtNum, fmtSigned, fmtTime } from './format';

export function TickBarrierChart({
  ticks,
  highBarrier,
  lowBarrier,
  height = 240,
}: {
  ticks: Tick[];
  highBarrier: number | null;
  lowBarrier: number | null;
  height?: number;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (ticks.length < 2) {
    return (
      <div className="flex items-center justify-center text-xs text-slate-500" style={{ height }}>
        Waiting for live Deriv tick stream...
      </div>
    );
  }

  const width = 880;
  const padL = 14;
  const padR = 68;
  const padT = 18;
  const padB = 22;

  const prices = ticks.map((t) => t.quote);
  const allVals = [...prices];
  if (highBarrier !== null && Number.isFinite(highBarrier)) allVals.push(highBarrier);
  if (lowBarrier !== null && Number.isFinite(lowBarrier)) allVals.push(lowBarrier);

  const minRaw = Math.min(...allVals);
  const maxRaw = Math.max(...allVals);
  const padVal = Math.max((maxRaw - minRaw) * 0.08, 1e-5);
  const minVal = minRaw - padVal;
  const maxVal = maxRaw + padVal;
  const span = Math.max(maxVal - minVal, 1e-6);

  const toX = (i: number) => padL + (i / (ticks.length - 1)) * (width - padL - padR);
  const toY = (v: number) => padT + (1 - (v - minVal) / span) * (height - padT - padB);

  const pathD = prices
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p).toFixed(1)}`)
    .join(' ');

  const areaD = `${pathD} L${toX(prices.length - 1).toFixed(1)},${(height - padB).toFixed(1)} L${padL},${(height - padB).toFixed(1)} Z`;

  const lastIdx = prices.length - 1;
  const activeIdx = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < ticks.length ? hoverIdx : null;

  return (
    <div className="relative w-full">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full block select-none"
        style={{ height }}
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = ((e.clientX - rect.left) / rect.width) * width;
          const frac = Math.min(1, Math.max(0, (relX - padL) / (width - padL - padR)));
          setHoverIdx(Math.round(frac * (ticks.length - 1)));
        }}
      >
        {[0.2, 0.5, 0.8].map((frac) => {
          const y = padT + frac * (height - padT - padB);
          const v = maxVal - frac * span;
          return (
            <g key={frac}>
              <line x1={padL} x2={width - padR} y1={y} y2={y} stroke="#1E293B" strokeDasharray="3 4" />
              <text x={width - padR + 8} y={y + 3} className="fill-slate-500 text-[10px] font-mono-data">
                {fmtNum(v, 2)}
              </text>
            </g>
          );
        })}

        {highBarrier !== null && lowBarrier !== null && highBarrier > lowBarrier && (
          <>
            <rect
              x={padL}
              y={toY(highBarrier)}
              width={width - padL - padR}
              height={Math.max(0, toY(lowBarrier) - toY(highBarrier))}
              fill="#38BDF8"
              fillOpacity="0.04"
            />
            <line
              x1={padL}
              x2={width - padR}
              y1={toY(highBarrier)}
              y2={toY(highBarrier)}
              stroke="#F59E0B"
              strokeWidth="1.25"
              strokeDasharray="5 4"
            />
            <text x={width - padR + 8} y={toY(highBarrier) + 3} className="fill-amber-400 text-[10px] font-mono-data">
              H {fmtNum(highBarrier, 2)}
            </text>
            <line
              x1={padL}
              x2={width - padR}
              y1={toY(lowBarrier)}
              y2={toY(lowBarrier)}
              stroke="#F59E0B"
              strokeWidth="1.25"
              strokeDasharray="5 4"
            />
            <text x={width - padR + 8} y={toY(lowBarrier) + 3} className="fill-amber-400 text-[10px] font-mono-data">
              L {fmtNum(lowBarrier, 2)}
            </text>
          </>
        )}

        <path d={areaD} fill="#38BDF8" fillOpacity="0.06" />
        <path d={pathD} fill="none" stroke="#38BDF8" strokeWidth="1.75" />
        <circle cx={toX(lastIdx)} cy={toY(prices[lastIdx])} r="3" fill="#38BDF8" />

        {activeIdx !== null && (
          <>
            <line
              x1={toX(activeIdx)}
              x2={toX(activeIdx)}
              y1={padT}
              y2={height - padB}
              stroke="#475569"
              strokeDasharray="2 2"
            />
            <circle cx={toX(activeIdx)} cy={toY(prices[activeIdx])} r="4" fill="#E2E8F0" stroke="#0F172A" strokeWidth="1.5" />
          </>
        )}
      </svg>

      {activeIdx !== null && (
        <div className="absolute top-2 left-3 bg-[#0F141D] border border-slate-700 rounded px-2.5 py-1 text-[11px] font-mono-data text-slate-200 pointer-events-none">
          {fmtTime(ticks[activeIdx].epoch * 1000)} · {fmtNum(ticks[activeIdx].quote, 4)}
        </div>
      )}
    </div>
  );
}

export function EquityCurveChart({
  points,
  height = 220,
}: {
  points: EquityPoint[];
  height?: number;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length === 0) {
    return (
      <div className="flex items-center justify-center text-xs text-slate-500" style={{ height }}>
        No closed trades recorded yet for this account mode.
      </div>
    );
  }

  const width = 820;
  const padL = 16;
  const padR = 64;
  const padT = 18;
  const padB = 26;

  const series = [{ index: 0, cumulativePnl: 0, timestamp: points[0].timestamp, contractId: 'Start', pnl: 0, equity: points[0].equity - points[0].pnl, drawdown: 0 }, ...points];
  const vals = series.map((p) => p.cumulativePnl);
  const minRaw = Math.min(0, ...vals);
  const maxRaw = Math.max(0, ...vals);
  const padVal = Math.max((maxRaw - minRaw) * 0.12, 0.5);
  const minVal = minRaw - padVal;
  const maxVal = maxRaw + padVal;
  const span = Math.max(maxVal - minVal, 1e-4);

  const toX = (i: number) => padL + (i / Math.max(1, series.length - 1)) * (width - padL - padR);
  const toY = (v: number) => padT + (1 - (v - minVal) / span) * (height - padT - padB);

  const pathD = series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.cumulativePnl).toFixed(1)}`)
    .join(' ');
  const finalVal = vals[vals.length - 1];
  const strokeColor = finalVal >= 0 ? '#10B981' : '#F43F5E';
  const zeroY = toY(0);

  const activeIdx = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < series.length ? hoverIdx : null;

  return (
    <div className="relative w-full">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full block select-none"
        style={{ height }}
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = ((e.clientX - rect.left) / rect.width) * width;
          const frac = Math.min(1, Math.max(0, (relX - padL) / (width - padL - padR)));
          setHoverIdx(Math.round(frac * (series.length - 1)));
        }}
      >
        <line x1={padL} x2={width - padR} y1={zeroY} y2={zeroY} stroke="#334155" strokeDasharray="4 4" />
        <text x={width - padR + 8} y={zeroY + 3} className="fill-slate-400 text-[10px] font-mono-data">
          0.00
        </text>
        <text x={width - padR + 8} y={padT + 4} className="fill-slate-500 text-[10px] font-mono-data">
          {fmtSigned(maxVal)}
        </text>
        <text x={width - padR + 8} y={height - padB} className="fill-slate-500 text-[10px] font-mono-data">
          {fmtSigned(minVal)}
        </text>

        <path d={pathD} fill="none" stroke={strokeColor} strokeWidth="2" />
        <circle cx={toX(series.length - 1)} cy={toY(finalVal)} r="3.5" fill={strokeColor} />

        {activeIdx !== null && (
          <>
            <line
              x1={toX(activeIdx)}
              x2={toX(activeIdx)}
              y1={padT}
              y2={height - padB}
              stroke="#475569"
              strokeDasharray="2 2"
            />
            <circle
              cx={toX(activeIdx)}
              cy={toY(series[activeIdx].cumulativePnl)}
              r="4"
              fill={strokeColor}
              stroke="#0F172A"
              strokeWidth="1.5"
            />
          </>
        )}
      </svg>

      {activeIdx !== null && (
        <div className="absolute top-2 left-3 bg-[#0F141D] border border-slate-700 rounded px-2.5 py-1 text-[11px] font-mono-data text-slate-200 pointer-events-none">
          Trade #{series[activeIdx].index} · {series[activeIdx].contractId === 'Start' ? 'Start' : `#${series[activeIdx].contractId}`} · Cum. {fmtSigned(series[activeIdx].cumulativePnl)}
        </div>
      )}
    </div>
  );
}

export function DailyPnlChart({
  data,
  height = 190,
}: {
  data: DailyPnlPoint[];
  height?: number;
}) {
  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center text-xs text-slate-500" style={{ height }}>
        No daily PnL data yet.
      </div>
    );
  }

  const maxAbs = Math.max(0.5, ...data.map((d) => Math.abs(d.netPnl)));
  const width = 560;
  const padL = 12;
  const padR = 12;
  const padT = 16;
  const padB = 26;
  const chartH = height - padT - padB;
  const zeroY = padT + chartH / 2;
  const slotW = (width - padL - padR) / data.length;
  const barW = Math.min(44, Math.max(8, slotW * 0.62));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full block" style={{ height }}>
      <line x1={padL} x2={width - padR} y1={zeroY} y2={zeroY} stroke="#334155" />
      {data.map((d, i) => {
        const cx = padL + slotW * i + slotW / 2;
        const barH = Math.max(2, (Math.abs(d.netPnl) / maxAbs) * (chartH / 2 - 4));
        const y = d.netPnl >= 0 ? zeroY - barH : zeroY;
        const fill = d.netPnl >= 0 ? '#10B981' : '#F43F5E';
        return (
          <g key={d.date}>
            <rect x={cx - barW / 2} y={y} width={barW} height={barH} rx="2" fill={fill} fillOpacity="0.85">
              <title>{`${d.date}: ${fmtSigned(d.netPnl)} (${d.trades} trades, ${d.wins}W/${d.losses}L)`}</title>
            </rect>
            <text x={cx} y={height - 8} textAnchor="middle" className="fill-slate-500 text-[10px] font-mono-data">
              {d.date.slice(5)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function WinLossDistributionChart({
  buckets,
  height = 190,
}: {
  buckets: DistributionBucket[];
  height?: number;
}) {
  const total = buckets.reduce((acc, b) => acc + b.count, 0);
  if (total === 0) {
    return (
      <div className="flex items-center justify-center text-xs text-slate-500" style={{ height }}>
        No closed trade distribution yet.
      </div>
    );
  }

  const maxCount = Math.max(1, ...buckets.map((b) => b.count));
  const width = 560;
  const padL = 12;
  const padR = 12;
  const padT = 18;
  const padB = 30;
  const chartH = height - padT - padB;
  const slotW = (width - padL - padR) / buckets.length;
  const barW = Math.min(48, Math.max(12, slotW * 0.65));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full block" style={{ height }}>
      <line x1={padL} x2={width - padR} y1={padT + chartH} y2={padT + chartH} stroke="#334155" />
      {buckets.map((b, i) => {
        const cx = padL + slotW * i + slotW / 2;
        const barH = b.count > 0 ? Math.max(3, (b.count / maxCount) * (chartH - 12)) : 0;
        const y = padT + chartH - barH;
        const isNeg = b.max <= 0;
        return (
          <g key={b.label}>
            <rect
              x={cx - barW / 2}
              y={y}
              width={barW}
              height={barH}
              rx="2"
              fill={isNeg ? '#F43F5E' : '#10B981'}
              fillOpacity="0.82"
            />
            <text x={cx} y={y - 5} textAnchor="middle" className="fill-slate-300 text-[10px] font-mono-data">
              {b.count}
            </text>
            <text x={cx} y={height - 10} textAnchor="middle" className="fill-slate-500 text-[9px] font-mono-data">
              {b.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function BarrierCorridorBar({
  spot,
  lowBarrier,
  highBarrier,
  bufferPct = 12,
}: {
  spot: number | null;
  lowBarrier: number | null;
  highBarrier: number | null;
  bufferPct?: number;
}) {
  if (
    spot === null ||
    lowBarrier === null ||
    highBarrier === null ||
    highBarrier <= lowBarrier
  ) {
    return (
      <div className="text-xs text-slate-500 py-2">
        Barrier corridor unavailable — awaiting valid Deriv barrier bounds.
      </div>
    );
  }

  const width = highBarrier - lowBarrier;
  const pct = Math.min(100, Math.max(0, ((spot - lowBarrier) / width) * 100));
  const buf = Math.min(35, Math.max(2, bufferPct / 2));
  const breached = spot >= highBarrier || spot <= lowBarrier;

  return (
    <div className="space-y-1.5">
      <div className="flex justify-between text-[11px] font-mono-data text-slate-400">
        <span>Low {fmtNum(lowBarrier, 4)}</span>
        <span className={breached ? 'text-rose-400 font-semibold' : 'text-slate-200'}>
          Spot {fmtNum(spot, 4)}
        </span>
        <span>High {fmtNum(highBarrier, 4)}</span>
      </div>
      <div className="relative h-3 rounded bg-slate-800/90 overflow-hidden border border-slate-700/80">
        <div
          className="absolute inset-y-0 left-0 bg-rose-500/25"
          style={{ width: `${buf}%` }}
        />
        <div
          className="absolute inset-y-0 right-0 bg-rose-500/25"
          style={{ width: `${buf}%` }}
        />
        <div
          className="absolute top-0 bottom-0 w-1 -ml-0.5 rounded-full bg-sky-400"
          style={{ left: `${pct}%` }}
        />
      </div>
      <div className="flex justify-between text-[10px] text-slate-500 font-mono-data">
        <span>Lower breach buffer</span>
        <span>{breached ? 'BREACHED' : `${pct.toFixed(1)}% across corridor`}</span>
        <span>Upper breach buffer</span>
      </div>
    </div>
  );
}
