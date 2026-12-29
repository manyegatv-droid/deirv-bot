import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Database, KeyRound, Shield } from 'lucide-react';
import type {
  AuditLogEntry,
  LicenseRecord,
  SubscriptionRecord,
} from '../../server/platformStore';
import { safeFetchJson } from '../config';

interface Props {
  authToken: string | null;
  userRole: 'customer' | 'admin' | null;
  onAuthChange: (token: string | null, role: 'customer' | 'admin' | null) => void;
}

interface AdminOverview {
  counts: { customers: number; activeLicenses: number; pendingSubscriptions: number };
  users: Array<{ id: string; email: string; fullName: string; role: string }>;
  licenses: LicenseRecord[];
  subscriptions: SubscriptionRecord[];
  auditLogs: AuditLogEntry[];
}

interface KeyDiagnostics {
  sessionSecretConfigured: boolean;
  encryptionKeyConfigured: boolean;
  encryptionKeyFormat: string;
  ephemeralKeysActive: boolean;
}

interface AuthStatusResponse {
  hasAdmin: boolean;
  initialAdminEmail?: string;
  setupTokenRequired?: boolean;
  recoveryConfigured?: boolean;
  ephemeralKeysActive: boolean;
  keyDiagnostics?: KeyDiagnostics;
}

