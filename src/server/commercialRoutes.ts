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
  getKeyDiagnostics,
  isUsingEphemeralKeys,
  safeTimingEqual,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
  type SessionTokenClaims,
} from './crypto';
import { SUBSCRIPTION_PLANS, type PlanTier, type PlatformStore } from './platformStore';
import { createRateLimiter } from './rateLimit';
import { hasValidAdminBearer, hasValidLiveTestKey, isAdminAuthRequired } from './routes';

declare global {
  namespace Express {
    interface Request {
      auth?: SessionTokenClaims;
    }
  }
}

const DEFAULT_INITIAL_ADMIN_EMAIL = 'manyegatv@gmail.com';

function getInitialAdminEmail(): string {
  const configured = (process.env.INITIAL_ADMIN_EMAIL || DEFAULT_INITIAL_ADMIN_EMAIL).trim().toLowerCase();
  return configured || DEFAULT_INITIAL_ADMIN_EMAIL;
}

function validateStrongPassword(password: string): string | null {
  if (password.length < 12) return 'Password must be at least 12 characters long';
  if (!/[a-z]/.test(password)) return 'Password must include a lowercase letter';
  if (!/[A-Z]/.test(password)) return 'Password must include an uppercase letter';
  if (!/[0-9]/.test(password)) return 'Password must include a number';
  if (!/[^A-Za-z0-9]/.test(password)) return 'Password must include a special character';
  return null;
}

const registerSchema = z.object({
  email: z.string().email().max(160),
  fullName: z.string().min(2).max(120),
  password: z.string().min(8).max(128),
});

const bootstrapAdminSchema = z.object({
  email: z.string().email().max(160),
  fullName: z.string().min(2).max(120),
  password: z.string().min(12).max(128),
  setupToken: z.string().max(256).optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(12).max(128),
});

const adminRecoverSchema = z.object({
  email: z.string().email().max(160),
  recoveryCode: z.string().min(16).max(256),
  newPassword: z.string().min(12).max(128),
});

const loginSchema = z.object({
  email: z.string().email().max(160),
  password: z.string().min(1).max(128),
});

