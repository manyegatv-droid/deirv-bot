import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { ALLOWED_GROWTH_RATES } from '../engine/config';
import { runBacktest } from '../engine/backtester';
import type { ApexTradingOrchestrator } from '../engine/trader';
import type { GrowthRate, LogCategory, Tick } from '../shared/types';
import { verifySessionToken } from './crypto';
import type { PlatformStore } from './platformStore';

const symbolSchema = z.object({
  symbol: z.string().min(2).max(20).regex(/^[A-Z0-9_]+$/i),
});

const automationSchema = z.object({
  enabled: z.boolean(),
});

const emergencySchema = z.object({
  reason: z.string().min(3).max(200).optional(),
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

export function createApiRouter(
  orchestrator: ApexTradingOrchestrator,
  platformStore: PlatformStore
): express.Router {
  const router = express.Router();

  /**
   * Protects every mutating trading endpoint so unauthorized callers cannot
   * start/stop automation, switch symbols, sell contracts, or alter risk state.
   */
  const requireOperatorAdmin = (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      res.status(401).json({
        ok: false,
        error: 'Operator sign-in required. Sign in via the Admin tab to unlock trading controls.',
      });
      return;
    }
    const claims = verifySessionToken(token);
    if (!claims || !platformStore.isSessionValid(claims.sid, claims.uid)) {
      res.status(401).json({ ok: false, error: 'Session expired or revoked. Sign in again via Admin.' });
      return;
    }
    if (claims.role !== 'admin') {
      res.status(403).json({ ok: false, error: 'Admin operator role required for trading controls.' });
      return;
    }
    next();
  };

  router.get('/health', (_req, res) => {
    const snap = orchestrator.getSnapshot();
    res.json({
      ok: true,
      service: 'apex-accumulator-scalper-ai',
      phase: snap.phase,
      uptimeSec: Math.round(process.uptime()),
      running: snap.running,
      connection: snap.connection.status,
      authConnection: snap.account.authConnectionStatus,
      demoVerificationStatus: snap.account.demoVerificationStatus,
      demoVerified: snap.account.demoVerificationStatus === 'verified_demo',
      dataHealthy: snap.dataQuality.isHealthy,
      executionUncertain: snap.risk.executionUncertain,
      tradingMode: 'demo',
    });
  });

  router.get('/health/ready', (_req, res) => {
    const snap = orchestrator.getSnapshot();
    const ready = snap.running && snap.connection.status === 'connected';
    res.status(ready ? 200 : 503).json({
      ok: ready,
      running: snap.running,
      derivPublicConnection: snap.connection.status,
      derivAuthConnection: snap.account.authConnectionStatus,
      demoVerificationStatus: snap.account.demoVerificationStatus,
      demoVerified: snap.account.demoVerificationStatus === 'verified_demo',
      dataHealthy: snap.dataQuality.isHealthy,
      executionUncertain: snap.risk.executionUncertain,
      tradingMode: 'demo',
      uptimeSec: Math.round(process.uptime()),
    });
  });

  router.get('/state', (_req, res) => {
    res.json(orchestrator.getSnapshot());
  });

  router.get('/logs', (req, res) => {
    const rawLimit = Number(req.query.limit ?? 80);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.floor(rawLimit))) : 80;
    const rawCat = typeof req.query.category === 'string' ? req.query.category : undefined;
    const category = rawCat && logCategories.has(rawCat as LogCategory) ? (rawCat as LogCategory) : undefined;
    res.json({ logs: orchestrator.logger.getRecent(limit, category) });
  });

  router.post('/demo/verify', requireOperatorAdmin, async (_req, res) => {
    const result = await orchestrator.verifyDemoAccountAndReconcile();
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/demo/reconcile', requireOperatorAdmin, async (_req, res) => {
    const result = await orchestrator.reconcileOpenContracts();
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/symbol', requireOperatorAdmin, async (req, res) => {
    const parsed = symbolSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid symbol parameter' });
      return;
    }
    const result = await orchestrator.switchSymbol(parsed.data.symbol);
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post('/automation', requireOperatorAdmin, (req, res) => {
    const parsed = automationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid automation payload' });
      return;
    }
    const result = orchestrator.setAutomationEnabled(parsed.data.enabled);
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/emergency-stop', requireOperatorAdmin, (req, res) => {
    const parsed = emergencySchema.safeParse(req.body ?? {});
    const reason = parsed.success && parsed.data.reason ? parsed.data.reason : 'Manual operator emergency stop';
    orchestrator.emergencyStop(reason);
    res.json({ ok: true, message: 'Emergency shutdown activated' });
  });

  router.post('/manual-restart', requireOperatorAdmin, (_req, res) => {
    const result = orchestrator.manualRestart();
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.post('/sell-now', requireOperatorAdmin, async (_req, res) => {
    const result = await orchestrator.triggerManualSell();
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
    const summary = runBacktest({
      symbol: snap.symbol,
      ticks,
      growthRate: (parsed.data.growthRate ?? 0.01) as GrowthRate,
      startingBalance: parsed.data.startingBalance ?? 1000,
      riskConfig: orchestrator.riskEngine.getConfig(),
    });
    res.json({ ok: true, summary });
  });

  return router;
}
