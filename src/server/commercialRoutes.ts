import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { LocalLearningEngine } from '../engine/learningEngine';
import {
  buildReportsBundle,
  dailySummariesToCsv,
  logsToCsv,
  tradesToCsv,
} from '../engine/reports';
import type { ApexTradingOrchestrator } from '../engine/trader';
import {
  isUsingEphemeralKeys,
  signSessionToken,
  verifySessionToken,
  type SessionTokenClaims,
} from './crypto';
import { SUBSCRIPTION_PLANS, type PlanTier, type PlatformStore } from './platformStore';
import { createRateLimiter } from './rateLimit';

declare global {
  namespace Express {
    interface Request {
      auth?: SessionTokenClaims;
    }
  }
}

const registerSchema = z.object({
  email: z.string().email().max(160),
  fullName: z.string().min(2).max(120),
  password: z.string().min(8).max(128),
});

const loginSchema = z.object({
  email: z.string().email().max(160),
  password: z.string().min(1).max(128),
});

const derivVaultSchema = z.object({
  token: z.string().min(8).max(120).regex(/^[A-Za-z0-9_-]+$/, 'Invalid Deriv API token format'),
  accountLabel: z.string().min(2).max(80),
  isVirtual: z.boolean(),
  appId: z.string().min(1).max(12).regex(/^[0-9]+$/).optional(),
});

const subscribeSchema = z.object({
  planId: z.enum(['demo_starter', 'pro_automation', 'institutional_desk']),
});

const verifyLicenseSchema = z.object({
  key: z.string().min(8).max(40),
});

const adminIssueSchema = z.object({
  customerId: z.string().uuid(),
  planId: z.enum(['demo_starter', 'pro_automation', 'institutional_desk']),
  durationDays: z.number().int().min(1).max(365),
});

