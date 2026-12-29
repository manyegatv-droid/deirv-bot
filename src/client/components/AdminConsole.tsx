import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Database, Shield } from 'lucide-react';
import type {
  AuditLogEntry,
  LicenseRecord,
  SubscriptionRecord,
} from '../../server/platformStore';
import { apiUrl } from '../config';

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

export function AdminConsole({ authToken, userRole, onAuthChange }: Props) {
  const [hasAdmin, setHasAdmin] = useState<boolean | null>(null);
  const [ephemeralKeys, setEphemeralKeys] = useState(false);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  // First-run admin claim form
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');

  const loadStatus = useCallback(() => {
    fetch(apiUrl('/api/auth/status'))
      .then((r) => r.json())
      .then((d: { hasAdmin: boolean; ephemeralKeysActive: boolean }) => {
        setHasAdmin(d.hasAdmin);
        setEphemeralKeys(d.ephemeralKeysActive);
      })
      .catch(() => {});
  }, []);

  const loadOverview = useCallback(() => {
    if (!authToken || userRole !== 'admin') return;
    fetch(apiUrl('/api/admin/overview'), {
      headers: { Authorization: `Bearer ${authToken}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: AdminOverview | null) => {
        if (d) setOverview(d);
      })
      .catch(() => {});
  }, [authToken, userRole]);

  useEffect(() => {
    loadStatus();
    loadOverview();
  }, [loadStatus, loadOverview]);

  const handleClaimAdmin = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const res = await fetch(apiUrl('/api/auth/bootstrap-admin'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, fullName, password }),
    });
    const data = (await res.json()) as { ok?: boolean; token?: string; error?: string };
    if (!res.ok || !data.token) {
      setMsg(data.error || 'Could not claim admin account');
      return;
    }
    setPassword('');
    onAuthChange(data.token, 'admin');
    setHasAdmin(true);
    setMsg('First-run admin account created and bootstrap route locked.');
  };

  const handleAdminPost = async (url: string, body?: Record<string, unknown>) => {
    if (!authToken) return;
    const res = await fetch(apiUrl(url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as { filename?: string; message?: string; error?: string };
    setMsg(data.filename ? `Backup saved: ${data.filename}` : data.message || data.error || 'Done');
    loadOverview();
  };

  if (hasAdmin === false) {
    return (
      <div className="max-w-md mx-auto bg-[#111827] border border-slate-800 rounded-md p-6 space-y-4 mt-8">
        <div className="flex items-center gap-2">
          <Shield className="w-4 h-4 text-sky-400" />
          <h2 className="font-display text-lg font-semibold text-slate-100">
            First-Run Admin Setup
          </h2>
        </div>
        <p className="text-xs text-slate-400 leading-relaxed">
          No administrator exists yet. Claim the initial admin account below. This one-time setup
          endpoint locks automatically once claimed.
        </p>
        {msg && <div className="text-xs text-amber-300">{msg}</div>}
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
            placeholder="Admin email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
          />
          <input
            type="password"
            required
            minLength={8}
            placeholder="Strong password (min 8 chars)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full bg-[#0B0F17] border border-slate-700 rounded-md px-3 py-2 text-slate-100"
          />
          <button type="submit" className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-medium rounded-md">
            Initialize Admin Account
          </button>
        </form>
      </div>
    );
  }

  if (userRole !== 'admin') {
    return (
      <div className="max-w-lg mx-auto bg-[#111827] border border-slate-800 rounded-md p-6 text-center space-y-2 mt-8">
        <h2 className="font-display text-base font-semibold text-slate-100">Admin Access Required</h2>
        <p className="text-xs text-slate-400">
          Sign in with an administrator account from the Account tab to manage licenses, subscriptions, and backups.
        </p>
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
              : 'Persistent server encryption keys active.'}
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

      {msg && <div className="bg-[#111827] border border-slate-700 rounded-md px-4 py-2.5 text-xs text-slate-200">{msg}</div>}

      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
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
