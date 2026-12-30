import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { ALLOWED_GROWTH_RATES } from '../engine/config';
import { runBacktest } from '../engine/backtester';
import type { ApexTradingOrchestrator } from '../engine/trader';
import type { GrowthRate, LogCategory, Tick, TradingMode } from '../shared/types';
import { safeTimingEqual, verifySessionToken } from './crypto';
import type { PlatformStore } from './platformStore';

const modeSchema = z.object({
  mode: z.enum(['demo', 'live']),
});

const optionalModeSchema = z.object({
  mode: z.enum(['demo', 'live']).optional(),
});

const symbolSchema = z.object({
  symbol: z.string().min(2).max(20).regex(/^[A-Z0-9_]+$/i),
});

const automationSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(['demo', 'live']).optional(),
});

const stakeSettingsSchema = z.object({
  mode: z.enum(['demo', 'live']),
  stakeMode: z.enum(['auto_pct', 'manual']),
  stake: z.number().finite().positive().nullable().optional(),
});

const emergencySchema = z.object({
  reason: z.string().min(3).max(200).optional(),
  mode: z.enum(['demo', 'live', 'all']).optional(),
});

const liveAuthorizeSchema = z.object({
  confirmationText: z.string().min(1).max(60),
  acknowledgedRisk: z.boolean(),
});

const proposalPreviewSchema = z.object({
  mode: z.enum(['demo', 'live']).optional(),
  growthRate: z
    .number()
    .refine((v) => (ALLOWED_GROWTH_RATES as readonly number[]).includes(v), {
      message: 'growthRate must be 0.01, 0.02, 0.03, 0.04, or 0.05',
    })
    .optional(),
});

const backtestSchema = z.object({
  growthRate: z
    .number()
    .refine((v) => (ALLOWED_GROWTH_RATES as readonly number[]).includes(v), {
      message: 'growthRate must be 0.01, 0.02, 0.03, 0.04, or 0.05',
    })
    .optional(),
  startingBalance: z.number().min(10).max(1_000_000).optional(),
});

const logCategories = new Set<LogCategory>(['system', 'api', 'risk', 'strategy', 'trade', 'error']);

export function isAdminAuthRequired(): boolean {
  return (process.env.REQUIRE_ADMIN_AUTH || '').trim().toLowerCase() === 'true';
}

export function getLiveTestKey(): string {
  return (process.env.LIVE_TEST_KEY || '').trim();
}

export function hasValidAdminBearer(req: Request, platformStore: PlatformStore): boolean {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return false;
  const claims = verifySessionToken(token);
  if (!claims || !platformStore.isSessionValid(claims.sid, claims.uid)) return false;
  return claims.role === 'admin';
}

export function hasValidLiveTestKey(req: Request): boolean {
  const expected = getLiveTestKey();
  if (expected.length < 16) return false;
  const headerVal = req.headers['x-live-test-key'];
  const provided = typeof headerVal === 'string' ? headerVal.trim() : '';
  if (!provided) return false;
  return safeTimingEqual(provided, expected);
}

