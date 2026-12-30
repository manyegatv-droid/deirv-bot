import type { ContractLifecycleState, TradeRecord } from '../../../shared/types';

export function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

export function fmtSigned(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(digits)}`;
}

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}%`;
}

export function fmtTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

export function fmtDateTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  return `${d.toISOString().slice(5, 10)} ${d.toLocaleTimeString([], { hour12: false })}`;
}

export function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

export function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(1)} ms`;
}

export function lifecycleLabel(state: ContractLifecycleState | undefined, awaitingReconciliation?: boolean): string {
  if (awaitingReconciliation) return 'AWAITING RECONCILIATION';
  if (!state) return 'ACTIVE';
  return state.replaceAll('_', ' ');
}

export function saleProceeds(trade: TradeRecord): number | null {
  if (trade.outcome === 'open' || trade.profit === null) return null;
  return Math.round((trade.stake + trade.profit) * 100) / 100;
}

export function pnlTextClass(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return 'text-slate-300';
  return v > 0 ? 'text-emerald-400' : 'text-rose-400';
}
