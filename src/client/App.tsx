import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Brain,
  History,
  LayoutDashboard,
  Layers,
  Menu,
  Pause,
  Play,
  RotateCcw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  X,
} from 'lucide-react';
import type {
  AnalyticsBundle,
  BacktestSummary,
  EngineSnapshot,
  GrowthRate,
  LogEntry,
  ProposalPreviewResult,
  TradingMode,
} from '../shared/types';
import { PublicWebsite } from './components/PublicWebsite';
import { AccountPortal } from './components/AccountPortal';
import { AdminConsole } from './components/AdminConsole';
import { ContractActivityPanel } from './components/ContractActivityPanel';
import { OverviewPage } from './components/workstation/OverviewPage';
import { TradePositionsPage } from './components/workstation/TradePositionsPage';
import { TradeHistoryPage } from './components/workstation/TradeHistoryPage';
import { StrategyIntelligencePage } from './components/workstation/StrategyIntelligencePage';
import { PerformanceAnalyticsPage } from './components/workstation/PerformanceAnalyticsPage';
import { RiskCentrePage } from './components/workstation/RiskCentrePage';
import { StakeControlCard } from './components/workstation/StakeControlCard';
import { LiveControlPanel } from './components/workstation/LiveControlPanel';
import { fmtNum, fmtTime } from './components/workstation/format';
import {
  getWsUrl,
  probeBackendHealth,
  safeFetchJson,
  type BackendHealthProbe,
} from './config';

type TopView = 'terminal' | 'website' | 'account' | 'admin';
type NavKey =
  | 'overview'
  | 'positions'
  | 'history'
  | 'intelligence'
  | 'analytics'
  | 'execution'
  | 'risk'
  | 'settings';

const NAV_ITEMS: Array<{ key: NavKey; label: string; icon: typeof LayoutDashboard }> = [
  { key: 'overview', label: 'Overview', icon: LayoutDashboard },
  { key: 'positions', label: 'Trade Positions', icon: Layers },
  { key: 'history', label: 'Trade History', icon: History },
  { key: 'intelligence', label: 'Strategy Intelligence', icon: Brain },
  { key: 'analytics', label: 'Performance Analytics', icon: BarChart3 },
  { key: 'execution', label: 'Execution Monitor', icon: Activity },
  { key: 'risk', label: 'Risk Centre', icon: ShieldCheck },
  { key: 'settings', label: 'Settings', icon: Settings },
];