const derivVaultSchema = z.object({
  token: z.string().min(8).max(120).regex(/^[A-Za-z0-9_-]+$/, 'Invalid Deriv API token format'),
  accountLabel: z.string().min(2).max(80),
  isVirtual: z.boolean(),
  appId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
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
    const setupToken = (process.env.ADMIN_SETUP_TOKEN || '').trim();
    const recoveryCode = (process.env.ADMIN_RECOVERY_CODE || '').trim();
    const initialEmail = getInitialAdminEmail();
    const adminUser = platformStore.getAdminUser();
    res.json({
      ok: true,
      hasAdmin: Boolean(adminUser),
      initialAdminEmail: initialEmail,
      setupTokenRequired: setupToken.length > 0,
      recoveryConfigured: recoveryCode.length >= 16,
      adminPasscodeConfigured: Boolean(process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.length >= 8),
      ephemeralKeysActive: isUsingEphemeralKeys(),
      keyDiagnostics: getKeyDiagnostics(),
    });
  });

  // --- First-run Super Admin Setup (locked to INITIAL_ADMIN_EMAIL, optional ADMIN_SETUP_TOKEN, never overwrites) ---
  router.post('/auth/bootstrap-admin', authLimiter, (req, res) => {
    if (platformStore.hasAdmin()) {
      res.status(409).json({ ok: false, error: 'Super Administrator account has already been initialized' });
      return;
    }
    const parsed = bootstrapAdminSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'Valid administrator email, name, and strong password (12+ chars) are required',
      });
      return;
    }

    const expectedEmail = getInitialAdminEmail();
    if (parsed.data.email.trim().toLowerCase() !== expectedEmail) {
      res.status(403).json({
        ok: false,
        error: `Initial Super Administrator setup is restricted to ${expectedEmail}`,
      });
      return;
    }

    const requiredSetupToken = (process.env.ADMIN_SETUP_TOKEN || '').trim();
    if (requiredSetupToken.length > 0) {
      const provided = (parsed.data.setupToken || '').trim();
      if (!provided || !safeTimingEqual(provided, requiredSetupToken)) {
        res.status(403).json({
          ok: false,
          error: 'Valid administrator setup token is required',
        });
        return;
      }
    }

    const pwError = validateStrongPassword(parsed.data.password);
    if (pwError) {
      res.status(400).json({ ok: false, error: pwError });
      return;
    }

    const created = platformStore.createUser({
      email: expectedEmail,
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

  // --- Authenticated Password Change (revokes other sessions) ---
  router.post('/auth/change-password', authLimiter, requireAuth, (req, res) => {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Provide current password and new password (12+ chars).' });
      return;
    }
    const user = platformStore.getUserById(req.auth!.uid);
    if (!user) {
      res.status(404).json({ ok: false, error: 'Account not found' });
      return;
    }
    if (!verifyPassword(parsed.data.currentPassword, user.passwordHash)) {
      res.status(401).json({ ok: false, error: 'Current password is incorrect' });
      return;
    }
    const pwError = validateStrongPassword(parsed.data.newPassword);
    if (pwError) {
      res.status(400).json({ ok: false, error: pwError });
      return;
    }
    if (verifyPassword(parsed.data.newPassword, user.passwordHash)) {
      res.status(400).json({ ok: false, error: 'New password must differ from current password' });
      return;
    }
    platformStore.updatePassword(user.id, parsed.data.newPassword, {
      keepSessionId: req.auth!.sid,
      reason: 'password_change',
    });
    res.json({ ok: true, message: 'Password updated and other active sessions revoked.' });
  });

  // --- Protected Admin Password Recovery (requires ADMIN_RECOVERY_CODE >= 16 chars in backend env) ---
  router.post('/auth/admin-recover', authLimiter, (req, res) => {
    const configuredCode = (process.env.ADMIN_RECOVERY_CODE || '').trim();
    if (configuredCode.length < 16) {
      res.status(503).json({
        ok: false,
        error: 'Admin recovery is disabled until ADMIN_RECOVERY_CODE (16+ chars) is set on the backend.',
      });
      return;
    }
    const parsed = adminRecoverSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'Valid admin email, recovery code, and strong new password (12+ chars) are required.',
      });
      return;
    }
    const adminUser = platformStore.getAdminUser();
    if (!adminUser) {
      res.status(404).json({ ok: false, error: 'No administrator account exists yet. Use first-time setup.' });
      return;
    }
    const emailMatches = parsed.data.email.trim().toLowerCase() === adminUser.email.toLowerCase();
    const codeMatches = safeTimingEqual(parsed.data.recoveryCode.trim(), configuredCode);
    if (!emailMatches || !codeMatches) {
      res.status(403).json({ ok: false, error: 'Invalid administrator email or recovery code' });
      return;
    }
    const pwError = validateStrongPassword(parsed.data.newPassword);
    if (pwError) {
      res.status(400).json({ ok: false, error: pwError });
      return;
    }
    platformStore.updatePassword(adminUser.id, parsed.data.newPassword, {
      reason: 'admin_recovery',
    });
    res.json({
      ok: true,
      message: 'Administrator password reset and all previous sessions revoked. Please sign in.',
    });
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

  // --- Phase 2: Local AI Learning & Reporting Endpoints (isolated by DEMO/LIVE account mode) ---
  const resolveMode = (raw: unknown): 'demo' | 'live' =>
    raw === 'live' ? 'live' : raw === 'demo' ? 'demo' : orchestrator.getActiveMode();

  router.get('/learning/report', (req, res) => {
    const mode = resolveMode(req.query.mode);
    const snap = orchestrator.getSnapshot();
    const report = learning.generateReport({
      symbol: snap.symbol,
      ticks: orchestrator.marketData.getTicks(snap.symbol),
      trades: orchestrator.getSlotStore(mode).getTrades(500),
      currentWeights: orchestrator.ensembleEngine.getWeights(),
    });
    res.json({ ok: true, mode, report });
  });

  router.post('/learning/apply-weights', (req, res) => {
    const mode = resolveMode(req.body?.mode ?? req.query.mode);
    if (mode === 'live') {
      if (!orchestrator.config.allowLiveTrading) {
        res.status(403).json({ ok: false, error: 'LIVE trading is disabled by server policy (ALLOW_LIVE_TRADING=false).' });
        return;
      }
      if (!hasValidAdminBearer(req, platformStore) && !hasValidLiveTestKey(req)) {
        res.status(401).json({ ok: false, error: 'Valid X-Live-Test-Key header (or Admin session) required for LIVE actions.' });
        return;
      }
    } else if (isAdminAuthRequired() && !hasValidAdminBearer(req, platformStore)) {
      res.status(401).json({ ok: false, error: 'Operator sign-in required.' });
      return;
    }
    const snap = orchestrator.getSnapshot();
    const report = learning.generateReport({
      symbol: snap.symbol,
      ticks: orchestrator.marketData.getTicks(snap.symbol),
      trades: orchestrator.getSlotStore(mode).getTrades(500),
      currentWeights: orchestrator.ensembleEngine.getWeights(),
    });
    if (!report.weightRecommendation.eligible) {
      res.status(409).json({ ok: false, message: report.weightRecommendation.reason });
      return;
    }
    const updated = orchestrator.ensembleEngine.updateWeights(
      report.weightRecommendation.recommendedWeights
    );
    orchestrator.logger.info('strategy', `Applied conservative adaptive ensemble weights (${mode.toUpperCase()})`, { updated });
    res.json({ ok: true, mode, weights: updated, message: 'Adaptive weights applied within hard safety floors' });
  });

  router.get('/reports/summary', (req, res) => {
    const mode = resolveMode(req.query.mode);
    const trades = orchestrator.getSlotStore(mode).getTrades(1000);
    const bundle = buildReportsBundle(trades);
    res.json({ ok: true, mode, summary: bundle, trades: trades.slice(0, 100) });
  });

  router.get('/reports/export/:kind', (req, res) => {
    const kind = String(req.params.kind);
    const mode = resolveMode(req.query.mode);
    const trades = orchestrator.getSlotStore(mode).getTrades(1000);
    if (kind === 'trades') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="apex-${mode}-trades.csv"`);
      res.send(tradesToCsv(trades));
      return;
    }
    if (kind === 'daily') {
      const bundle = buildReportsBundle(trades);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="apex-${mode}-daily-summary.csv"`);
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