export function createApiRouter(
  orchestrator: ApexTradingOrchestrator,
  platformStore: PlatformStore
): express.Router {
  const router = express.Router();

  /**
   * Temporary trading-first testing policy:
   * - DEMO & dashboard controls require NO login unless REQUIRE_ADMIN_AUTH=true.
   * - LIVE endpoints remain strictly protected behind ALLOW_LIVE_TRADING=true AND
   *   either a valid X-Live-Test-Key (16+ chars on backend) or a signed-in admin session.
   * - Emergency Stop is ALWAYS reachable (fail-safe).
   */
  const requireDemoAccess = (req: Request, res: Response, next: NextFunction): void => {
    if (!isAdminAuthRequired()) {
      next();
      return;
    }
    if (hasValidAdminBearer(req, platformStore)) {
      next();
      return;
    }
    res.status(401).json({
      ok: false,
      error: 'Operator sign-in required (REQUIRE_ADMIN_AUTH=true).',
    });
  };

  const requireLiveAccess = (req: Request, res: Response, next: NextFunction): void => {
    if (!orchestrator.config.allowLiveTrading) {
      res.status(403).json({
        ok: false,
        status: 'disabled_by_policy',
        error: 'LIVE endpoints are disabled on the backend. Set ALLOW_LIVE_TRADING=true on Railway to enable protected LIVE testing.',
      });
      return;
    }

    if (hasValidAdminBearer(req, platformStore) || hasValidLiveTestKey(req)) {
      next();
      return;
    }

    const testKeyConfigured = getLiveTestKey().length >= 16;
    if (!testKeyConfigured && !isAdminAuthRequired()) {
      res.status(403).json({
        ok: false,
        error: 'LIVE endpoints are locked because LIVE_TEST_KEY (16+ chars) is not configured on the backend. Unauthenticated public LIVE access is blocked.',
      });
      return;
    }

    res.status(401).json({
      ok: false,
      error: 'Valid X-Live-Test-Key header (or Admin session) is required for LIVE account actions.',
    });
  };

  const requireModeAccess = (req: Request, res: Response, next: NextFunction): void => {
    const rawMode = (req.body as { mode?: unknown } | undefined)?.mode;
    const mode: TradingMode =
      rawMode === 'live' ? 'live' : rawMode === 'demo' ? 'demo' : orchestrator.getActiveMode();
    if (mode === 'live') {
      requireLiveAccess(req, res, next);
      return;
    }
    requireDemoAccess(req, res, next);
  };

  router.get('/health', (_req, res) => {
    const snap = orchestrator.getSnapshot();
    res.json({
      ok: true,
      service: 'apex-accumulator-scalper-ai',
      phase: snap.phase,
      uptimeSec: Math.round(process.uptime()),
      running: snap.running,
      activeMode: snap.activeMode,
      tradingMode: snap.activeMode,
      adminAuthRequired: isAdminAuthRequired(),
      liveAllowedByEnv: snap.liveAllowedByEnv,
      liveTestKeyConfigured: getLiveTestKey().length >= 16,
      connection: snap.connection.status,
      authConnection: snap.account.authConnectionStatus,
      demoVerificationStatus: snap.accounts.demo.verificationStatus,
      demoVerified: snap.accounts.demo.verificationStatus === 'verified_demo',
      liveVerificationStatus: snap.accounts.live.verificationStatus,
      liveVerified: snap.accounts.live.verificationStatus === 'verified_live',
      liveAuthorized: snap.accounts.live.liveAuthorized,
      dataHealthy: snap.dataQuality.isHealthy,
      executionUncertain:
        snap.accounts.demo.risk.executionUncertain || snap.accounts.live.risk.executionUncertain,
    });
  });

  router.get('/health/ready', (_req, res) => {
    const snap = orchestrator.getSnapshot();
    const ready = snap.running && snap.connection.status === 'connected';
    res.status(ready ? 200 : 503).json({
      ok: ready,
      running: snap.running,
      activeMode: snap.activeMode,
      adminAuthRequired: isAdminAuthRequired(),
      liveAllowedByEnv: snap.liveAllowedByEnv,
      liveTestKeyConfigured: getLiveTestKey().length >= 16,
      derivPublicConnection: snap.connection.status,
      derivAuthConnection: snap.accounts.demo.authConnectionStatus,
      demoVerificationStatus: snap.accounts.demo.verificationStatus,
      demoVerified: snap.accounts.demo.verificationStatus === 'verified_demo',
      liveAuthConnection: snap.accounts.live.authConnectionStatus,
      liveVerificationStatus: snap.accounts.live.verificationStatus,
      liveVerified: snap.accounts.live.verificationStatus === 'verified_live',
      liveAuthorized: snap.accounts.live.liveAuthorized,
      dataHealthy: snap.dataQuality.isHealthy,
      executionUncertain:
        snap.accounts.demo.risk.executionUncertain || snap.accounts.live.risk.executionUncertain,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  router.get('/state', (_req, res) => {
    res.json(orchestrator.getSnapshot());
  });

  router.get('/activity', (_req, res) => {
    res.json(orchestrator.getActivityPayload());
  });

  router.get('/analytics', (req, res) => {
    const mode: TradingMode = req.query.mode === 'live' ? 'live' : 'demo';
    res.json({ ok: true, analytics: orchestrator.getAnalyticsBundle(mode) });
  });

  router.get('/intelligence', (req, res) => {
    const mode: TradingMode = req.query.mode === 'live' ? 'live' : 'demo';
    res.json({ ok: true, intelligence: orchestrator.getIntelligenceSnapshot(mode) });
  });

  router.get('/settings/stake', (req, res) => {
    const mode: TradingMode = req.query.mode === 'live' ? 'live' : 'demo';
    res.json({ ok: true, ...orchestrator.getStakeSettings(mode) });
  });

  router.post('/settings/stake', requireModeAccess, (req, res) => {
    const parsed = stakeSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'Invalid stake request. Provide mode ("demo"|"live"), stakeMode ("manual"|"auto_pct"), and a positive numeric stake for manual mode.',
        reasons: parsed.error.issues.map((i) => i.message),
      });
      return;
    }
    const { mode, stakeMode, stake } = parsed.data;
    if (stakeMode === 'manual' && (typeof stake !== 'number' || !Number.isFinite(stake) || stake <= 0)) {
      res.status(400).json({
        ok: false,
        error: 'A positive numeric stake amount is required when stakeMode is "manual".',
      });
      return;
    }
    const result = orchestrator.setStakeSettings({
      mode,
      stakeMode,
      manualStake: stakeMode === 'manual' ? (stake as number) : null,
    });
    res.status(result.ok ? 200 : 422).json({
      ...result,
      ...orchestrator.getStakeSettings(mode),
      ok: result.ok,
      error: result.ok ? undefined : result.message,
    });
  });

  router.get('/logs', (req, res) => {
    const rawLimit = Number(req.query.limit ?? 80);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.floor(rawLimit))) : 80;
    const rawCat = typeof req.query.category === 'string' ? req.query.category : undefined;
    const category = rawCat && logCategories.has(rawCat as LogCategory) ? (rawCat as LogCategory) : undefined;
    res.json({ logs: orchestrator.logger.getRecent(limit, category) });
  });

  // --- Mode Selection (open for testing; NEVER auto-starts automation) ---
  router.post('/mode', requireDemoAccess, (req, res) => {
    const parsed = modeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'mode must be "demo" or "live"' });
      return;
    }
    res.json(orchestrator.setActiveMode(parsed.data.mode));
  });

  // --- Explicit Account Verification & Reconciliation (DEMO open in testing; LIVE strictly protected) ---
  router.post('/account/verify', requireModeAccess, async (req, res) => {
    const parsed = optionalModeSchema.safeParse(req.body ?? {});
    const mode: TradingMode = parsed.success && parsed.data.mode ? parsed.data.mode : orchestrator.getActiveMode();
    const result = await orchestrator.verifyAccountAndReconcile(mode);
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/account/reconcile', requireModeAccess, async (req, res) => {
    const parsed = optionalModeSchema.safeParse(req.body ?? {});
    const mode: TradingMode = parsed.success && parsed.data.mode ? parsed.data.mode : orchestrator.getActiveMode();
    const result = await orchestrator.reconcileOpenContracts(mode);
    res.status(result.ok ? 200 : 409).json(result);
  });

  // Read-only proposal verification (NEVER sends a buy)
  router.post('/account/proposal-preview', requireModeAccess, async (req, res) => {
    const parsed = proposalPreviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid proposal preview parameters' });
      return;
    }
    const mode: TradingMode = parsed.data.mode ?? orchestrator.getActiveMode();
    const result = await orchestrator.previewProposal(mode, parsed.data.growthRate as GrowthRate | undefined);
    res.status(result.ok ? 200 : 409).json(result);
  });

  // Explicit LIVE real-money authorization gate (protected by LIVE_TEST_KEY/Admin + typed phrase + checkbox)
  router.post('/live/authorize', requireLiveAccess, (req, res) => {
    const parsed = liveAuthorizeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Confirmation phrase and risk acknowledgment are required.' });
      return;
    }
    const result = orchestrator.authorizeLiveTrading(parsed.data);
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/live/revoke', requireLiveAccess, (_req, res) => {
    res.json(orchestrator.revokeLiveAuthorization());
  });

  // Backwards-compatible DEMO aliases
  router.post('/demo/verify', requireDemoAccess, async (_req, res) => {
    const result = await orchestrator.verifyDemoAccountAndReconcile();
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/demo/reconcile', requireDemoAccess, async (_req, res) => {
    const result = await orchestrator.reconcileOpenContracts('demo');
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/symbol', requireDemoAccess, async (req, res) => {
    const parsed = symbolSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid symbol parameter' });
      return;
    }
    const result = await orchestrator.switchSymbol(parsed.data.symbol);
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post('/automation', requireModeAccess, (req, res) => {
    const parsed = automationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid automation payload' });
      return;
    }
    const mode: TradingMode = parsed.data.mode ?? orchestrator.getActiveMode();
    const result = orchestrator.setAutomationEnabled(parsed.data.enabled, mode);
    res.status(result.ok ? 200 : 409).json(result);
  });

  // Emergency Stop is ALWAYS reachable without authentication (fail-safe).
  router.post('/emergency-stop', (req, res) => {
    const parsed = emergencySchema.safeParse(req.body ?? {});
    const reason = parsed.success && parsed.data.reason ? parsed.data.reason : 'Manual operator emergency stop';
    const target = parsed.success && parsed.data.mode ? parsed.data.mode : 'all';
    orchestrator.emergencyStop(reason, target);
    res.json({ ok: true, message: `Emergency shutdown activated (${target.toUpperCase()})` });
  });

  router.post('/manual-restart', requireModeAccess, (req, res) => {
    const parsed = optionalModeSchema.safeParse(req.body ?? {});
    const mode: TradingMode = parsed.success && parsed.data.mode ? parsed.data.mode : orchestrator.getActiveMode();
    const result = orchestrator.manualRestart(mode);
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/sell-now', requireModeAccess, async (req, res) => {
    const parsed = optionalModeSchema.safeParse(req.body ?? {});
    const mode: TradingMode = parsed.success && parsed.data.mode ? parsed.data.mode : orchestrator.getActiveMode();
    const result = await orchestrator.triggerManualSell(mode);
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/backtest', (req, res) => {
    const parsed = backtestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid backtest parameters' });
      return;
    }
    const snap = orchestrator.getSnapshot();
    const ticks: Tick[] = orchestrator.marketData.getTicks(snap.symbol);
    if (ticks.length < 50) {
      res.status(422).json({
        ok: false,
        error: `Need at least 50 real ticks loaded for ${snap.symbol} before running replay (currently ${ticks.length})`,
      });
      return;
    }
    const activeRisk = orchestrator.getSlotRiskEngine(orchestrator.getActiveMode()).getConfig();
    const summary = runBacktest({
      symbol: snap.symbol,
      ticks,
      growthRate: (parsed.data.growthRate ?? 0.01) as GrowthRate,
      startingBalance: parsed.data.startingBalance ?? 1000,
      riskConfig: activeRisk,
    });
    res.json({ ok: true, summary });
  });

  return router;
}
