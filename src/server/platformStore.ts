import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  generateLicenseKey,
  hashPassword,
  maskSecret,
  verifyPassword,
  type EncryptedPayload,
} from './crypto';

export type UserRole = 'customer' | 'admin';
export type PlanTier = 'demo_starter' | 'pro_automation' | 'institutional_desk';

export interface SubscriptionPlan {
  id: PlanTier;
  name: string;
  audience: string;
  priceUsdMonthly: number;
  maxDevices: number;
  maxSymbols: number;
  features: string[];
  disclaimer: string;
}

export const SUBSCRIPTION_PLANS: readonly SubscriptionPlan[] = [
  {
    id: 'demo_starter',
    name: 'Starter Demo',
    audience: 'For evaluating the engine safely on Deriv demo accounts',
    priceUsdMonthly: 0,
    maxDevices: 1,
    maxSymbols: 3,
    features: [
      'Live Deriv WebSocket market data & quality monitor',
      'All 12 independent strategy modules & 80/100 ensemble',
      'Demo-only automated execution with hard risk limits',
      'Local statistical learning report & CSV trade export',
    ],
    disclaimer: 'Free tier. Licensing does not guarantee trading profitability.',
  },
  {
    id: 'pro_automation',
    name: 'Pro Automation',
    audience: 'For disciplined traders running continuous demo or authorized setups',
    priceUsdMonthly: 29,
    maxDevices: 2,
    maxSymbols: 10,
    features: [
      'All Starter Demo capabilities across 10 Volatility indices',
      'Encrypted personal Deriv token vault (AES-256-GCM)',
      'Adaptive correlation weight recommendations & daily reports',
      'Priority support & backup snapshot exports',
    ],
    disclaimer: 'Software subscription fee only — never a promise of returns.',
  },
  {
    id: 'institutional_desk',
    name: 'Institutional Desk',
    audience: 'For trading desks requiring isolated monitoring & audit controls',
    priceUsdMonthly: 99,
    maxDevices: 5,
    maxSymbols: 10,
    features: [
      'Everything in Pro Automation with 5 active session slots',
      'Extended audit-log retention & automated JSON backups',
      'Self-hosted Docker deployment pack & compliance checklist',
      'Dedicated onboarding & configuration review',
    ],
    disclaimer: 'Requires independent regulatory review prior to live capital use.',
  },
] as const;

export interface CustomerUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  passwordHash: string;
  createdAt: number;
  consent: {
    riskDisclosureAcceptedAt: number | null;
    privacyPolicyAcceptedAt: number | null;
    termsAcceptedAt: number | null;
    kenyaDpaNoticeAcceptedAt: number | null;
  };
}

export interface DerivVaultEntry {
  customerId: string;
  accountLabel: string;
  isVirtual: boolean;
  appId: string;
  encryptedToken: EncryptedPayload;
  maskedToken: string;
  connectedAt: number;
  revokedAt: number | null;
}

export interface LicenseRecord {
  id: string;
  key: string;
  customerId: string;
  planId: PlanTier;
  status: 'active' | 'expired' | 'revoked';
  maxDevices: number;
  issuedAt: number;
  expiresAt: number;
}

export interface SubscriptionRecord {
  id: string;
  customerId: string;
  planId: PlanTier;
  status: 'active' | 'pending_payment' | 'expired' | 'cancelled';
  amountUsd: number;
  paymentProvider: 'free_tier' | 'manual_invoice' | 'mpesa_ready' | 'stripe_ready';
  paymentReference: string;
  createdAt: number;
  expiresAt: number;
}

export interface SessionRecord {
  id: string;
  userId: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
}

export interface AuditLogEntry {
  id: string;
  timestamp: number;
  actorUserId: string | null;
  customerId: string | null;
  action: string;
  details: string;
}

interface PlatformData {
  users: CustomerUser[];
  derivVault: DerivVaultEntry[];
  licenses: LicenseRecord[];
  subscriptions: SubscriptionRecord[];
  sessions: SessionRecord[];
  auditLogs: AuditLogEntry[];
  lastSavedAt: number;
}

function emptyPlatform(): PlatformData {
  return {
    users: [],
    derivVault: [],
    licenses: [],
    subscriptions: [],
    sessions: [],
    auditLogs: [],
    lastSavedAt: Date.now(),
  };
}

/**
 * Multi-tenant atomic file store enforcing strict customer data isolation,
 * encrypted Deriv token storage, device/session limits, and audit trails.
 */
export class PlatformStore {
  private readonly dataDir: string | null;
  private readonly filePath: string | null;
  private data: PlatformData;