export default function App() {
  const [view, setView] = useState<TopView>('terminal');
  const [nav, setNav] = useState<NavKey>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [preselectedPlanId, setPreselectedPlanId] = useState<string | undefined>();

  // In-memory Bearer session ONLY (never persisted to localStorage)
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<'customer' | 'admin' | null>(null);

  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsBundle | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [btGrowthRate, setBtGrowthRate] = useState<GrowthRate>(0.01);
  const [btLoading, setBtLoading] = useState(false);
  const [btResult, setBtResult] = useState<BacktestSummary | null>(null);
  const [healthProbe, setHealthProbe] = useState<BackendHealthProbe | null>(null);
  const [probeLoading, setProbeLoading] = useState(false);
  const [liveConfirmPhrase, setLiveConfirmPhrase] = useState('');
  const [liveRiskAck, setLiveRiskAck] = useState(false);
  const [proposalPreview, setProposalPreview] = useState<ProposalPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // In-memory ONLY temporary testing key for protected LIVE endpoints
  const [liveTestKey, setLiveTestKey] = useState('');
  const wsRef = useRef<WebSocket | null>(null);

  const activeMode: TradingMode = snapshot?.activeMode ?? snapshot?.tradingMode ?? 'demo';
  const activeAccount = snapshot?.accounts?.[activeMode] ?? null;
  const risk = activeAccount?.risk ?? snapshot?.risk ?? null;
  const activeAutoEnabled = activeAccount?.automationEnabled ?? snapshot?.automationEnabled ?? false;
  const activeAuthorized = activeAccount?.authorized ?? snapshot?.account.authorized ?? false;
  const activeVerification =
    activeAccount?.verificationStatus ?? snapshot?.account.demoVerificationStatus ?? 'unverified';
  const activeLoginId = activeAccount?.loginId ?? snapshot?.account.loginId ?? null;
  const liveAllowedByEnv = snapshot?.liveAllowedByEnv ?? false;
  const liveAccount = snapshot?.accounts?.live ?? null;
  const modeLabel = activeMode === 'live' ? 'LIVE' : 'DEMO';

  const runHealthProbe = useCallback(async () => {
    setProbeLoading(true);
    try {
      const result = await probeBackendHealth();
      setHealthProbe(result);
    } finally {
      setProbeLoading(false);
    }
  }, []);

  const loadAnalytics = useCallback(async (mode: TradingMode) => {
    setAnalyticsLoading(true);
    try {
      const res = await safeFetchJson<{ ok?: boolean; analytics?: AnalyticsBundle }>(
        `/api/analytics?mode=${mode}`
      );
      if (res.ok && res.data?.ok && res.data.analytics) {
        setAnalytics(res.data.analytics);
      }
    } finally {
      setAnalyticsLoading(false);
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
          // Ignore malformed frames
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
    loadAnalytics(activeMode);
    const id = setInterval(() => loadAnalytics(activeMode), 15000);
    return () => clearInterval(id);
  }, [activeMode, loadAnalytics]);

  useEffect(() => {
    if (view !== 'terminal' || nav !== 'settings') return;
    let active = true;
    const loadLogs = () => {
      safeFetchJson<{ logs?: LogEntry[] }>('/api/logs?limit=80').then((res) => {
        if (active && res.ok && Array.isArray(res.data?.logs)) setLogs(res.data.logs);
      });
    };
    loadLogs();
    const id = setInterval(loadLogs, 3000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [view, nav]);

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

  const currentNavItem = NAV_ITEMS.find((n) => n.key === nav) ?? NAV_ITEMS[0];
  const openPosCount = activeAccount?.openContract && !activeAccount.openContract.isSold ? 1 : 0;
  const feedLive = snapshot?.connection.status === 'connected' && wsConnected;

  const navigateTo = (key: NavKey) => {
    setView('terminal');
    setNav(key);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-[#0A0E14] text-slate-100 flex">
      {/* Mobile Sidebar Overlay */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Institutional Left Sidebar */}
      <aside
        className={`fixed lg:sticky top-0 left-0 z-50 h-screen w-60 shrink-0 bg-[#0F141D] border-r border-slate-800/90 flex flex-col transition-transform lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-14 px-5 border-b border-slate-800/90 flex items-center justify-between">
          <button
            onClick={() => navigateTo('overview')}
            className="text-left whitespace-nowrap"
          >
            <div className="font-display text-sm font-semibold tracking-tight text-slate-100">
              APEX Accumulator
            </div>
            <div className="text-[10px] font-mono-data text-slate-500">
              Workstation 2.0
            </div>
          </button>
          <button
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden text-slate-400 hover:text-slate-200"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
          {NAV_ITEMS.map(({ key, label, icon: Icon }) => {
            const active = view === 'terminal' && nav === key;
            return (
              <button
                key={key}
                onClick={() => navigateTo(key)}
                className={`w-full flex items-center justify-between gap-2.5 px-3 py-2 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-slate-800/90 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <Icon className={`w-4 h-4 ${active ? 'text-sky-400' : 'text-slate-500'}`} />
                  {label}
                </span>
                {key === 'positions' && openPosCount > 0 && (
                  <span className="font-mono-data text-[10px] text-amber-300 font-semibold">
                    {openPosCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Sidebar Connection Footer */}
        <div className="p-4 border-t border-slate-800/90 space-y-2 text-[11px] font-mono-data">
          <div className="flex items-center justify-between">
            <span className="text-slate-400 font-sans">Deriv Feed</span>
            <span className={`inline-flex items-center gap-1.5 ${feedLive ? 'text-emerald-400' : 'text-amber-400'}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${feedLive ? 'bg-emerald-500' : 'bg-amber-500'}`} />
              {feedLive ? 'Live' : 'Syncing'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400 font-sans">{modeLabel} Account</span>
            <span className={activeAuthorized ? 'text-slate-200' : 'text-slate-500'}>
              {activeLoginId || 'Unverified'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400 font-sans">Automation</span>
            <span className={activeAutoEnabled ? 'text-emerald-400' : 'text-slate-500'}>
              {activeAutoEnabled ? 'ON' : 'OFF'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract */}
        <header className="sticky top-0 z-30 h-14 bg-[#0A0E14]/95 backdrop-blur border-b border-slate-800/90 px-4 lg:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden text-slate-400 hover:text-slate-100"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-xs text-slate-400 truncate">
              APEX <span className="text-slate-600 mx-1">/</span>{' '}
              <span className="text-slate-100 font-medium">
                {view === 'terminal' ? currentNavItem.label : view}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* DEMO / LIVE Switcher */}
            <div className="inline-flex items-center rounded border border-slate-700 bg-[#0F141D] p-0.5">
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

            <button
              onClick={() =>
                sendPost('/api/automation', {
                  mode: activeMode,
                  enabled: !activeAutoEnabled,
                })
              }
              className={`hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                activeAutoEnabled
                  ? 'bg-amber-600/20 text-amber-300 border border-amber-500/40 hover:bg-amber-600/30'
                  : 'bg-[#0F141D] hover:bg-slate-800 text-slate-200 border border-slate-700'
              }`}
            >
              {activeAutoEnabled ? (
                <>
                  <Pause className="w-3.5 h-3.5" />
                  Pause {modeLabel}
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" />
                  Start {modeLabel}
                </>
              )}
            </button>

            <button
              onClick={() =>
                sendPost('/api/emergency-stop', {
                  mode: 'all',
                  reason: 'Global emergency stop button pressed (DEMO + LIVE)',
                })
              }
              className="px-3 py-1.5 text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white rounded transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1.5"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              Emergency Stop
            </button>
          </div>
        </header>

        {/* Scrollable Workspace Viewport */}
        <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 lg:px-6 py-5 space-y-5">
          {actionMsg && (
            <div className="bg-[#0F141D] border border-slate-700 rounded px-4 py-2.5 text-xs text-slate-200 flex items-center justify-between gap-3">
              <span>{actionMsg}</span>
              <button
                onClick={() => setActionMsg(null)}
                className="text-slate-400 hover:text-slate-200 whitespace-nowrap"
              >
                Dismiss
              </button>
            </div>
          )}

          {risk?.emergencyShutdown && (
            <div className="bg-rose-950/40 border border-rose-600/50 rounded px-4 py-2.5 text-xs text-rose-200 flex flex-wrap items-center justify-between gap-3">
              <span>
                Emergency shutdown active ({modeLabel}): {risk.shutdownReason || 'Operator halt'}. Automated entries locked.
              </span>
              <button
                onClick={() => sendPost('/api/manual-restart', { mode: activeMode })}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-600 rounded text-[11px] font-medium text-slate-100 inline-flex items-center gap-1 whitespace-nowrap"
              >
                <RotateCcw className="w-3 h-3" />
                Manual Restart
              </button>
            </div>
          )}

          {risk?.executionUncertain && (
            <div className="bg-amber-950/40 border border-amber-500/50 rounded px-4 py-2.5 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-3">
              <span>
                Execution uncertainty halt: {risk.uncertaintyReason || 'Unresolved API outcome'}. Reconcile before resuming.
              </span>
              <button
                onClick={() => sendPost('/api/account/reconcile', { mode: activeMode })}
                className="px-2.5 py-1 bg-amber-600 hover:bg-amber-500 text-white rounded text-[11px] font-semibold whitespace-nowrap"
              >
                Reconcile {modeLabel}
              </button>
            </div>
          )}

          {view === 'website' && (
            <PublicWebsite
              onOpenTerminal={() => navigateTo('overview')}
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

          {view === 'terminal' && nav === 'overview' && (
            <OverviewPage
              snapshot={snapshot}
              analytics={analytics}
              activeMode={activeMode}
              onNavigate={(target) => navigateTo(target)}
            />
          )}

          {view === 'terminal' && nav === 'positions' && (
            <TradePositionsPage
              snapshot={snapshot}
              activeMode={activeMode}
              onSellNow={(mode) => sendPost('/api/sell-now', { mode })}
              onReconcile={(mode) => sendPost('/api/account/reconcile', { mode })}
            />
          )}

          {view === 'terminal' && nav === 'history' && (
            <TradeHistoryPage activeMode={activeMode} />
          )}

          {view === 'terminal' && nav === 'intelligence' && (
            <StrategyIntelligencePage
              snapshot={snapshot}
              analytics={analytics}
              activeMode={activeMode}
            />
          )}

          {view === 'terminal' && nav === 'analytics' && (
            <PerformanceAnalyticsPage
              analytics={analytics}
              activeMode={activeMode}
              loading={analyticsLoading}
            />
          )}

          {view === 'terminal' && nav === 'execution' && (
            <ContractActivityPanel
              snapshot={snapshot}
              activeMode={activeMode}
              onSellNow={(mode) => sendPost('/api/sell-now', { mode })}
            />
          )}

          {view === 'terminal' && nav === 'risk' && (
            <RiskCentrePage
              snapshot={snapshot}
              activeMode={activeMode}
              onReconcile={(mode) => sendPost('/api/account/reconcile', { mode })}
              onManualRestart={(mode) => sendPost('/api/manual-restart', { mode })}
              onEmergencyStop={(mode) =>
                sendPost('/api/emergency-stop', {
                  mode,
                  reason: `Emergency stop triggered from Risk Centre (${mode.toUpperCase()})`,
                })
              }
            />
          )}

          {view === 'terminal' && nav === 'settings' && (
            <div className="space-y-6">
              <div className="border-b border-slate-800/90 pb-4 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="font-display text-lg font-semibold text-slate-100">
                    Settings &amp; Controls
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Account verification, market symbol selection, LIVE policy safety gate, backtest replay, and engine logs.
                  </p>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <button
                    onClick={() => setView('account')}
                    className="px-3 py-1.5 bg-[#0F141D] hover:bg-slate-800 border border-slate-700 rounded text-slate-300"
                  >
                    Account Portal
                  </button>
                  <button
                    onClick={() => setView('admin')}
                    className="px-3 py-1.5 bg-[#0F141D] hover:bg-slate-800 border border-slate-700 rounded text-slate-300"
                  >
                    Admin Console
                  </button>
                </div>
              </div>

              {/* Manual Stake Control (DEMO & LIVE isolated) */}
              <StakeControlCard
                snapshot={snapshot}
                activeMode={activeMode}
                authToken={authToken}
                liveTestKey={liveTestKey}
                onSaved={(msg) => setActionMsg(msg)}
              />

              {/* Account & Market Controls */}
              <section className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="font-display text-sm font-semibold text-slate-100">
                      Market Feed &amp; {modeLabel} Verification
                    </h3>
                    <p className="text-slate-400 font-mono-data mt-0.5">
                      Status: {activeVerification.replaceAll('_', ' ')} · Balance:{' '}
                      {activeAuthorized ? `${fmtNum(activeAccount?.balance)} ${activeAccount?.currency}` : 'Read-Only'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label="Market symbol"
                      value={snapshot?.symbol || 'R_100'}
                      onChange={(e) => sendPost('/api/symbol', { symbol: e.target.value })}
                      className="bg-[#0A0E14] border border-slate-700 rounded px-3 py-1.5 text-xs font-mono-data text-slate-100"
                    >
                      {(snapshot?.enabledSymbols || ['R_10', 'R_25', 'R_50', 'R_75', 'R_100', '1HZ10V']).map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={() => sendPost('/api/account/verify', { mode: activeMode })}
                      className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-slate-100"
                    >
                      Verify {modeLabel}
                    </button>
                    <button
                      onClick={() => sendPost('/api/account/reconcile', { mode: activeMode })}
                      className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-slate-100"
                    >
                      Reconcile
                    </button>
                    <button
                      onClick={() => runProposalPreview(activeMode)}
                      disabled={previewLoading}
                      className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 rounded text-slate-100"
                    >
                      {previewLoading ? 'Checking...' : 'Preview Quote'}
                    </button>
                  </div>
                </div>

                {proposalPreview && (
                  <div className="bg-[#0A0E14] border border-slate-800 rounded px-3 py-2 font-mono-data text-[11px] text-slate-300">
                    {proposalPreview.ok
                      ? `${proposalPreview.mode.toUpperCase()} read-only quote OK · ${proposalPreview.proposalId} · Spot ${fmtNum(proposalPreview.spot, 4)} · Barriers ${fmtNum(proposalPreview.lowBarrier, 4)} / ${fmtNum(proposalPreview.highBarrier, 4)} · Ask ${fmtNum(proposalPreview.askPrice)} ${proposalPreview.currency}`
                      : `Preview blocked: ${proposalPreview.error}`}
                  </div>
                )}
              </section>

              {/* LIVE Real-Money Control Panel */}
              <LiveControlPanel
                snapshot={snapshot}
                liveTestKey={liveTestKey}
                onLiveTestKeyChange={setLiveTestKey}
                liveRiskAck={liveRiskAck}
                onLiveRiskAckChange={setLiveRiskAck}
                liveConfirmPhrase={liveConfirmPhrase}
                onLiveConfirmPhraseChange={setLiveConfirmPhrase}
                onVerifyLive={() => sendPost('/api/account/verify', { mode: 'live' })}
                onReconcileLive={() => sendPost('/api/account/reconcile', { mode: 'live' })}
                onPreviewLive={() => runProposalPreview('live')}
                previewLoading={previewLoading}
                onAuthorizeLive={async () => {
                  const res = await sendPost('/api/live/authorize', {
                    acknowledgedRisk: liveRiskAck,
                    confirmationText: liveConfirmPhrase,
                  });
                  if (res.ok) setLiveConfirmPhrase('');
                }}
                onRevokeLive={() => sendPost('/api/live/revoke')}
                onStartLive={() => sendPost('/api/automation', { enabled: true, mode: 'live' })}
                onPauseLive={() => sendPost('/api/automation', { enabled: false, mode: 'live' })}
                onManualRestartLive={() => sendPost('/api/manual-restart', { mode: 'live' })}
                onEmergencyStopLive={() =>
                  sendPost('/api/emergency-stop', {
                    mode: 'live',
                    reason: 'Emergency stop triggered from LIVE Control Panel',
                  })
                }
                onEmergencyStopAll={() =>
                  sendPost('/api/emergency-stop', {
                    mode: 'all',
                    reason: 'Emergency Stop All triggered from LIVE Control Panel',
                  })
                }
              />

              {/* Backtest Replay & Diagnostics */}
              <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="font-display text-sm font-semibold text-slate-100 inline-flex items-center gap-2">
                      <TrendingUp className="w-4 h-4 text-sky-400" />
                      Historical Tick Replay ({snapshot?.symbol || 'R_100'})
                    </h3>
                    <div className="flex items-center gap-2">
                      <select
                        value={btGrowthRate}
                        onChange={(e) => setBtGrowthRate(Number(e.target.value) as GrowthRate)}
                        className="bg-[#0A0E14] border border-slate-700 rounded px-2.5 py-1 font-mono-data"
                      >
                        {[0.01, 0.02, 0.03, 0.04, 0.05].map((gr) => (
                          <option key={gr} value={gr}>
                            {(gr * 100).toFixed(0)}% GR
                          </option>
                        ))}
                      </select>
                      <button
                        onClick={runReplayBacktest}
                        disabled={btLoading}
                        className="px-3 py-1 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white rounded font-medium"
                      >
                        {btLoading ? 'Running...' : 'Run Replay'}
                      </button>
                    </div>
                  </div>
                  <p className="text-slate-400">
                    Replays {snapshot?.dataQuality.tickCount ?? 0} real buffered Deriv ticks (simulated results never enter live trade history).
                  </p>
                  {btResult && (
                    <div className="pt-2 border-t border-slate-800/80 grid grid-cols-2 gap-2 font-mono-data text-slate-300">
                      <div>Trades: {btResult.tradesSimulated} ({btResult.winRatePct}% win)</div>
                      <div>Net PnL: {btResult.netPnl >= 0 ? '+' : ''}{btResult.netPnl.toFixed(2)}</div>
                      <div>Max DD: {btResult.maxDrawdownPct}%</div>
                      <div>Breaches: {btResult.barrierBreaches}</div>
                    </div>
                  )}
                </div>

                <div className="bg-[#0F141D] border border-slate-800/90 rounded-md p-5 space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display text-sm font-semibold text-slate-100">
                      Backend Diagnostics
                    </h3>
                    <button
                      onClick={runHealthProbe}
                      disabled={probeLoading}
                      className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded text-slate-200"
                    >
                      {probeLoading ? 'Checking...' : 'Test Health'}
                    </button>
                  </div>
                  <div className="space-y-1.5 font-mono-data text-[11px] text-slate-300">
                    <div>Status: {healthProbe?.ok ? 'Healthy JSON' : 'Unreachable'} · HTTP {healthProbe?.status ?? '—'} · {healthProbe?.latencyMs ?? 0}ms</div>
                    <div className="truncate text-slate-400">WS: {healthProbe?.wsUrl || getWsUrl()}</div>
                    {healthProbe?.error && <div className="text-amber-300">{healthProbe.error}</div>}
                  </div>
                </div>
              </section>

              {/* Engine & API Logs */}
              <section className="bg-[#0F141D] border border-slate-800/90 rounded-md overflow-hidden">
                <div className="px-5 py-3 border-b border-slate-800/90">
                  <h3 className="font-display text-sm font-semibold text-slate-100">
                    Engine, API &amp; Risk Event Log
                  </h3>
                </div>
                <div className="overflow-x-auto max-h-80">
                  <table className="w-full text-left text-xs font-mono-data">
                    <thead className="border-b border-slate-800 text-slate-400 font-sans bg-slate-900/40 sticky top-0">
                      <tr>
                        <th className="py-2 px-4 font-medium">Time</th>
                        <th className="py-2 px-3 font-medium">Level</th>
                        <th className="py-2 px-3 font-medium">Category</th>
                        <th className="py-2 px-4 font-medium">Message</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {logs.map((l) => (
                        <tr key={l.id}>
                          <td className="py-2 px-4 text-slate-500 whitespace-nowrap">{fmtTime(l.timestamp)}</td>
                          <td className={`py-2 px-3 whitespace-nowrap ${l.level === 'error' ? 'text-rose-400' : l.level === 'warn' ? 'text-amber-400' : 'text-slate-400'}`}>
                            {l.level}
                          </td>
                          <td className="py-2 px-3 text-slate-300 whitespace-nowrap">{l.category}</td>
                          <td className="py-2 px-4 font-sans text-slate-200">{l.message}</td>
                        </tr>
                      ))}
                      {logs.length === 0 && (
                        <tr>
                          <td colSpan={4} className="py-8 text-center text-slate-500 font-sans">
                            No engine log entries loaded.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