export function AdminConsole({ authToken, userRole, onAuthChange }: Props) {
  const [hasAdmin, setHasAdmin] = useState<boolean | null>(null);
  const [initialAdminEmail, setInitialAdminEmail] = useState('manyegatv@gmail.com');
  const [setupTokenRequired, setSetupTokenRequired] = useState(false);
  const [recoveryConfigured, setRecoveryConfigured] = useState(false);
  const [keyDiagnostics, setKeyDiagnostics] = useState<KeyDiagnostics | null>(null);
  const [ephemeralKeys, setEphemeralKeys] = useState(false);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  // First-run Super Admin setup form
  const [email, setEmail] = useState('manyegatv@gmail.com');
  const [fullName, setFullName] = useState('Super Administrator');
  const [password, setPassword] = useState('');
  const [setupToken, setSetupToken] = useState('');

  // Admin Sign In / Recovery forms
  const [showRecovery, setShowRecovery] = useState(false);
  const [loginEmail, setLoginEmail] = useState('manyegatv@gmail.com');
  const [loginPassword, setLoginPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryNewPassword, setRecoveryNewPassword] = useState('');

  // Authenticated password change form
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');

  const loadStatus = useCallback(async () => {
    setStatusError(null);
    const res = await safeFetchJson<AuthStatusResponse>('/api/auth/status');
    if (!res.ok || !res.data) {
      setStatusError(res.error || 'Unable to reach backend authentication status endpoint.');
      return;
    }
    setHasAdmin(Boolean(res.data.hasAdmin));
    if (res.data.initialAdminEmail) {
      setInitialAdminEmail(res.data.initialAdminEmail);
      setEmail(res.data.initialAdminEmail);
      setLoginEmail(res.data.initialAdminEmail);
    }
    setSetupTokenRequired(Boolean(res.data.setupTokenRequired));
    setRecoveryConfigured(Boolean(res.data.recoveryConfigured));
    setEphemeralKeys(Boolean(res.data.ephemeralKeysActive));
    setKeyDiagnostics(res.data.keyDiagnostics ?? null);
  }, []);

  const loadOverview = useCallback(async () => {
    if (!authToken || userRole !== 'admin') return;
    const res = await safeFetchJson<AdminOverview>('/api/admin/overview', {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (res.ok && res.data) {
      setOverview(res.data);
    }
  }, [authToken, userRole]);

  useEffect(() => {
    loadStatus();
    loadOverview();
  }, [loadStatus, loadOverview]);

  const handleClaimAdmin = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const res = await safeFetchJson<{ ok?: boolean; token?: string; error?: string }>(
      '/api/auth/bootstrap-admin',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          fullName,
          password,
          ...(setupToken.trim() ? { setupToken: setupToken.trim() } : {}),
        }),
      }
    );
    if (!res.ok || !res.data?.token) {
      setMsg(res.error || 'Could not initialize Super Administrator account');
      return;
    }
    setPassword('');
    setSetupToken('');
    onAuthChange(res.data.token, 'admin');
    setHasAdmin(true);
    setMsg('Super Administrator initialized and first-time setup route locked.');
  };

  const handleAdminLogin = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const res = await safeFetchJson<{
      ok?: boolean;
      token?: string;
      user?: { role: 'customer' | 'admin' };
      error?: string;
    }>('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: loginEmail, password: loginPassword }),
    });
    setLoginPassword('');
    if (!res.ok || !res.data?.token || !res.data.user) {
      setMsg(res.error || 'Sign in failed');
      return;
    }
    if (res.data.user.role !== 'admin') {
      setMsg('Signed in account does not have Administrator privileges.');
      return;
    }
    onAuthChange(res.data.token, 'admin');
    setMsg('Signed in to Admin Console (in-memory session).');
  };

  const handleRecoverPassword = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const res = await safeFetchJson<{ ok?: boolean; message?: string; error?: string }>(
      '/api/auth/admin-recover',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: loginEmail,
          recoveryCode,
          newPassword: recoveryNewPassword,
        }),
      }
    );
    setRecoveryCode('');
    setRecoveryNewPassword('');
    if (!res.ok) {
      setMsg(res.error || 'Recovery failed');
      return;
    }
    setShowRecovery(false);
    setMsg(res.data?.message || 'Password recovered. Sign in with your new password.');
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!authToken) return;
    setMsg(null);
    const res = await safeFetchJson<{ ok?: boolean; message?: string; error?: string }>(
      '/api/auth/change-password',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ currentPassword, newPassword }),
      }
    );
    setCurrentPassword('');
    setNewPassword('');
    setMsg(res.ok ? res.data?.message || 'Password changed.' : res.error || 'Password change failed.');
  };

  const handleAdminPost = async (url: string, body?: Record<string, unknown>) => {
    if (!authToken) return;
    const res = await safeFetchJson<{ filename?: string; message?: string; error?: string }>(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      setMsg(res.error || 'Admin action failed');
    } else {
      setMsg(
        res.data?.filename
          ? `Backup saved: ${res.data.filename}`
          : res.data?.message || 'Action completed'
      );
    }
    loadOverview();
  };

  if (statusError) {
    return (
      <div className="max-w-lg mx-auto bg-[#111827] border border-amber-500/40 rounded-md p-6 space-y-3 mt-8">
        <div className="flex items-center gap-2 text-amber-300">
          <Shield className="w-4 h-4" />
          <h2 className="font-display text-base font-semibold">Backend Connection Required</h2>
        </div>
        <p className="text-xs text-slate-300 leading-relaxed">{statusError}</p>
        <button
          onClick={loadStatus}
          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 rounded-md"
        >
          Retry Connection
        </button>
      </div>
    );
  }

  if (hasAdmin === false) {
    return (
      <div className="max-w-md mx-auto bg-[#111827] border border-slate-800 rounded-md p-6 space-y-4 mt-8">
        <div className="flex items-center gap-2">
          <Shield className="w-4 h-4 text-sky-400" />
          <h2 className="font-display text-lg font-semibold text-slate-100">
            First-Run Super Admin Setup
          </h2>
        </div>
        <p className="text-xs text-slate-400 leading-relaxed">
          Restricted strictly to <span className="font-mono-data text-slate-200">{initialAdminEmail}</span>.
          Passwords are hashed with scrypt and this one-time endpoint locks permanently once initialized.
        </p>
        {msg && (
          <div className="text-xs text-amber-300 border border-amber-500/30 bg-amber-950/20 px-3 py-2 rounded-md">
            {msg}
          </div>
        )}
        <form onSubmit={handleClaimAdmin} className="space-y-3 text-xs">
          <input
            type="text"
            required
            placeholder="Admin full name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
          />
          <input
            type="email"
            required
            placeholder="Authorized admin email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
          />
          <input
            type="password"
            required
            minLength={12}
            placeholder="Strong password (12+ chars, A-z, 0-9, symbol)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
          />
          {setupTokenRequired && (
            <input
              type="password"
              required
              placeholder="Backend ADMIN_SETUP_TOKEN"
              value={setupToken}
              onChange={(e) => setSetupToken(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
            />
          )}
          <button
            type="submit"
            className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-medium rounded-md"
          >
            Initialize Super Admin
          </button>
        </form>
      </div>
    );
  }

  if (userRole !== 'admin') {
    return (
      <div className="max-w-md mx-auto bg-[#111827] border border-slate-800 rounded-md p-6 space-y-4 mt-8">
        <div className="flex items-center gap-2">
          <Shield className="w-4 h-4 text-sky-400" />
          <h2 className="font-display text-base font-semibold text-slate-100">
            {showRecovery ? 'Admin Password Recovery' : 'Administrator Sign In'}
          </h2>
        </div>
        <p className="text-xs text-slate-400">
          {showRecovery
            ? recoveryConfigured
              ? 'Enter the backend ADMIN_RECOVERY_CODE and a new strong password (12+ chars). All previous sessions will be revoked.'
              : 'Recovery requires setting ADMIN_RECOVERY_CODE (16+ chars) in the backend environment.'
            : 'Trading controls, demo verification, and admin operations require server-side administrator authentication.'}
        </p>
        {msg && (
          <div className="text-xs text-amber-300 border border-amber-500/30 bg-amber-950/20 px-3 py-2 rounded-md">
            {msg}
          </div>
        )}

        {!showRecovery ? (
          <form onSubmit={handleAdminLogin} className="space-y-3 text-xs">
            <input
              type="email"
              required
              placeholder="Admin email"
              value={loginEmail}
              onChange={(e) => setLoginEmail(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
            />
            <input
              type="password"
              required
              placeholder="Administrator password"
              value={loginPassword}
              onChange={(e) => setLoginPassword(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
            />
            <button
              type="submit"
              className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-medium rounded-md"
            >
              Sign In as Admin
            </button>
            <button
              type="button"
              onClick={() => {
                setMsg(null);
                setShowRecovery(true);
              }}
              className="w-full py-1.5 text-slate-400 hover:text-slate-200 text-xs"
            >
              Forgot admin password? Use recovery code
            </button>
          </form>
        ) : (
          <form onSubmit={handleRecoverPassword} className="space-y-3 text-xs">
            <input
              type="email"
              required
              placeholder="Admin email"
              value={loginEmail}
              onChange={(e) => setLoginEmail(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
            />
            <input
              type="password"
              required
              minLength={16}
              placeholder="Backend ADMIN_RECOVERY_CODE"
              value={recoveryCode}
              onChange={(e) => setRecoveryCode(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
            />
            <input
              type="password"
              required
              minLength={12}
              placeholder="New strong password (12+ chars)"
              value={recoveryNewPassword}
              onChange={(e) => setRecoveryNewPassword(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
            />
            <button
              type="submit"
              className="w-full py-2.5 bg-amber-600 hover:bg-amber-500 text-white font-medium rounded-md"
            >
              Reset Admin Password
            </button>
            <button
              type="button"
              onClick={() => {
                setMsg(null);
                setShowRecovery(false);
              }}
              className="w-full py-1.5 text-slate-400 hover:text-slate-200 text-xs"
            >
              Back to sign in
            </button>
          </form>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-100">Admin Console</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            {ephemeralKeys
              ? 'Warning: Set SESSION_SECRET and ENCRYPTION_KEY in server env before production launch.'
              : `Persistent server encryption keys active (${keyDiagnostics?.encryptionKeyFormat || 'configured'}).`}
          </p>
        </div>
        <button
          onClick={() => handleAdminPost('/api/admin/backup')}
          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 rounded-md inline-flex items-center gap-1.5"
        >
          <Database className="w-3.5 h-3.5" />
          Create Backup Snapshot
        </button>
      </div>

      {msg && (
        <div className="bg-[#111827] border border-slate-700 rounded-md px-4 py-2.5 text-xs text-slate-200">
          {msg}
        </div>
      )}

      <section className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Customers</div>
          <div className="text-2xl font-mono-data font-semibold mt-1">{overview?.counts.customers ?? 0}</div>
        </div>
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Active Licenses</div>
          <div className="text-2xl font-mono-data font-semibold mt-1">{overview?.counts.activeLicenses ?? 0}</div>
        </div>
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Pending Subscriptions</div>
          <div className="text-2xl font-mono-data font-semibold mt-1">{overview?.counts.pendingSubscriptions ?? 0}</div>
        </div>
        <div className="bg-[#111827] border border-slate-800 rounded-md p-4">
          <div className="text-xs text-slate-400">Key Security</div>
          <div className="text-xs font-mono-data text-slate-200 mt-1.5 space-y-0.5">
            <div>Session: {keyDiagnostics?.sessionSecretConfigured ? 'configured' : 'ephemeral'}</div>
            <div>Vault: {keyDiagnostics?.encryptionKeyFormat ?? 'unknown'}</div>
          </div>
        </div>
      </section>

      <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-3">
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-sky-400" />
          <h3 className="font-display text-sm font-semibold text-slate-100">Change Admin Password</h3>
        </div>
        <form onSubmit={handleChangePassword} className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <input
            type="password"
            required
            placeholder="Current password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
          />
          <input
            type="password"
            required
            minLength={12}
            placeholder="New strong password (12+ chars)"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
          />
          <button
            type="submit"
            className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white font-medium rounded-md"
          >
            Update Password &amp; Revoke Others
          </button>
        </form>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-100">Licenses</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono-data">
              <tbody className="divide-y divide-slate-800/70">
                {(overview?.licenses ?? []).map((l) => (
                  <tr key={l.id}>
                    <td className="py-2.5 px-4 text-sky-300">{l.key}</td>
                    <td className="py-2.5 px-4 text-slate-300">{l.planId} · {l.status}</td>
                    <td className="py-2.5 px-4 text-right font-sans">
                      {l.status === 'active' && (
                        <button
                          onClick={() => handleAdminPost(`/api/admin/licenses/${l.id}/revoke`)}
                          className="text-rose-400 hover:text-rose-300"
                        >
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-100">Subscriptions</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono-data">
              <tbody className="divide-y divide-slate-800/70">
                {(overview?.subscriptions ?? []).map((s) => (
                  <tr key={s.id}>
                    <td className="py-2.5 px-4 text-slate-200">{s.paymentReference}</td>
                    <td className="py-2.5 px-4 text-slate-300">{s.planId} · {s.status}</td>
                    <td className="py-2.5 px-4 text-right font-sans">
                      {s.status === 'pending_payment' && (
                        <button
                          onClick={() => handleAdminPost(`/api/admin/subscriptions/${s.id}/activate`)}
                          className="text-emerald-400 hover:text-emerald-300"
                        >
                          Activate
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {(overview?.subscriptions ?? []).length === 0 && (
                  <tr>
                    <td colSpan={3} className="py-8 text-center text-slate-500 font-sans">
                      No subscription invoices yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
