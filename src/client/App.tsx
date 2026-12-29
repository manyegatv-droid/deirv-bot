import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Play,
  Pause,
  RotateCcw,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import type {
  BacktestSummary,
  EngineSnapshot,
  GrowthRate,
  LogEntry,
  ProposalPreviewResult,
  TradingMode,
} from '../shared/types';
import { PublicWebsite } from './components/PublicWebsite';
import { LearningPanel } from './components/LearningPanel';
import { ReportsPanel } from './components/ReportsPanel';
import { AccountPortal } from './components/AccountPortal';
import { AdminConsole } from './components/AdminConsole';
import {
  getWsUrl,
  probeBackendHealth,
  safeFetchJson,
  type BackendHealthProbe,
} from './config';

type TopView = 'terminal' | 'website' | 'account' | 'admin';
type TabKey = 'engine' | 'strategies' | 'learning' | 'reports' | 'risk' | 'backtest' | 'logs';

function formatNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

function directionColor(dir: string): string {
  if (dir === 'FAVORABLE') return 'text-emerald-400';
  if (dir === 'AVOID') return 'text-amber-400';
  if (dir === 'BLOCK') return 'text-rose-400';
  return 'text-slate-400';
}

export default function App() {
  const [view, setView] = useState<TopView>('terminal');
  const [activeTab, setActiveTab] = useState<TabKey>('engine');
  const [preselectedPlanId, setPreselectedPlanId] = useState<string | undefined>();

  // In-memory Bearer session ONLY (never persisted to localStorage)
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<'customer' | 'admin' | null>(null);

  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [btGrowthRate, setBtGrowthRate] = useState<GrowthRate>(0.01);
  const [btLoading, setBtLoading] = useState(false);
  const [btResult, setBtResult] = useState<BacktestSummary | null>(null);
  const [healthProbe, setHealthProbe] = useState<BackendHealthProbe | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [probeLoading, setProbeLoading] = useState(false);
  const [liveConfirmPhrase, setLiveConfirmPhrase] = useState('');
  const [liveRiskAck, setLiveRiskAck] = useState(false);
  const [proposalPreview, setProposalPreview] = useState<ProposalPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // In-memory ONLY temporary testing key for protected LIVE endpoints (never persisted to localStorage)
  const [liveTestKey, setLiveTestKey] = useState('');
  const wsRef = useRef<WebSocket | null>(null);

  const runHealthProbe = useCallback(async () => {
    setProbeLoading(true);
    try {
      const result = await probeBackendHealth();
      setHealthProbe(result);
    } finally {
      setProbeLoading(false);
    }
  }, []);

  const handleAuthChange = useCallback(
    (token: string | null, user: { role: 'customer' | 'admin' } | null) => {
      setAuthToken(token);
      setUserRole(user?.role ?? null);
    },
    []
  );

  useEffect(() => {
    let closedByCleanup = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      const ws = new WebSocket(getWsUrl());
      wsRef.current = ws;

      ws.onopen = () => setWsConnected(true);
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data) as { type: string; payload: EngineSnapshot };
          if (msg.type === 'snapshot' && msg.payload) {
            setSnapshot(msg.payload);
          }
        } catch {
          // Ignore malformed WS frames
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!closedByCleanup) {
          reconnectTimer = setTimeout(connect, 2000);
        }
      };
    };

    connect();

    safeFetchJson<EngineSnapshot>('/api/state').then((res) => {
      if (res.ok && res.data) setSnapshot(res.data);
      else if (res.error) setActionMsg(res.error);
    });
    runHealthProbe();

    return () => {
      closedByCleanup = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [runHealthProbe]);

  useEffect(() => {
    if (view !== 'terminal' || activeTab !== 'logs') return;
    let active = true;
    const loadLogs = () => {
      safeFetchJson<{ logs?: LogEntry[] }>('/api/logs?limit=120').then((res) => {
        if (active && res.ok && Array.isArray(res.data?.logs)) setLogs(res.data.logs);
      });
    };
    loadLogs();
    const id = setInterval(loadLogs, 2500);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [view, activeTab]);

  const sendPost = async (url: string, body?: Record<string, unknown>) => {
    setActionMsg(null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (liveTestKey.trim()) headers['X-Live-Test-Key'] = liveTestKey.trim();
    const res = await safeFetchJson<{ ok?: boolean; message?: string; error?: string }>(url, {
      method: 'POST',
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    setActionMsg(
      res.data?.message ||
        res.error ||
        (res.ok ? 'Action completed' : 'Action rejected')
    );
    return res;
  };

  const runProposalPreview = async (mode: TradingMode) => {
    setPreviewLoading(true);
    setActionMsg(null);
    setProposalPreview(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      if (liveTestKey.trim()) headers['X-Live-Test-Key'] = liveTestKey.trim();
      const res = await safeFetchJson<ProposalPreviewResult>('/api/account/proposal-preview', {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode }),
      });
      if (res.data) {
        setProposalPreview(res.data);
        if (!res.data.ok && res.data.error) setActionMsg(res.data.error);
      } else if (res.error) {
        setActionMsg(res.error);
      }
    } finally {
      setPreviewLoading(false);
    }
  };

  const runReplayBacktest = async () => {
    setBtLoading(true);
    setActionMsg(null);
    try {
      const res = await safeFetchJson<{
        ok?: boolean;
        summary?: BacktestSummary;
        error?: string;
      }>('/api/backtest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ growthRate: btGrowthRate, startingBalance: 1000 }),
      });
      if (res.ok && res.data?.ok && res.data.summary) {
        setBtResult(res.data.summary);
      } else {
        setActionMsg(res.error || res.data?.error || 'Backtest could not run');
      }
    } finally {
      setBtLoading(false);
    }
  };

  const chartSvg = useMemo(() => {
    const ticks = snapshot?.recentTicks ?? [];
    if (ticks.length < 2) return null;
    const width = 920;
    const height = 260;
    const padX = 16;
    const padY = 20;

    const prices = ticks.map((t) => t.quote);
    const highBarrier = snapshot?.openContract?.highBarrier ?? null;
    const lowBarrier = snapshot?.openContract?.lowBarrier ?? null;

    const allVals = [...prices];
    if (highBarrier !== null) allVals.push(highBarrier);
    if (lowBarrier !== null) allVals.push(lowBarrier);

    const minVal = Math.min(...allVals);
    const maxVal = Math.max(...allVals);
    const span = Math.max(maxVal - minVal, 1e-6);

    const toX = (i: number) => padX + (i / (ticks.length - 1)) * (width - padX * 2);
    const toY = (val: number) => padY + (1 - (val - minVal) / span) * (height - padY * 2);

    const pathD = prices
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p).toFixed(1)}`)
      .join(' ');

    const lastX = toX(prices.length - 1);
    const lastY = toY(prices[prices.length - 1]);

    return (
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-64 block">
        {[0.25, 0.5, 0.75].map((frac) => {
          const y = padY + frac * (height - padY * 2);
          const v = maxVal - frac * span;
          return (
            <g key={frac}>
              <line x1={padX} x2={width - padX} y1={y} y2={y} stroke="#1e293b" strokeDasharray="3 4" />
              <text x={width - padX - 4} y={y - 4} textAnchor="end" className="fill-slate-500 text-[10px] font-mono-data">
                {v.toFixed(2)}
              </text>
            </g>
          );
        })}

        {highBarrier !== null && lowBarrier !== null && (
          <>
            <line
              x1={padX}
              x2={width - padX}
              y1={toY(highBarrier)}
              y2={toY(highBarrier)}
              stroke="#d97706"
              strokeWidth="1.5"
              strokeDasharray="6 4"
            />
            <line
              x1={padX}
              x2={width - padX}
              y1={toY(lowBarrier)}
              y2={toY(lowBarrier)}
              stroke="#d97706"
              strokeWidth="1.5"
              strokeDasharray="6 4"
            />
          </>
        )}

        <path d={pathD} fill="none" stroke="#38bdf8" strokeWidth="2" />
        <circle cx={lastX} cy={lastY} r="3.5" fill="#38bdf8" />
      </svg>
    );
  }, [snapshot?.recentTicks, snapshot?.openContract]);

  const dataHealthy = snapshot?.dataQuality.isHealthy ?? false;
  const activeMode: TradingMode = snapshot?.activeMode ?? snapshot?.tradingMode ?? 'demo';
  const activeAccount = snapshot?.accounts?.[activeMode] ?? null;
  const ensemble = snapshot?.ensemble ?? null;
  const risk = activeAccount?.risk ?? snapshot?.risk ?? null;
  const activeOpenContract = activeAccount?.openContract ?? snapshot?.openContract ?? null;
  const activeExecution = activeAccount?.execution ?? snapshot?.execution ?? null;
  const activeStats = activeAccount?.stats ?? snapshot?.stats ?? null;
  const activeEarlySale = activeAccount?.lastEarlySale ?? snapshot?.lastEarlySale ?? null;
  const activeAutoEnabled = activeAccount?.automationEnabled ?? snapshot?.automationEnabled ?? false;
  const activeVerification =
    activeAccount?.verificationStatus ?? snapshot?.account.demoVerificationStatus ?? 'unverified';
  const activeAuthStatus =
    activeAccount?.authConnectionStatus ?? snapshot?.account.authConnectionStatus ?? 'disconnected';
  const activeAuthorized = activeAccount?.authorized ?? snapshot?.account.authorized ?? false;
  const activeLoginId = activeAccount?.loginId ?? snapshot?.account.loginId ?? null;
  const activeBalance = activeAccount?.balance ?? snapshot?.account.balance ?? 0;
  const activeCurrency = activeAccount?.currency ?? snapshot?.account.currency ?? 'USD';
  const liveAllowedByEnv = snapshot?.liveAllowedByEnv ?? false;
  const liveAccount = snapshot?.accounts?.live ?? null;
  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col">
      {/* Three-Zone Top Bar Contract */}
      <header className="border-b border-slate-800/80 px-6 py-4 flex items-center justify-between gap-8">
        <button
          onClick={() => setView('terminal')}
          className="font-display text-lg font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
        >
          APEX Accumulator
        </button>

        <nav className="flex items-center gap-6 text-sm font-medium">
          <button
            onClick={() => setView('terminal')}
            className={`whitespace-nowrap shrink-0 pb-1 border-b-2 transition-colors ${
              view === 'terminal'
                ? 'border-sky-400 text-slate-100'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            Trading Terminal
          </button>
          <span className="text-xs text-slate-400 whitespace-nowrap">
            Testing Phase · DEMO Unlocked · Accounts &amp; Admin Deferred
          </span>
        </nav>

        <button
          onClick={() =>
            sendPost('/api/emergency-stop', {
              mode: 'all',
              reason: 'Global emergency stop button pressed (DEMO + LIVE)',
            })
          }
          className="px-4 py-2 text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white rounded-md transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-2"
        >
          <ShieldAlert className="w-3.5 h-3.5" />
          Emergency Stop All
        </button>
      </header>

      <main className="max-w-[1360px] w-full mx-auto px-6 py-6 flex-1 space-y-6">
        {view === 'website' && (
          <PublicWebsite
            onOpenTerminal={() => setView('terminal')}
            onOpenAccount={(planId) => {
              setPreselectedPlanId(planId);
              setView('account');
            }}
          />
        )}

        {view === 'account' && (
          <AccountPortal
            authToken={authToken}
            onAuthChange={handleAuthChange}
            preselectedPlanId={preselectedPlanId}
          />
        )}

        {view === 'admin' && (
          <AdminConsole
            authToken={authToken}
            userRole={userRole}
            onAuthChange={(tok, role) => {
              setAuthToken(tok);
              setUserRole(role);
            }}
          />
        )}

        {view === 'terminal' && (
          <>
            {/* Live Telemetry & Controls Strip */}
            <section
              className={`flex flex-wrap items-center justify-between gap-4 border rounded-md px-4 py-3 text-xs text-slate-400 ${
                activeMode === 'live'
                  ? 'border-rose-500/40 bg-rose-950/15'
                  : 'border-slate-800/80 bg-[#0B0F17]'
              }`}
            >
              <div className="flex flex-wrap items-center gap-3">
                {/* Explicit DEMO / LIVE Account Selector */}
                <div className="inline-flex items-center rounded-md border border-slate-700 bg-[#111827] p-0.5">
                  <button
                    onClick={() => sendPost('/api/mode', { mode: 'demo' })}
                    className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors whitespace-nowrap ${
                      activeMode === 'demo'
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    DEMO
                  </button>
                  <button
                    onClick={() => sendPost('/api/mode', { mode: 'live' })}
                    className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors whitespace-nowrap ${
                      activeMode === 'live'
                        ? 'bg-rose-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    LIVE
                  </button>
                </div>

                <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      snapshot?.connection.status === 'connected' && wsConnected
                        ? 'bg-emerald-500'
                        : snapshot?.connection.status === 'reconnecting'
                          ? 'bg-amber-500'
                          : 'bg-rose-500'
                    }`}
                  />
                  Feed: {snapshot?.connection.status === 'connected' ? 'Live' : snapshot?.connection.status || 'Connecting'}
                </span>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      activeAuthStatus === 'connected' && activeAuthorized
                        ? activeMode === 'live'
                          ? 'bg-amber-400'
                          : 'bg-emerald-500'
                        : activeAuthStatus === 'reconnecting'
                          ? 'bg-amber-500'
                          : 'bg-slate-500'
                    }`}
                  />
                  {modeLabel} Socket: {activeAuthStatus}
                </span>
                <span aria-hidden="true">·</span>
                <span
                  className={`font-semibold font-mono-data ${
                    activeVerification === 'verified_demo'
                      ? 'text-emerald-400'
                      : activeVerification === 'verified_live'
                        ? 'text-amber-300'
                        : activeVerification === 'rejected_live' ||
                            activeVerification === 'rejected_wrong_type' ||
                            activeVerification === 'failed'
                          ? 'text-rose-400'
                          : 'text-amber-300'
                  }`}
                >
                  {activeVerification === 'verified_demo'
                    ? `DEMO: ${activeLoginId}`
                    : activeVerification === 'verified_live'
                      ? `LIVE: ${activeLoginId}${activeAccount?.liveAuthorized ? ' (AUTHORIZED)' : ' (LOCKED)'}`
                      : activeVerification === 'rejected_live'
                        ? 'REAL Account Blocked in DEMO'
                        : activeVerification === 'rejected_wrong_type'
                          ? 'DEMO Account Blocked in LIVE'
                          : activeVerification === 'disabled_by_policy'
                            ? 'LIVE Disabled by Policy'
                            : activeVerification === 'no_token'
                              ? `${modeLabel} Token Not Set`
                              : activeVerification === 'verifying'
                                ? `Verifying ${modeLabel}...`
                                : activeVerification === 'failed'
                                  ? `${modeLabel} Verify Failed`
                                  : `${modeLabel} Unverified`}
                </span>
                <span aria-hidden="true">·</span>
                <span className={dataHealthy ? 'text-emerald-400' : 'text-amber-400'}>
                  {dataHealthy ? 'Data Healthy' : snapshot?.dataQuality.reasons[0] || 'Initializing'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Market symbol"
                  value={snapshot?.symbol || 'R_100'}
                  onChange={(e) => sendPost('/api/symbol', { symbol: e.target.value })}
                  className="bg-[#111827] border border-slate-700 rounded-md px-3 py-1.5 text-xs text-slate-100 font-mono-data focus:outline-none focus:border-sky-400"
                >
                  {(snapshot?.enabledSymbols || ['R_10', 'R_25', 'R_50', 'R_75', 'R_100', '1HZ10V']).map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>

                <button
                  onClick={() => sendPost('/api/account/verify', { mode: activeMode })}
                  className="px-3 py-1.5 rounded-md text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 whitespace-nowrap shrink-0"
                >
                  Verify {modeLabel}
                </button>

                <button
                  onClick={() => sendPost('/api/account/reconcile', { mode: activeMode })}
                  className="px-3 py-1.5 rounded-md text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 whitespace-nowrap shrink-0"
                >
                  Reconcile
                </button>

                <button
                  onClick={() => runProposalPreview(activeMode)}
                  disabled={previewLoading}
                  className="px-3 py-1.5 rounded-md text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 border border-slate-700 whitespace-nowrap shrink-0"
                >
                  {previewLoading ? 'Checking...' : 'Preview Quote'}
                </button>

                <button
                  onClick={() =>
                    sendPost('/api/automation', {
                      mode: activeMode,
                      enabled: !activeAutoEnabled,
                    })
                  }
                  className={`px-3 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                    activeAutoEnabled
                      ? 'bg-amber-600/20 text-amber-300 border border-amber-500/40 hover:bg-amber-600/30'
                      : activeMode === 'live'
                        ? 'bg-rose-600 hover:bg-rose-500 text-white'
                        : 'bg-sky-600 hover:bg-sky-500 text-white'
                  }`}
                >
                  {activeAutoEnabled ? (
                    <>
                      <Pause className="w-3.5 h-3.5" />
                      {modeLabel} Auto ON
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      Start {modeLabel}
                    </>
                  )}
                </button>

                <button
                  onClick={() => {
                    setShowDiagnostics((v) => !v);
                    runHealthProbe();
                  }}
                  className="px-3 py-1.5 rounded-md text-xs font-medium bg-[#111827] hover:bg-slate-800 text-slate-300 border border-slate-700 whitespace-nowrap shrink-0"
                >
                  Diagnostics
                </button>

                {risk?.emergencyShutdown && (
                  <button
                    onClick={() => sendPost('/api/manual-restart', { mode: activeMode })}
                    className="px-3 py-1.5 rounded-md text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Restart {modeLabel}
                  </button>
                )}
              </div>
            </section>

            {/* LIVE Authorization & Read-Only Proposal Verification Panel */}
            {activeMode === 'live' && (
              <section className="bg-rose-950/20 border border-rose-500/40 rounded-md p-4 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="font-display text-sm font-semibold text-rose-200 flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 text-rose-400" />
                      LIVE Real-Money Safety Gate
                    </div>
                    <p className="text-slate-300 mt-0.5">
                      Backend policy (ALLOW_LIVE_TRADING):{' '}
                      <strong className={liveAllowedByEnv ? 'text-amber-300' : 'text-rose-400'}>
                        {liveAllowedByEnv ? 'ENABLED' : 'DISABLED (locked server-side)'}
                      </strong>{' '}
                      · Real Account:{' '}
                      <strong className="font-mono-data text-slate-100">
                        {liveAccount?.loginId || 'Unverified'}
                      </strong>{' '}
                      · Authorization:{' '}
                      <strong className={liveAccount?.liveAuthorized ? 'text-amber-300' : 'text-slate-400'}>
                        {liveAccount?.liveAuthorized ? 'GRANTED' : 'LOCKED'}
                      </strong>
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => sendPost('/api/account/verify', { mode: 'live' })}
                      className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700"
                    >
                      Verify Real Account
                    </button>
                    <button
                      onClick={() => runProposalPreview('live')}
                      disabled={previewLoading}
                      className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 border border-slate-700"
                    >
                      {previewLoading ? 'Checking...' : 'Preview Proposal (Read-Only)'}
                    </button>
                    <button
                      onClick={() =>
                        sendPost('/api/emergency-stop', {
                          mode: 'live',
                          reason: 'Targeted LIVE emergency stop pressed',
                        })
                      }
                      className="px-3 py-1.5 rounded bg-rose-700 hover:bg-rose-600 text-white font-semibold"
                    >
                      Stop LIVE Only
                    </button>
                  </div>
                </div>

                {proposalPreview && proposalPreview.mode === 'live' && (
                  <div className="bg-[#0B0F17] border border-slate-800 rounded px-3 py-2 font-mono-data text-[11px] text-slate-300">
                    {proposalPreview.ok ? (
                      <span>
                        Read-only quote OK (no order placed) · Proposal: {proposalPreview.proposalId} · Spot:{' '}
                        {formatNum(proposalPreview.spot)} · Barriers: {formatNum(proposalPreview.lowBarrier)} /{' '}
                        {formatNum(proposalPreview.highBarrier)} · Ask: {formatNum(proposalPreview.askPrice)}{' '}
                        {proposalPreview.currency}
                      </span>
                    ) : (
                      <span className="text-amber-300">Preview blocked: {proposalPreview.error}</span>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-rose-500/20">
                  <input
                    type="password"
                    autoComplete="off"
                    value={liveTestKey}
                    onChange={(e) => setLiveTestKey(e.target.value)}
                    placeholder="Backend LIVE_TEST_KEY (in-memory only)"
                    className="bg-[#0B0F17] border border-slate-700 rounded px-3 py-1.5 text-xs font-mono-data text-slate-100 w-72 focus:outline-none focus:border-rose-400"
                  />
                  <span className="text-[11px] text-slate-400">
                    Sent only as X-Live-Test-Key header. Never stored or exposed in the bundle.
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-rose-500/20">
                  <label className="inline-flex items-center gap-2 text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={liveRiskAck}
                      onChange={(e) => setLiveRiskAck(e.target.checked)}
                      className="accent-rose-500"
                    />
                    I understand real money is at risk and limits are 0.25% stake / 1% daily / 3% weekly.
                  </label>
                  <input
                    type="text"
                    value={liveConfirmPhrase}
                    onChange={(e) => setLiveConfirmPhrase(e.target.value)}
                    placeholder="Type ENABLE LIVE TRADING"
                    className="bg-[#0B0F17] border border-slate-700 rounded px-3 py-1.5 text-xs font-mono-data text-slate-100 w-56 focus:outline-none focus:border-rose-400"
                  />
                  {!liveAccount?.liveAuthorized ? (
                    <button
                      onClick={async () => {
                        const res = await sendPost('/api/live/authorize', {
                          acknowledgedRisk: liveRiskAck,
                          confirmationText: liveConfirmPhrase,
                        });
                        if (res.ok) setLiveConfirmPhrase('');
                      }}
                      disabled={!liveAllowedByEnv || !liveRiskAck || liveConfirmPhrase.trim() !== 'ENABLE LIVE TRADING'}
                      className="px-3 py-1.5 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-40 text-white font-semibold"
                    >
                      Authorize LIVE
                    </button>
                  ) : (
                    <button
                      onClick={() => sendPost('/api/live/revoke')}
                      className="px-3 py-1.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-semibold"
                    >
                      Revoke LIVE
                    </button>
                  )}
                </div>
              </section>
            )}

            {(showDiagnostics || (healthProbe && !healthProbe.ok)) && (
              <section className="bg-[#111827] border border-slate-800 rounded-md p-4 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-medium text-slate-100">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        healthProbe?.ok ? 'bg-emerald-500' : 'bg-rose-500'
                      }`}
                    />
                    <span>
                      Backend Connection Diagnostics ({healthProbe?.ok ? 'Healthy JSON' : 'Unreachable / Invalid Response'})
                    </span>
                  </div>
                  <button
                    onClick={runHealthProbe}
                    disabled={probeLoading}
                    className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 rounded border border-slate-700"
                  >
                    {probeLoading ? 'Checking...' : 'Test Backend'}
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2 font-mono-data text-[11px] text-slate-300">
                  <div className="bg-[#0B0F17] border border-slate-800 rounded px-3 py-2">
                    <div className="text-slate-500 font-sans">VITE_API_BASE_URL</div>
                    <div className="truncate mt-0.5">{healthProbe?.apiBaseUrl || '(unset — same origin)'}</div>
                  </div>
                  <div className="bg-[#0B0F17] border border-slate-800 rounded px-3 py-2">
                    <div className="text-slate-500 font-sans">Health Endpoint</div>
                    <div className="truncate mt-0.5">
                      {healthProbe?.targetUrl || '/api/health'} · HTTP {healthProbe?.status || '—'} · {healthProbe?.latencyMs ?? 0}ms
                    </div>
                  </div>
                  <div className="bg-[#0B0F17] border border-slate-800 rounded px-3 py-2">
                    <div className="text-slate-500 font-sans">WebSocket Target</div>
                    <div className="truncate mt-0.5">{healthProbe?.wsUrl || getWsUrl()}</div>
                  </div>
                </div>
                {healthProbe?.error && (
                  <div className="text-amber-300 bg-amber-950/20 border border-amber-500/30 rounded px-3 py-2">
                    {healthProbe.error}
                  </div>
                )}
              </section>
            )}

            {activeMode === 'demo' && proposalPreview && proposalPreview.mode === 'demo' && (
              <div className="bg-[#111827] border border-slate-800 rounded-md px-4 py-2.5 font-mono-data text-xs text-slate-300">
                {proposalPreview.ok ? (
                  <span>
                    DEMO Read-only quote OK (no order placed) · Proposal: {proposalPreview.proposalId} · Spot:{' '}
                    {formatNum(proposalPreview.spot)} · Barriers: {formatNum(proposalPreview.lowBarrier)} /{' '}
                    {formatNum(proposalPreview.highBarrier)} · Ask: {formatNum(proposalPreview.askPrice)}{' '}
                    {proposalPreview.currency}
                  </span>
                ) : (
                  <span className="text-amber-300">DEMO Preview blocked: {proposalPreview.error}</span>
                )}
              </div>
            )}

            {/* Terminal Sub-navigation */}
            <div className="flex flex-wrap items-center gap-1 p-1 bg-[#111827] border border-slate-800 rounded-md w-fit text-xs">
              {(
                [
                  ['engine', 'Live Engine'],
                  ['strategies', '12 Strategies'],
                  ['learning', 'AI Learning'],
                  ['reports', 'Journal & CSV'],
                  ['risk', 'Risk Gates'],
                  ['backtest', 'Backtest'],
                  ['logs', 'Logs'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setActiveTab(key)}
                  className={`px-3 py-1.5 rounded font-medium whitespace-nowrap transition-colors ${
                    activeTab === key
                      ? 'bg-slate-800 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {actionMsg && (
              <div className="bg-[#111827] border border-slate-700 rounded-md px-4 py-2.5 text-xs text-slate-200 flex items-center justify-between">
                <span>{actionMsg}</span>
                <button onClick={() => setActionMsg(null)} className="text-slate-400 hover:text-slate-200">
                  Dismiss
                </button>
              </div>
            )}

            {risk?.executionUncertain && (
              <div className="bg-amber-950/50 border border-amber-600/60 rounded-md px-4 py-3 text-sm text-amber-200 flex items-center justify-between gap-3">
                <span className="flex items-center gap-3">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
                  Execution uncertainty halt: {risk.uncertaintyReason || 'API response was ambiguous'}. Trading paused until reconciliation completes.
                </span>
                <button
                  onClick={() => sendPost('/api/account/reconcile', { mode: activeMode })}
                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white rounded text-xs font-medium whitespace-nowrap"
                >
                  Reconcile {modeLabel}
                </button>
              </div>
            )}

            {risk?.emergencyShutdown && (
              <div className="bg-rose-950/50 border border-rose-700/60 rounded-md px-4 py-3 text-sm text-rose-200 flex items-center gap-3">
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
                <span>
                  Emergency shutdown active: {risk.shutdownReason || 'Operator halt'}. Automated entries locked until manual restart is cleared.
                </span>
              </div>
            )}

            {activeTab === 'engine' && (
              <div className="space-y-6">
                <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
                    <div className="text-xs text-slate-400">Latest Spot ({snapshot?.symbol || '—'})</div>
                    <div className="text-2xl font-mono-data font-semibold mt-1 text-slate-100">
                      {formatNum(snapshot?.latestTick?.quote, 2)}
                    </div>
                    <div className="text-xs text-slate-500 mt-1 font-mono-data">
                      {snapshot?.dataQuality.tickCount ?? 0} ticks · {formatNum(snapshot?.dataQuality.tickRatePerMin, 0)}/min
                    </div>
                  </div>

                  <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
                    <div className="text-xs text-slate-400">Ensemble Agreement Score</div>
                    <div
                      className={`text-2xl font-mono-data font-semibold mt-1 ${
                        ensemble && ensemble.score >= ensemble.minRequiredScore
                          ? 'text-emerald-400'
                          : 'text-slate-100'
                      }`}
                    >
                      {ensemble ? `${ensemble.score.toFixed(1)} / 100` : '—'}
                    </div>
                    <div className="text-xs text-slate-500 mt-1">
                      Min {ensemble?.minRequiredScore ?? 80} · Not profit probability
                    </div>
                  </div>

                  <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
                    <div className="text-xs text-slate-400">Daily / Weekly PnL</div>
                    <div className="text-2xl font-mono-data font-semibold mt-1 text-slate-100">
                      {formatNum(risk?.dailyPnlPct, 2)}%
                    </div>
                    <div className="text-xs text-slate-500 mt-1 font-mono-data">
                      Week: {formatNum(risk?.weeklyPnlPct, 2)}% · Max DD: {formatNum(activeStats?.maxDrawdownPct, 2)}%
                    </div>
                  </div>

                  <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
                    <div className="text-xs text-slate-400">
                      {modeLabel} Balance {activeLoginId ? `(${activeLoginId})` : ''}
                    </div>
                    <div className="text-2xl font-mono-data font-semibold mt-1 text-slate-100">
                      {activeAuthorized
                        ? `${formatNum(activeBalance, 2)} ${activeCurrency}`
                        : 'Read-Only'}
                    </div>
                    <div className="text-xs text-slate-500 mt-1 font-mono-data">
                      Win rate: {activeStats?.winRatePct ?? 0}% ({activeStats?.wins ?? 0}/{activeStats?.totalTrades ?? 0})
                    </div>
                  </div>
                </section>

                <section className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
                  <div className="lg:col-span-2 bg-[#111827] border border-slate-800 rounded-md p-5 flex flex-col">
                    <div className="flex items-center justify-between mb-3">
                      <h2 className="font-display text-sm font-semibold text-slate-100 flex items-center gap-2">
                        <Activity className="w-4 h-4 text-sky-400" />
                        Live Tick Stream & Barriers — {snapshot?.symbol || 'R_100'}
                      </h2>
                      <span className="text-xs text-slate-400 font-mono-data capitalize">
                        {ensemble ? ensemble.regime.replaceAll('_', ' ') : 'Analyzing'} ·{' '}
                        {snapshot?.latestTick ? formatTime(snapshot.latestTick.epoch * 1000) : 'Waiting'}
                      </span>
                    </div>
                    <div className="flex-1 flex items-center justify-center">
                      {chartSvg || (
                        <div className="text-xs text-slate-500 py-16">
                          Waiting for live Deriv WebSocket ticks...
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="bg-[#111827] border border-slate-800 rounded-md p-5 flex flex-col justify-between gap-4">
                    <div>
                      <h2 className="font-display text-sm font-semibold text-slate-100 mb-3">
                        Active Accumulator Contract
                      </h2>
                      {activeOpenContract ? (
                        <div className="space-y-2.5 text-xs font-mono-data">
                          <div className="flex justify-between">
                            <span className="text-slate-400">Contract ID ({modeLabel})</span>
                            <span>#{activeOpenContract.contractId}</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Stake / Growth</span>
                            <span>
                              {formatNum(activeOpenContract.buyPrice)} {activeOpenContract.currency} · {(activeOpenContract.growthRate * 100).toFixed(0)}%
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Current Sale Value</span>
                            <span>
                              {activeOpenContract.bidPrice !== null
                                ? `${formatNum(activeOpenContract.bidPrice)} ${activeOpenContract.currency}`
                                : '—'}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Current PnL</span>
                            <span className={activeOpenContract.profit >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                              {activeOpenContract.profit >= 0 ? '+' : ''}
                              {formatNum(activeOpenContract.profit)} ({formatNum(activeOpenContract.profitPct, 1)}%)
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Ticks / Sellable</span>
                            <span>
                              {activeOpenContract.tickPassed} · {activeOpenContract.isValidToSell ? 'Yes' : 'No'}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">High / Low Barrier</span>
                            <span>{formatNum(activeOpenContract.highBarrier)} / {formatNum(activeOpenContract.lowBarrier)}</span>
                          </div>
                          {activeOpenContract.lastSellError && (
                            <div className="text-amber-300 font-sans border border-amber-500/30 bg-amber-950/20 rounded px-2.5 py-1.5">
                              Last sell error: {activeOpenContract.lastSellError}
                            </div>
                          )}
                          {activeEarlySale && (
                            <div className="pt-2 border-t border-slate-800 text-slate-300 font-sans">
                              Exit Engine: <strong className="text-sky-300">{activeEarlySale.action}</strong>
                              <div className="text-slate-400 mt-1">{activeEarlySale.reasons[0]}</div>
                            </div>
                          )}
                          <button
                            onClick={() => sendPost('/api/sell-now', { mode: activeMode })}
                            className="w-full mt-2 px-3 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-md text-xs font-medium font-sans"
                          >
                            Request Early Sell ({modeLabel})
                          </button>
                        </div>
                      ) : (
                        <div className="text-xs text-slate-400 space-y-2.5">
                          <p>No open {modeLabel} Accumulator contract.</p>
                          <div className="border border-slate-800 bg-slate-900/50 rounded-md p-3 space-y-1">
                            <div className="flex justify-between text-[11px]">
                              <span className="text-slate-400">Execution Stage ({modeLabel})</span>
                              <span className="text-sky-300 font-mono-data uppercase">
                                {activeExecution?.stage.replaceAll('_', ' ') || 'idle'}
                              </span>
                            </div>
                            <p className="text-slate-300 leading-relaxed">
                              {activeExecution?.message || 'Awaiting market evaluation'}
                            </p>
                            {activeExecution?.proposalId && (
                              <div className="text-[11px] text-slate-500 font-mono-data">
                                Proposal: {activeExecution.proposalId} · Growth:{' '}
                                {activeExecution.growthRate ? `${(activeExecution.growthRate * 100).toFixed(0)}%` : '—'}
                              </div>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-500">
                            Supported rates: {(snapshot?.supportedGrowthRates ?? []).map((r) => `${(r * 100).toFixed(0)}%`).join(', ') || 'Checking'} · Consec. losses: {risk?.consecutiveLosses ?? 0}/2
                          </p>
                        </div>
                      )}
                    </div>
                    <div className="pt-3 border-t border-slate-800 text-[11px] text-slate-500 leading-relaxed">
                      {risk?.maxStakeBudgetRiskNote}
                    </div>
                  </div>
                </section>

                {ensemble && (
                  <section className="bg-[#111827] border border-slate-800 rounded-md p-5">
                    <div className="flex items-center justify-between mb-4">
                      <h2 className="font-display text-sm font-semibold text-slate-100">
                        Weighted Ensemble Breakdown
                      </h2>
                      <span className="text-xs text-slate-400">
                        {ensemble.agreeingStrategies.length} of 12 favorable
                      </span>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                      {(
                        [
                          ['barrier_safety', 'Barrier Safety'],
                          ['volatility_suitability', 'Volatility Suitability'],
                          ['momentum_tick_pressure', 'Momentum & Tick Pressure'],
                          ['mtf_alignment', 'MTF Alignment'],
                          ['market_structure', 'Market Structure'],
                          ['breakout_pullback', 'Breakout / Pullback'],
                          ['reversal_exhaustion', 'Reversal / Exhaustion'],
                        ] as const
                      ).map(([key, label]) => {
                        const score = ensemble.componentScores[key];
                        const weight = ensemble.weights[key];
                        return (
                          <div key={key} className="space-y-1.5">
                            <div className="flex justify-between">
                              <span className="text-slate-300">{label}</span>
                              <span className="font-mono-data text-slate-400">
                                {score.toFixed(0)} · {weight}%
                              </span>
                            </div>
                            <div className="h-1.5 bg-slate-800 rounded-full overflow-hidden">
                              <div
                                className={`h-full ${score >= 75 ? 'bg-emerald-500' : score >= 50 ? 'bg-amber-500' : 'bg-rose-500'}`}
                                style={{ width: `${Math.min(100, Math.max(0, score))}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}
              </div>
            )}

            {activeTab === 'strategies' && (
              <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
                  <h2 className="font-display text-sm font-semibold text-slate-100">
                    12 Independent Strategy Modules
                  </h2>
                  <span className="text-xs text-slate-400">No strategy may open a trade independently</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40">
                      <tr>
                        <th className="py-3 px-4 font-medium">Strategy</th>
                        <th className="py-3 px-4 font-medium">Category</th>
                        <th className="py-3 px-4 font-medium">Signal</th>
                        <th className="py-3 px-4 font-medium text-right">Confidence</th>
                        <th className="py-3 px-4 font-medium">Evidence / Rejection Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {(ensemble?.strategies ?? []).map((s) => (
                        <tr key={s.id} className="hover:bg-slate-800/30">
                          <td className="py-3 px-4 text-slate-100 font-medium whitespace-nowrap">{s.name}</td>
                          <td className="py-3 px-4 text-slate-400 whitespace-nowrap">{s.category.replaceAll('_', ' ')}</td>
                          <td className={`py-3 px-4 font-semibold whitespace-nowrap ${directionColor(s.direction)}`}>{s.direction}</td>
                          <td className="py-3 px-4 text-right font-mono-data text-slate-200">{s.confidence}</td>
                          <td className="py-3 px-4 text-slate-300">
                            {s.rejectionReason ? <span className="text-amber-300">{s.rejectionReason}</span> : s.evidence[0] || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {activeTab === 'learning' && <LearningPanel authToken={authToken} mode={activeMode} />}
            {activeTab === 'reports' && <ReportsPanel mode={activeMode} />}

            {activeTab === 'risk' && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-3">
                  <h2 className="font-display text-sm font-semibold text-slate-100">Conservative Risk Limits</h2>
                  <div className="divide-y divide-slate-800 text-xs font-mono-data">
                    <div className="py-2.5 flex justify-between">
                      <span className="text-slate-400 font-sans">Trading Allowed</span>
                      <span className={risk?.tradingAllowed ? 'text-emerald-400' : 'text-amber-400'}>
                        {risk?.tradingAllowed ? 'Yes' : 'Blocked'}
                      </span>
                    </div>
                    <div className="py-2.5 flex justify-between">
                      <span className="text-slate-400 font-sans">Open Contracts</span>
                      <span>{risk?.openContractsCount ?? 0} / 1</span>
                    </div>
                    <div className="py-2.5 flex justify-between">
                      <span className="text-slate-400 font-sans">Stake Target</span>
                      <span>0.25% ({formatNum(risk?.plannedStake)} {risk?.currency})</span>
                    </div>
                    <div className="py-2.5 flex justify-between">
                      <span className="text-slate-400 font-sans">Consecutive Losses</span>
                      <span>{risk?.consecutiveLosses ?? 0} / 2</span>
                    </div>
                    <div className="py-2.5 flex justify-between">
                      <span className="text-slate-400 font-sans">Daily / Weekly Loss Limit</span>
                      <span>-1.00% / -3.00%</span>
                    </div>
                    <div className="py-2.5 flex justify-between">
                      <span className="text-slate-400 font-sans">Martingale / Loss Chasing</span>
                      <span className="text-emerald-400">Hard Disabled</span>
                    </div>
                  </div>
                </section>
                <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-3">
                  <h2 className="font-display text-sm font-semibold text-slate-100">Active Safety Gates</h2>
                  {risk && risk.activeBlocks.length > 0 ? (
                    <ul className="space-y-2 text-xs text-amber-300">
                      {risk.activeBlocks.map((b, i) => (
                        <li key={i} className="border border-amber-500/30 bg-amber-950/20 rounded-md px-3 py-2">
                          {b}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-emerald-400">No active risk blocks.</p>
                  )}
                </section>
              </div>
            )}

            {activeTab === 'backtest' && (
              <div className="space-y-6">
                <section className="bg-[#111827] border border-slate-800 rounded-md p-5 flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <h2 className="font-display text-sm font-semibold text-slate-100 flex items-center gap-2">
                      <TrendingUp className="w-4 h-4 text-sky-400" />
                      Historical Tick Replay ({snapshot?.symbol || 'R_100'})
                    </h2>
                    <p className="text-xs text-slate-400 mt-1">
                      Replays {snapshot?.dataQuality.tickCount ?? 0} real buffered Deriv ticks using approximated barriers.
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <select
                      value={btGrowthRate}
                      onChange={(e) => setBtGrowthRate(Number(e.target.value) as GrowthRate)}
                      className="bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-xs font-mono-data"
                    >
                      {[0.01, 0.02, 0.03, 0.04, 0.05].map((gr) => (
                        <option key={gr} value={gr}>
                          {(gr * 100).toFixed(0)}% Growth
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={runReplayBacktest}
                      disabled={btLoading}
                      className="px-4 py-2 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white rounded-md text-xs font-medium"
                    >
                      {btLoading ? 'Running...' : 'Run Tick Replay'}
                    </button>
                  </div>
                </section>

                {btResult && (
                  <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-4">
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs font-mono-data">
                      <div>
                        <div className="text-slate-400 font-sans">Simulated Trades</div>
                        <div className="text-lg text-slate-100 mt-0.5">{btResult.tradesSimulated}</div>
                      </div>
                      <div>
                        <div className="text-slate-400 font-sans">Wins / Losses</div>
                        <div className="text-lg text-slate-100 mt-0.5">
                          {btResult.wins} / {btResult.losses} ({btResult.winRatePct}%)
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-400 font-sans">Net PnL</div>
                        <div className={`text-lg mt-0.5 ${btResult.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {btResult.netPnl >= 0 ? '+' : ''}
                          {btResult.netPnl.toFixed(2)} ({btResult.netPnlPct}%)
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-400 font-sans">Max Drawdown</div>
                        <div className="text-lg text-slate-100 mt-0.5">{btResult.maxDrawdownPct}%</div>
                      </div>
                    </div>
                    <p className="text-xs text-slate-500 border-t border-slate-800 pt-3">{btResult.disclaimer}</p>
                  </section>
                )}
              </div>
            )}

            {activeTab === 'logs' && (
              <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-800">
                  <h2 className="font-display text-sm font-semibold text-slate-100">Engine, API & Risk Event Log</h2>
                </div>
                <div className="overflow-x-auto max-h-[520px]">
                  <table className="w-full text-left text-xs font-mono-data">
                    <thead className="border-b border-slate-800 text-slate-400 bg-slate-900/40">
                      <tr>
                        <th className="py-2.5 px-4 font-sans font-medium">Time</th>
                        <th className="py-2.5 px-4 font-sans font-medium">Level</th>
                        <th className="py-2.5 px-4 font-sans font-medium">Category</th>
                        <th className="py-2.5 px-4 font-sans font-medium">Message</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {logs.map((l) => (
                        <tr key={l.id}>
                          <td className="py-2 px-4 text-slate-500 whitespace-nowrap">{formatTime(l.timestamp)}</td>
                          <td className={`py-2 px-4 whitespace-nowrap ${l.level === 'error' ? 'text-rose-400' : l.level === 'warn' ? 'text-amber-400' : 'text-slate-400'}`}>
                            {l.level}
                          </td>
                          <td className="py-2 px-4 text-slate-300 whitespace-nowrap">{l.category}</td>
                          <td className="py-2 px-4 text-slate-200 font-sans">{l.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
