import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { KeyRound, LogOut, ShieldCheck, Trash2 } from 'lucide-react';
import type {
  AuditLogEntry,
  DerivVaultEntry,
  LicenseRecord,
  SessionRecord,
  SubscriptionRecord,
} from '../../server/platformStore';
import { safeFetchJson } from '../config';

interface SafeUser {
  id: string;
  email: string;
  fullName: string;
  role: 'customer' | 'admin';
  consent: {
    riskDisclosureAcceptedAt: number | null;
    privacyPolicyAcceptedAt: number | null;
    termsAcceptedAt: number | null;
    kenyaDpaNoticeAcceptedAt: number | null;
  };
}

interface Props {
  authToken: string | null;
  onAuthChange: (token: string | null, user: SafeUser | null) => void;
  preselectedPlanId?: string;
}

export function AccountPortal({ authToken, onAuthChange, preselectedPlanId }: Props) {
  const [mode, setMode] = useState<'login' | 'register'>('register');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const [user, setUser] = useState<SafeUser | null>(null);
  const [license, setLicense] = useState<LicenseRecord | null>(null);
  const [vault, setVault] = useState<Omit<DerivVaultEntry, 'encryptedToken'> | null>(null);
  const [subs, setSubs] = useState<SubscriptionRecord[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [currentSid, setCurrentSid] = useState<string>('');
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  // Deriv token form (NEVER asks for password!)
  const [derivToken, setDerivToken] = useState('');
  const [derivLabel, setDerivLabel] = useState('My Deriv Demo');
  const [derivAppId, setDerivAppId] = useState('1089');
  const [derivVirtual, setDerivVirtual] = useState(true);

  const [verifyKey, setVerifyKey] = useState('');

  const authFetch = useCallback(
    <T = Record<string, unknown>>(url: string, init?: RequestInit) =>
      safeFetchJson<T>(url, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          ...(init?.headers ?? {}),
        },
      }),
    [authToken]
  );

  const loadAccount = useCallback(async () => {
    if (!authToken) {
      setUser(null);
      return;
    }
    const [meRes, sessRes, audRes] = await Promise.all([
      authFetch<{
        user: SafeUser;
        license: LicenseRecord | null;
        derivVault: Omit<DerivVaultEntry, 'encryptedToken'> | null;
        subscriptions: SubscriptionRecord[];
      }>('/api/auth/me'),
      authFetch<{ sessions: SessionRecord[]; currentSessionId: string }>('/api/customer/sessions'),
      authFetch<{ logs: AuditLogEntry[] }>('/api/customer/audit-logs'),
    ]);
    if (!meRes.ok || !meRes.data) {
      onAuthChange(null, null);
      if (meRes.error) setMsg(meRes.error);
      return;
    }
    setUser(meRes.data.user);
    setLicense(meRes.data.license);
    setVault(meRes.data.derivVault);
    setSubs(meRes.data.subscriptions || []);
    onAuthChange(authToken, meRes.data.user);

    if (sessRes.ok && sessRes.data) {
      setSessions(sessRes.data.sessions || []);
      setCurrentSid(sessRes.data.currentSessionId || '');
    }
    if (audRes.ok && audRes.data) {
      setAuditLogs(audRes.data.logs || []);
    }
  }, [authToken, authFetch, onAuthChange]);

  useEffect(() => {
    loadAccount().catch(() => {});
  }, [loadAccount]);

  const handleAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
    const body = mode === 'login' ? { email, password } : { email, fullName, password };
    const res = await safeFetchJson<{ ok?: boolean; token?: string; user?: SafeUser; error?: string }>(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
    if (!res.ok || !res.data?.token || !res.data.user) {
      setMsg(res.error || 'Authentication failed');
      return;
    }
    setPassword('');
    onAuthChange(res.data.token, res.data.user);
    setMsg(mode === 'login' ? 'Signed in securely (in-memory session).' : 'Account created with Starter Demo license.');
  };

  const handleLogout = async () => {
    await authFetch('/api/auth/logout', { method: 'POST' });
    onAuthChange(null, null);
    setUser(null);
    setMsg('Signed out.');
  };

  const handleSaveDeriv = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const res = await authFetch<{ ok?: boolean; error?: string }>('/api/customer/deriv', {
      method: 'POST',
      body: JSON.stringify({
        token: derivToken,
        accountLabel: derivLabel,
        isVirtual: derivVirtual,
        appId: derivAppId,
      }),
    });
    if (!res.ok) {
      setMsg(res.error || 'Failed to save token');
      return;
    }
    setDerivToken('');
    setMsg('Deriv API token encrypted with AES-256-GCM and stored strictly under your account.');
    loadAccount();
  };

  const handleRevokeDeriv = async () => {
    const res = await authFetch<{ message?: string }>('/api/customer/deriv', { method: 'DELETE' });
    setMsg(res.data?.message || res.error || 'Revoked.');
    loadAccount();
  };

  const handleSubscribe = async (planId: string) => {
    const res = await authFetch<{ message?: string; error?: string }>('/api/customer/subscribe', {
      method: 'POST',
      body: JSON.stringify({ planId }),
    });
    setMsg(res.data?.message || res.error || 'Updated subscription.');
    loadAccount();
  };

  const handleVerifyLicense = async (e: FormEvent) => {
    e.preventDefault();
    const res = await authFetch<{ reason?: string; error?: string }>('/api/customer/license/verify', {
      method: 'POST',
      body: JSON.stringify({ key: verifyKey }),
    });
    setMsg(res.data?.reason || res.error || 'Checked.');
  };

  const handleAcceptConsent = async () => {
    const res = await authFetch('/api/customer/consent', { method: 'POST' });
    if (res.ok) {
      setMsg('Recorded risk disclosure, terms, privacy policy, and Kenya DPA 2019 notice acceptance.');
      loadAccount();
    } else if (res.error) {
      setMsg(res.error);
    }
  };

  if (!authToken || !user) {
    return (
      <div className="max-w-md mx-auto bg-[#111827] border border-slate-800 rounded-md p-6 space-y-5 mt-8">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-100">
            {mode === 'register' ? 'Create Customer Account' : 'Customer Sign In'}
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Sessions use in-memory Bearer tokens (never stored in browser localStorage).
          </p>
        </div>

        <div className="flex gap-1 p-1 bg-[#0B0F17] rounded-md text-xs">
          <button
            onClick={() => setMode('register')}
            className={`flex-1 py-1.5 rounded font-medium ${mode === 'register' ? 'bg-slate-800 text-white' : 'text-slate-400'}`}
          >
            Register
          </button>
          <button
            onClick={() => setMode('login')}
            className={`flex-1 py-1.5 rounded font-medium ${mode === 'login' ? 'bg-slate-800 text-white' : 'text-slate-400'}`}
          >
            Sign In
          </button>
        </div>

        {msg && <div className="text-xs text-amber-300 border border-amber-500/30 bg-amber-950/20 px-3 py-2 rounded-md">{msg}</div>}

        <form onSubmit={handleAuthSubmit} className="space-y-3 text-xs">
          {mode === 'register' && (
            <div>
              <label className="block text-slate-400 mb-1">Full Name</label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-400"
              />
            </div>
          )}
          <div>
            <label className="block text-slate-400 mb-1">Email</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-400"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Password (min 8 chars)</label>
            <input
              type="password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-400"
            />
          </div>
          <button
            type="submit"
            className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-medium rounded-md transition-colors"
          >
            {mode === 'register' ? 'Create Account' : 'Sign In'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-100">
            {user.fullName} · {user.email}
          </h2>
          <p className="text-xs text-slate-400 mt-0.5 capitalize">
            Role: {user.role} · Isolated customer workspace
          </p>
        </div>
        <button
          onClick={handleLogout}
          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 rounded-md inline-flex items-center gap-1.5"
        >
          <LogOut className="w-3.5 h-3.5" />
          Sign Out
        </button>
      </div>

      {msg && <div className="bg-[#111827] border border-slate-700 rounded-md px-4 py-2.5 text-xs text-slate-200">{msg}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Encrypted Deriv API Token Vault */}
        <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-4">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-sky-400" />
            <h3 className="font-display text-sm font-semibold text-slate-100">
              Deriv API Token Vault (AES-256-GCM)
            </h3>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            Connect your own least-privilege Deriv API token (Read + Trade scope). APEX never
            requests or stores your Deriv password and never shares tokens across accounts.
          </p>

          {vault ? (
            <div className="border border-slate-800 bg-[#0B0F17] rounded-md p-3.5 space-y-2 text-xs font-mono-data">
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Connected Account</span>
                <span>{vault.accountLabel} ({vault.isVirtual ? 'Demo' : 'Live'})</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Masked Token</span>
                <span>{vault.maskedToken}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">App ID</span>
                <span>{vault.appId}</span>
              </div>
              <button
                onClick={handleRevokeDeriv}
                className="w-full mt-2 py-2 bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/40 text-rose-300 rounded-md text-xs inline-flex items-center justify-center gap-1.5 font-sans"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Revoke & Wipe Token
              </button>
            </div>
          ) : (
            <form onSubmit={handleSaveDeriv} className="space-y-3 text-xs">
              <input
                type="text"
                required
                placeholder="Account label (e.g. Demo VRTC)"
                value={derivLabel}
                onChange={(e) => setDerivLabel(e.target.value)}
                className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
              />
              <input
                type="password"
                required
                placeholder="Deriv API token (never your password)"
                value={derivToken}
                onChange={(e) => setDerivToken(e.target.value)}
                className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
              />
              <div className="flex items-center gap-3">
                <input
                  type="text"
                  value={derivAppId}
                  onChange={(e) => setDerivAppId(e.target.value)}
                  placeholder="App ID"
                  className="w-28 bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 font-mono-data text-slate-100"
                />
                <label className="flex items-center gap-2 text-slate-300">
                  <input
                    type="checkbox"
                    checked={derivVirtual}
                    onChange={(e) => setDerivVirtual(e.target.checked)}
                  />
                  Virtual / Demo token
                </label>
              </div>
              <button
                type="submit"
                className="w-full py-2 bg-sky-600 hover:bg-sky-500 text-white font-medium rounded-md"
              >
                Encrypt & Connect Token
              </button>
            </form>
          )}
        </section>

        {/* License & Subscription */}
        <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <h3 className="font-display text-sm font-semibold text-slate-100">
              License & Subscription
            </h3>
          </div>

          {license ? (
            <div className="border border-slate-800 bg-[#0B0F17] rounded-md p-3.5 text-xs font-mono-data space-y-1.5">
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">License Key</span>
                <span className="text-sky-300">{license.key}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Plan / Status</span>
                <span>{license.planId} · {license.status}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Device Limit</span>
                <span>{license.maxDevices} active session(s)</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400 font-sans">Expires</span>
                <span>{new Date(license.expiresAt).toLocaleDateString()}</span>
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-400">No active license found.</p>
          )}

          <div className="flex flex-wrap gap-2">
            {['demo_starter', 'pro_automation', 'institutional_desk'].map((pid) => (
              <button
                key={pid}
                onClick={() => handleSubscribe(pid)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors ${
                  preselectedPlanId === pid
                    ? 'bg-sky-600 border-sky-500 text-white'
                    : 'bg-[#0B0F17] border-slate-700 text-slate-200 hover:bg-slate-800'
                }`}
              >
                Request {pid.replaceAll('_', ' ')}
              </button>
            ))}
          </div>

          <form onSubmit={handleVerifyLicense} className="flex gap-2 text-xs">
            <input
              type="text"
              placeholder="Verify key (APEX-...)"
              value={verifyKey}
              onChange={(e) => setVerifyKey(e.target.value)}
              className="flex-1 bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-1.5 font-mono-data text-slate-100"
            />
            <button type="submit" className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 rounded-md text-slate-100">
              Verify
            </button>
          </form>

          {subs.length > 0 && (
            <div className="text-[11px] text-slate-400 border-t border-slate-800 pt-2">
              Latest invoice: <span className="font-mono-data">{subs[0].paymentReference}</span> ({subs[0].status})
            </div>
          )}
        </section>
      </div>

      {/* Consent & Sessions */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-3">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Risk Disclosure & Kenya DPA Consent
          </h3>
          <p className="text-xs text-slate-400 leading-relaxed">
            Trading Deriv Accumulators carries a risk of losing your entire stake if a barrier is
            breached. Confirm acceptance of Terms of Service, Privacy Policy, and Kenya Data
            Protection Act (2019) notice.
          </p>
          {user.consent.riskDisclosureAcceptedAt ? (
            <p className="text-xs text-emerald-400">
              Accepted on {new Date(user.consent.riskDisclosureAcceptedAt).toLocaleString()}
            </p>
          ) : (
            <button
              onClick={handleAcceptConsent}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium rounded-md"
            >
              Accept Disclosures & Privacy Notice
            </button>
          )}
        </section>

        <section className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-3">
          <h3 className="font-display text-sm font-semibold text-slate-100">
            Active Sessions ({sessions.filter((s) => !s.revoked).length})
          </h3>
          <div className="divide-y divide-slate-800 text-xs">
            {sessions.slice(0, 5).map((s) => (
              <div key={s.id} className="py-2 flex items-center justify-between gap-2">
                <span className="truncate text-slate-300">
                  {s.id === currentSid ? '(Current) ' : ''}
                  {s.revoked ? '[Revoked] ' : ''}
                  {s.userAgent}
                </span>
                {!s.revoked && (
                  <button
                    onClick={() => authFetch(`/api/customer/sessions/${s.id}`, { method: 'DELETE' }).then(loadAccount)}
                    className="text-rose-400 hover:text-rose-300 shrink-0"
                  >
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Customer Audit Log */}
      <section className="bg-[#111827] border border-slate-800 rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800">
          <h3 className="font-display text-sm font-semibold text-slate-100">Account Audit Trail</h3>
        </div>
        <div className="overflow-x-auto max-h-60">
          <table className="w-full text-left text-xs font-mono-data">
            <tbody className="divide-y divide-slate-800/70">
              {auditLogs.map((a) => (
                <tr key={a.id}>
                  <td className="py-2 px-4 text-slate-500 whitespace-nowrap">
                    {new Date(a.timestamp).toLocaleTimeString()}
                  </td>
                  <td className="py-2 px-4 text-sky-300 whitespace-nowrap">{a.action}</td>
                  <td className="py-2 px-4 text-slate-300 font-sans">{a.details}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