  constructor(dataDir?: string, filename = 'platform-data.json') {
    if (dataDir) {
      this.dataDir = path.resolve(dataDir);
      fs.mkdirSync(this.dataDir, { recursive: true });
      const resolved = path.resolve(this.dataDir, filename);
      if (!resolved.startsWith(this.dataDir + path.sep)) {
        throw new Error('Invalid platform store path');
      }
      this.filePath = resolved;
      this.data = this.load();
    } else {
      this.dataDir = null;
      this.filePath = null;
      this.data = emptyPlatform();
    }
  }

  private load(): PlatformData {
    if (!this.filePath || !fs.existsSync(this.filePath)) return emptyPlatform();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<PlatformData>;
      return {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        derivVault: Array.isArray(parsed.derivVault) ? parsed.derivVault : [],
        licenses: Array.isArray(parsed.licenses) ? parsed.licenses : [],
        subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
        lastSavedAt: typeof parsed.lastSavedAt === 'number' ? parsed.lastSavedAt : Date.now(),
      };
    } catch {
      return emptyPlatform();
    }
  }

  private save(): void {
    this.data.lastSavedAt = Date.now();
    if (!this.filePath) return;
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  hasAdmin(): boolean {
    return this.data.users.some((u) => u.role === 'admin');
  }

  getAdminUser(): CustomerUser | null {
    return this.data.users.find((u) => u.role === 'admin') ?? null;
  }

  updatePassword(
    userId: string,
    newPassword: string,
    options?: { keepSessionId?: string; reason?: string }
  ): boolean {
    const user = this.getUserById(userId);
    if (!user) return false;
    user.passwordHash = hashPassword(newPassword);
    let revokedCount = 0;
    for (const s of this.data.sessions) {
      if (s.userId === userId && !s.revoked && s.id !== options?.keepSessionId) {
        s.revoked = true;
        revokedCount += 1;
      }
    }
    this.addAudit(
      userId,
      userId,
      options?.reason === 'admin_recovery' ? 'ADMIN_PASSWORD_RECOVERED' : 'PASSWORD_CHANGED',
      `Updated password hash (scrypt) and revoked ${revokedCount} session(s)`
    );
    this.save();
    return true;
  }

  createUser(params: {
    email: string;
    fullName: string;
    password: string;
    role?: UserRole;
  }): { ok: true; user: CustomerUser } | { ok: false; error: string } {
    const email = params.email.trim().toLowerCase();
    if (this.data.users.some((u) => u.email === email)) {
      return { ok: false, error: 'An account with this email already exists' };
    }
    const role: UserRole = params.role ?? 'customer';
    const user: CustomerUser = {
      id: crypto.randomUUID(),
      email,
      fullName: params.fullName.trim().slice(0, 120),
      role,
      passwordHash: hashPassword(params.password),
      createdAt: Date.now(),
      consent: {
        riskDisclosureAcceptedAt: null,
        privacyPolicyAcceptedAt: null,
        termsAcceptedAt: null,
        kenyaDpaNoticeAcceptedAt: null,
      },
    };
    this.data.users.push(user);

    // Issue free Starter Demo license automatically for new customers
    if (role === 'customer') {
      this.issueLicense(user.id, 'demo_starter', 365, null);
    }

    this.addAudit(user.id, user.id, 'USER_REGISTERED', `Created ${role} account (${email})`);
    this.save();
    return { ok: true, user };
  }

  authenticateUser(emailRaw: string, password: string): CustomerUser | null {
    const email = emailRaw.trim().toLowerCase();
    const user = this.data.users.find((u) => u.email === email);
    if (!user) return null;
    if (!verifyPassword(password, user.passwordHash)) return null;
    return user;
  }

  getUserById(id: string): CustomerUser | null {
    return this.data.users.find((u) => u.id === id) ?? null;
  }

  listSafeUsers(): Array<Omit<CustomerUser, 'passwordHash'>> {
    return this.data.users.map(({ passwordHash: _, ...rest }) => rest);
  }

  recordConsent(userId: string): CustomerUser | null {
    const user = this.getUserById(userId);
    if (!user) return null;
    const now = Date.now();
    user.consent = {
      riskDisclosureAcceptedAt: now,
      privacyPolicyAcceptedAt: now,
      termsAcceptedAt: now,
      kenyaDpaNoticeAcceptedAt: now,
    };
    this.addAudit(userId, userId, 'CONSENT_ACCEPTED', 'Accepted risk disclosure, terms, privacy policy, and Kenya DPA notice');
    this.save();
    return user;
  }

  /** Creates a session while enforcing the customer's license maxDevices limit. */
  createSession(userId: string, userAgent: string): { ok: true; session: SessionRecord } | { ok: false; error: string } {
    const user = this.getUserById(userId);
    if (!user) return { ok: false, error: 'User not found' };

    const activeSessions = this.data.sessions.filter((s) => s.userId === userId && !s.revoked);
    const license = this.getActiveLicense(userId);
    const maxDevices = user.role === 'admin' ? 5 : (license?.maxDevices ?? 1);

    if (activeSessions.length >= maxDevices) {
      // Revoke oldest session automatically to keep user able to log in safely without exceeding device cap
      const oldest = [...activeSessions].sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
      if (oldest) {
        oldest.revoked = true;
        this.addAudit(userId, userId, 'SESSION_EVICTED', `Evicted oldest session to enforce device limit (${maxDevices})`);
      }
    }

    const session: SessionRecord = {
      id: crypto.randomUUID(),
      userId,
      userAgent: userAgent.slice(0, 140),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      revoked: false,
    };
    this.data.sessions.push(session);
    this.save();
    return { ok: true, session };
  }

  isSessionValid(sessionId: string, userId: string): boolean {
    const s = this.data.sessions.find((x) => x.id === sessionId && x.userId === userId);
    if (!s || s.revoked) return false;
    s.lastSeenAt = Date.now();
    return true;
  }

  listSessionsForUser(userId: string): SessionRecord[] {
    return this.data.sessions.filter((s) => s.userId === userId).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  revokeSession(sessionId: string, ownerUserId: string): boolean {
    const s = this.data.sessions.find((x) => x.id === sessionId && x.userId === ownerUserId);
    if (!s) return false;
    s.revoked = true;
    this.addAudit(ownerUserId, ownerUserId, 'SESSION_REVOKED', `Revoked session ${sessionId.slice(0, 8)}`);
    this.save();
    return true;
  }

  /** Stores a customer's Deriv API token encrypted with AES-256-GCM. Never accepts passwords. */
  saveDerivToken(params: {
    customerId: string;
    token: string;
    accountLabel: string;
    isVirtual: boolean;
    appId: string;
  }): DerivVaultEntry {
    // Remove previous active entry for this customer (never share across customers)
    this.data.derivVault = this.data.derivVault.filter((e) => e.customerId !== params.customerId);
    const entry: DerivVaultEntry = {
      customerId: params.customerId,
      accountLabel: params.accountLabel.trim().slice(0, 80),
      isVirtual: params.isVirtual,
      appId: params.appId.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || '1089',
      encryptedToken: encryptSecret(params.token.trim()),
      maskedToken: maskSecret(params.token.trim()),
      connectedAt: Date.now(),
      revokedAt: null,
    };
    this.data.derivVault.push(entry);
    this.addAudit(
      params.customerId,
      params.customerId,
      'DERIV_TOKEN_CONNECTED',
      `Stored encrypted ${params.isVirtual ? 'demo' : 'live'} token (${entry.maskedToken})`
    );
    this.save();
    return entry;
  }

  getSafeDerivVault(customerId: string): Omit<DerivVaultEntry, 'encryptedToken'> | null {
    const entry = this.data.derivVault.find((e) => e.customerId === customerId && !e.revokedAt);
    if (!entry) return null;
    const { encryptedToken: _, ...safe } = entry;
    return safe;
  }

  /** Server-internal only — decrypts strictly for the owning customerId. */
  getDecryptedDerivToken(customerId: string): string | null {
    const entry = this.data.derivVault.find((e) => e.customerId === customerId && !e.revokedAt);
    if (!entry) return null;
    return decryptSecret(entry.encryptedToken);
  }

  revokeDerivToken(customerId: string): boolean {
    const before = this.data.derivVault.length;
    this.data.derivVault = this.data.derivVault.filter((e) => e.customerId !== customerId);
    if (this.data.derivVault.length < before) {
      this.addAudit(customerId, customerId, 'DERIV_TOKEN_REVOKED', 'Revoked and wiped stored Deriv API token');
      this.save();
      return true;
    }
    return false;
  }

  issueLicense(customerId: string, planId: PlanTier, durationDays: number, actorId: string | null): LicenseRecord {
    const plan = SUBSCRIPTION_PLANS.find((p) => p.id === planId) ?? SUBSCRIPTION_PLANS[0];
    // Mark older active licenses for this customer expired when issuing a fresh one
    for (const l of this.data.licenses) {
      if (l.customerId === customerId && l.status === 'active') {
        l.status = 'expired';
      }
    }
    const license: LicenseRecord = {
      id: crypto.randomUUID(),
      key: generateLicenseKey(),
      customerId,
      planId,
      status: 'active',
      maxDevices: plan.maxDevices,
      issuedAt: Date.now(),
      expiresAt: Date.now() + durationDays * 86400000,
    };
    this.data.licenses.push(license);
    this.addAudit(actorId, customerId, 'LICENSE_ISSUED', `Issued ${plan.name} license valid ${durationDays}d`);
    this.save();
    return license;
  }

  getActiveLicense(customerId: string): LicenseRecord | null {
    const now = Date.now();
    const list = this.data.licenses
      .filter((l) => l.customerId === customerId)
      .sort((a, b) => b.issuedAt - a.issuedAt);
    for (const l of list) {
      if (l.status === 'active' && now > l.expiresAt) {
        l.status = 'expired';
      }
      if (l.status === 'active') return l;
    }
    return null;
  }

  verifyLicenseKey(key: string, customerId: string): { valid: boolean; reason: string; license: LicenseRecord | null } {
    const lic = this.data.licenses.find((l) => l.key === key.trim().toUpperCase());
    if (!lic) return { valid: false, reason: 'License key not found', license: null };
    if (lic.customerId !== customerId) {
      return { valid: false, reason: 'License belongs to a different account (sharing blocked)', license: null };
    }
    if (lic.status === 'revoked') return { valid: false, reason: 'License has been revoked', license: lic };
    if (Date.now() > lic.expiresAt || lic.status === 'expired') {
      lic.status = 'expired';
      this.save();
      return { valid: false, reason: 'License has expired', license: lic };
    }
    return { valid: true, reason: 'License is active and bound to this account', license: lic };
  }

  revokeLicense(licenseId: string, actorId: string): boolean {
    const lic = this.data.licenses.find((l) => l.id === licenseId);
    if (!lic) return false;
    lic.status = 'revoked';
    this.addAudit(actorId, lic.customerId, 'LICENSE_REVOKED', `Revoked license ${lic.key}`);
    this.save();
    return true;
  }

  listAllLicenses(): LicenseRecord[] {
    return [...this.data.licenses].sort((a, b) => b.issuedAt - a.issuedAt);
  }

  createSubscriptionIntent(customerId: string, planId: PlanTier): SubscriptionRecord {
    const plan = SUBSCRIPTION_PLANS.find((p) => p.id === planId) ?? SUBSCRIPTION_PLANS[0];
    const isFree = plan.priceUsdMonthly === 0;
    const sub: SubscriptionRecord = {
      id: crypto.randomUUID(),
      customerId,
      planId,
      status: isFree ? 'active' : 'pending_payment',
      amountUsd: plan.priceUsdMonthly,
      paymentProvider: isFree ? 'free_tier' : 'manual_invoice',
      paymentReference: `INV-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 86400000,
    };
    this.data.subscriptions.push(sub);
    if (isFree) {
      this.issueLicense(customerId, planId, 365, customerId);
    }
    this.addAudit(
      customerId,
      customerId,
      'SUBSCRIPTION_CREATED',
      `Created ${plan.name} subscription (${sub.status}, ref=${sub.paymentReference})`
    );
    this.save();
    return sub;
  }

  activateSubscription(subscriptionId: string, actorId: string): SubscriptionRecord | null {
    const sub = this.data.subscriptions.find((s) => s.id === subscriptionId);
    if (!sub) return null;
    sub.status = 'active';
    sub.expiresAt = Date.now() + 30 * 86400000;
    this.issueLicense(sub.customerId, sub.planId, 30, actorId);
    this.addAudit(actorId, sub.customerId, 'SUBSCRIPTION_ACTIVATED', `Activated subscription ${sub.paymentReference}`);
    this.save();
    return sub;
  }

  listSubscriptionsForCustomer(customerId: string): SubscriptionRecord[] {
    return this.data.subscriptions
      .filter((s) => s.customerId === customerId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  listAllSubscriptions(): SubscriptionRecord[] {
    return [...this.data.subscriptions].sort((a, b) => b.createdAt - a.createdAt);
  }

  addAudit(actorUserId: string | null, customerId: string | null, action: string, details: string): void {
    this.data.auditLogs.push({
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      actorUserId,
      customerId,
      action,
      details,
    });
    if (this.data.auditLogs.length > 2000) {
      this.data.auditLogs.splice(0, this.data.auditLogs.length - 2000);
    }
  }

  listAuditLogsForCustomer(customerId: string, limit = 80): AuditLogEntry[] {
    return this.data.auditLogs
      .filter((a) => a.customerId === customerId)
      .slice(-limit)
      .reverse();
  }

  listAllAuditLogs(limit = 150): AuditLogEntry[] {
    return this.data.auditLogs.slice(-limit).reverse();
  }

  createBackup(): { ok: boolean; filename: string; path: string } {
    if (!this.dataDir) {
      return { ok: false, filename: '', path: '' };
    }
    const backupDir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `apex-backup-${stamp}.json`;
    const target = path.resolve(backupDir, filename);
    if (!target.startsWith(path.resolve(backupDir) + path.sep)) {
      throw new Error('Invalid backup path');
    }
    fs.writeFileSync(target, JSON.stringify(this.data, null, 2), 'utf8');
    this.addAudit(null, null, 'BACKUP_CREATED', `Created encrypted-at-rest snapshot ${filename}`);
    this.save();
    return { ok: true, filename, path: target };
  }
}