export function createCommercialRouter(deps: {
  platformStore: PlatformStore;
  orchestrator: ApexTradingOrchestrator;
}): express.Router {
  const { platformStore, orchestrator } = deps;
  const learning = new LocalLearningEngine();
  const router = express.Router();

  const authLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    message: 'Too many authentication attempts. Try again in a minute.',
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      res.status(401).json({ ok: false, error: 'Authentication required' });
      return;
    }
    const claims = verifySessionToken(token);
    if (!claims || !platformStore.isSessionValid(claims.sid, claims.uid)) {
      res.status(401).json({ ok: false, error: 'Session expired or revoked' });
      return;
    }
    req.auth = claims;
    next();
  };

  const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
    requireAuth(req, res, () => {
      if (req.auth?.role !== 'admin') {
        res.status(403).json({ ok: false, error: 'Admin access required' });
        return;
      }
      next();
    });
  };

  // --- Public catalog & platform status ---
  router.get('/public/plans', (_req, res) => {
    res.json({
      plans: SUBSCRIPTION_PLANS,
      paymentMode: process.env.PAYMENT_PROVIDER_MODE || 'manual_invoice',
      complianceNote:
        'Software subscription fees cover automation tooling only. Trading Deriv Accumulators involves substantial risk of losing the entire stake.',
    });
  });

  router.get('/auth/status', (_req, res) => {
    res.json({
      hasAdmin: platformStore.hasAdmin(),
      adminPasscodeConfigured: Boolean(process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.length >= 8),
      ephemeralKeysActive: isUsingEphemeralKeys(),
    });
  });

  // --- First-run Admin Claim (locks automatically once an admin exists) ---
  router.post('/auth/bootstrap-admin', authLimiter, (req, res) => {
    if (platformStore.hasAdmin()) {
      res.status(409).json({ ok: false, error: 'Admin account has already been initialized' });
      return;
    }
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Valid email, name, and password (8+ chars) required' });
      return;
    }
    const created = platformStore.createUser({
      email: parsed.data.email,
      fullName: parsed.data.fullName,
      password: parsed.data.password,
      role: 'admin',
    });
    if (!created.ok) {
      res.status(409).json({ ok: false, error: created.error });
      return;
    }
    const sess = platformStore.createSession(created.user.id, req.headers['user-agent'] || 'browser');
    if (!sess.ok) {
      res.status(500).json({ ok: false, error: sess.error });
      return;
    }
    const token = signSessionToken({
      sid: sess.session.id,
      uid: created.user.id,
      role: 'admin',
      exp: Date.now() + 24 * 3600 * 1000,
    });
    const { passwordHash: _, ...safeUser } = created.user;
    res.status(201).json({ ok: true, token, user: safeUser });
  });

  // --- Registration & Login ---
  router.post('/auth/register', authLimiter, (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Provide a valid email, full name, and password (min 8 characters).' });
      return;
    }
    const created = platformStore.createUser({
      email: parsed.data.email,
      fullName: parsed.data.fullName,
      password: parsed.data.password,
      role: 'customer',
    });
    if (!created.ok) {
      res.status(409).json({ ok: false, error: created.error });
      return;
    }
    const sess = platformStore.createSession(created.user.id, req.headers['user-agent'] || 'browser');
    if (!sess.ok) {
      res.status(500).json({ ok: false, error: sess.error });
      return;
    }
    const token = signSessionToken({
      sid: sess.session.id,
      uid: created.user.id,
      role: created.user.role,
      exp: Date.now() + 24 * 3600 * 1000,
    });
    const { passwordHash: _, ...safeUser } = created.user;
    res.status(201).json({ ok: true, token, user: safeUser });
  });

  router.post('/auth/login', authLimiter, (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid credentials format' });
      return;
    }
    const user = platformStore.authenticateUser(parsed.data.email, parsed.data.password);
    if (!user) {
      res.status(401).json({ ok: false, error: 'Invalid email or password' });
      return;
    }
    const sess = platformStore.createSession(user.id, req.headers['user-agent'] || 'browser');
    if (!sess.ok) {
      res.status(403).json({ ok: false, error: sess.error });
      return;
    }
    const token = signSessionToken({
      sid: sess.session.id,
      uid: user.id,
      role: user.role,
      exp: Date.now() + 24 * 3600 * 1000,
    });
    const { passwordHash: _, ...safeUser } = user;
    platformStore.addAudit(user.id, user.id, 'USER_LOGIN', 'Signed in with Bearer session');
    res.json({ ok: true, token, user: safeUser });
  });

  router.post('/auth/logout', requireAuth, (req, res) => {
    platformStore.revokeSession(req.auth!.sid, req.auth!.uid);
    res.json({ ok: true });
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    const user = platformStore.getUserById(req.auth!.uid);
    if (!user) {
      res.status(404).json({ ok: false, error: 'User not found' });
      return;
    }
    const { passwordHash: _, ...safeUser } = user;
    res.json({
      ok: true,
      user: safeUser,
      license: platformStore.getActiveLicense(user.id),
      derivVault: platformStore.getSafeDerivVault(user.id),
      subscriptions: platformStore.listSubscriptionsForCustomer(user.id),
    });
  });

  // --- Legal & Kenya DPA Consent ---
  router.post('/customer/consent', requireAuth, (req, res) => {
    const updated = platformStore.recordConsent(req.auth!.uid);
    if (!updated) {
      res.status(404).json({ ok: false, error: 'Account not found' });
      return;
    }
    const { passwordHash: _, ...safeUser } = updated;
    res.json({ ok: true, user: safeUser });
  });

  // --- Customer Encrypted Deriv Account Vault (No Passwords Ever Stored) ---
  router.get('/customer/deriv', requireAuth, (req, res) => {
    res.json({
      ok: true,
      vault: platformStore.getSafeDerivVault(req.auth!.uid),
      securityNotice:
        'Tokens are encrypted with AES-256-GCM, scoped strictly to your account, never returned in plaintext, and never shared. APEX never requests your Deriv password.',
    });
  });

  router.post('/customer/deriv', requireAuth, (req, res) => {
    const parsed = derivVaultSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid token payload' });
      return;
    }
    const entry = platformStore.saveDerivToken({
      customerId: req.auth!.uid,
      token: parsed.data.token,
      accountLabel: parsed.data.accountLabel,
      isVirtual: parsed.data.isVirtual,
      appId: parsed.data.appId || '1089',
    });
    const { encryptedToken: _, ...safe } = entry;
    res.json({ ok: true, vault: safe });
  });

  router.delete('/customer/deriv', requireAuth, (req, res) => {
    const revoked = platformStore.revokeDerivToken(req.auth!.uid);
    res.json({ ok: true, revoked, message: revoked ? 'Deriv token revoked and wiped' : 'No stored token found' });
  });

  // --- Customer Subscriptions, Licensing & Sessions ---
  router.get('/customer/license', requireAuth, (req, res) => {
    res.json({
      ok: true,
      license: platformStore.getActiveLicense(req.auth!.uid),
      subscriptions: platformStore.listSubscriptionsForCustomer(req.auth!.uid),
    });
  });

  router.post('/customer/subscribe', requireAuth, (req, res) => {
    const parsed = subscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid subscription plan' });
      return;
    }
    const sub = platformStore.createSubscriptionIntent(req.auth!.uid, parsed.data.planId as PlanTier);
    res.status(201).json({
      ok: true,
      subscription: sub,
      message:
        sub.status === 'active'
          ? 'Starter Demo license activated.'
          : `Invoice ${sub.paymentReference} created. Configure a supported payment gateway (e.g., M-Pesa Daraja / Stripe / Flutterwave) in server env or activate via Admin Console after payment verification.`,
    });
  });

  router.post('/customer/license/verify', requireAuth, (req, res) => {
    const parsed = verifyLicenseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid license key format' });
      return;
    }
    const check = platformStore.verifyLicenseKey(parsed.data.key, req.auth!.uid);
    res.status(check.valid ? 200 : 403).json({ ok: check.valid, ...check });
  });

  router.get('/customer/sessions', requireAuth, (req, res) => {
    res.json({
      ok: true,
      currentSessionId: req.auth!.sid,
      sessions: platformStore.listSessionsForUser(req.auth!.uid),
    });
  });

  router.delete('/customer/sessions/:id', requireAuth, (req, res) => {
    const ok = platformStore.revokeSession(String(req.params.id), req.auth!.uid);
    res.status(ok ? 200 : 404).json({ ok, message: ok ? 'Session revoked' : 'Session not found' });
  });

  router.get('/customer/audit-logs', requireAuth, (req, res) => {
    res.json({
      ok: true,
      logs: platformStore.listAuditLogsForCustomer(req.auth!.uid),
    });
  });

  // --- Admin Console Routes (Strict server-side admin check) ---
  router.get('/admin/overview', requireAdmin, (_req, res) => {
    const users = platformStore.listSafeUsers();
    const licenses = platformStore.listAllLicenses();
    const subscriptions = platformStore.listAllSubscriptions();
    res.json({
      ok: true,
      counts: {
        customers: users.filter((u) => u.role === 'customer').length,
        activeLicenses: licenses.filter((l) => l.status === 'active').length,
        pendingSubscriptions: subscriptions.filter((s) => s.status === 'pending_payment').length,
      },
      users,
      licenses,
      subscriptions,
      auditLogs: platformStore.listAllAuditLogs(120),
    });
  });

  router.post('/admin/licenses/issue', requireAdmin, (req, res) => {
    const parsed = adminIssueSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid license issue payload' });
      return;
    }
    const lic = platformStore.issueLicense(
      parsed.data.customerId,
      parsed.data.planId as PlanTier,
      parsed.data.durationDays,
      req.auth!.uid
    );
    res.status(201).json({ ok: true, license: lic });
  });

  router.post('/admin/licenses/:id/revoke', requireAdmin, (req, res) => {
    const ok = platformStore.revokeLicense(String(req.params.id), req.auth!.uid);
    res.status(ok ? 200 : 404).json({ ok, message: ok ? 'License revoked' : 'License not found' });
  });

  router.post('/admin/subscriptions/:id/activate', requireAdmin, (req, res) => {
    const sub = platformStore.activateSubscription(String(req.params.id), req.auth!.uid);
    res.status(sub ? 200 : 404).json({ ok: Boolean(sub), subscription: sub });
  });

  router.post('/admin/backup', requireAdmin, (_req, res) => {
    const result = platformStore.createBackup();
    res.status(result.ok ? 200 : 500).json(result);
  });

  // --- Phase 2: Local AI Learning & Reporting Endpoints ---
  router.get('/learning/report', (_req, res) => {
    const snap = orchestrator.getSnapshot();
    const report = learning.generateReport({
      symbol: snap.symbol,
      ticks: orchestrator.marketData.getTicks(snap.symbol),
      trades: orchestrator.store.getTrades(500),
      currentWeights: orchestrator.ensembleEngine.getWeights(),
    });
    res.json({ ok: true, report });
  });

  router.post('/learning/apply-weights', requireAdmin, (_req, res) => {
    const snap = orchestrator.getSnapshot();
    const report = learning.generateReport({
      symbol: snap.symbol,
      ticks: orchestrator.marketData.getTicks(snap.symbol),
      trades: orchestrator.store.getTrades(500),
      currentWeights: orchestrator.ensembleEngine.getWeights(),
    });
    if (!report.weightRecommendation.eligible) {
      res.status(409).json({ ok: false, message: report.weightRecommendation.reason });
      return;
    }
    const updated = orchestrator.ensembleEngine.updateWeights(
      report.weightRecommendation.recommendedWeights
    );
    orchestrator.logger.info('strategy', 'Applied conservative adaptive ensemble weights', { updated });
    res.json({ ok: true, weights: updated, message: 'Adaptive weights applied within hard safety floors' });
  });

  router.get('/reports/summary', (_req, res) => {
    const trades = orchestrator.store.getTrades(1000);
    const bundle = buildReportsBundle(trades);
    res.json({ ok: true, summary: bundle, trades: trades.slice(0, 100) });
  });

  router.get('/reports/export/:kind', (req, res) => {
    const kind = String(req.params.kind);
    const trades = orchestrator.store.getTrades(1000);
    if (kind === 'trades') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="apex-trades.csv"');
      res.send(tradesToCsv(trades));
      return;
    }
    if (kind === 'daily') {
      const bundle = buildReportsBundle(trades);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="apex-daily-summary.csv"');
      res.send(dailySummariesToCsv(bundle.daily));
      return;
    }
    if (kind === 'logs' || kind === 'risk') {
      const logs = orchestrator.logger.getRecent(500, kind === 'risk' ? 'risk' : undefined);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="apex-${kind}.csv"`);
      res.send(logsToCsv(logs));
      return;
    }
    res.status(400).json({ ok: false, error: 'Unsupported export type (use trades, daily, logs, or risk)' });
  });

  return router;
}
