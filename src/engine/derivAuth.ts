export interface DerivOptionsAccount {
  accountId: string;
  accountType: string;
  currency: string;
  status: string;
}

export interface DerivOtpSessionResult {
  ok: true;
  account: DerivOptionsAccount;
  wsUrl: string;
}

export interface DerivOtpSessionFailure {
  ok: false;
  reason: 'rejected_live' | 'unauthorized' | 'no_accounts' | 'http_error' | 'invalid_response';
  status?: number;
  message: string;
}

/**
 * Authenticates via Deriv's current REST-to-OTP Options API flow:
 * 1) GET {restBaseUrl}/trading/v1/options/accounts
 * 2) Selects strictly a DEMO account (account_type === 'demo')
 * 3) POST {restBaseUrl}/trading/v1/options/accounts/{accountId}/otp
 *
 * Tokens and OTP URLs are NEVER logged or returned to browsers.
 */
export async function createDerivDemoOtpSession(params: {
  restBaseUrl: string;
  appId: string;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<DerivOtpSessionResult | DerivOtpSessionFailure> {
  const fetchFn = params.fetchImpl ?? fetch;
  const baseUrl = params.restBaseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.token.trim()}`,
    'Deriv-App-ID': params.appId.trim(),
    Accept: 'application/json',
  };

  let accountsRes: Response;
  try {
    accountsRes = await fetchFn(`${baseUrl}/trading/v1/options/accounts`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    return {
      ok: false,
      reason: 'http_error',
      message: `Deriv accounts request failed: ${(err as Error).message}`,
    };
  }

  if (accountsRes.status === 401 || accountsRes.status === 403) {
    return {
      ok: false,
      reason: 'unauthorized',
      status: accountsRes.status,
      message: `Deriv REST auth rejected (HTTP ${accountsRes.status}). Verify token type, Trade scope, and Deriv-App-ID.`,
    };
  }

  if (!accountsRes.ok) {
    return {
      ok: false,
      reason: 'http_error',
      status: accountsRes.status,
      message: `Deriv accounts endpoint returned HTTP ${accountsRes.status}`,
    };
  }

  let rawAccounts: unknown;
  try {
    rawAccounts = await accountsRes.json();
  } catch {
    return {
      ok: false,
      reason: 'invalid_response',
      message: 'Deriv accounts endpoint returned invalid JSON',
    };
  }

  const parsedAccounts = extractAccounts(rawAccounts);
  if (parsedAccounts.length === 0) {
    return {
      ok: false,
      reason: 'no_accounts',
      message: 'No Deriv Options accounts found for this token',
    };
  }

  // Hard security filter: ONLY demo accounts are eligible. Real accounts are never selected.
  const demoAccount = parsedAccounts.find(
    (a) => a.accountType.toLowerCase() === 'demo' && a.status.toLowerCase() !== 'disabled'
  );
  if (!demoAccount) {
    return {
      ok: false,
      reason: 'rejected_live',
      message: 'Only non-demo Deriv accounts were returned. Real-money execution is permanently disabled.',
    };
  }

  let otpRes: Response;
  try {
    otpRes = await fetchFn(
      `${baseUrl}/trading/v1/options/accounts/${encodeURIComponent(demoAccount.accountId)}/otp`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10000),
      }
    );
  } catch (err) {
    return {
      ok: false,
      reason: 'http_error',
      message: `Deriv OTP request failed: ${(err as Error).message}`,
    };
  }

  if (!otpRes.ok) {
    return {
      ok: false,
      reason: otpRes.status === 401 || otpRes.status === 403 ? 'unauthorized' : 'http_error',
      status: otpRes.status,
      message: `Deriv demo OTP request returned HTTP ${otpRes.status}`,
    };
  }

  let rawOtp: unknown;
  try {
    rawOtp = await otpRes.json();
  } catch {
    return {
      ok: false,
      reason: 'invalid_response',
      message: 'Deriv OTP endpoint returned invalid JSON',
    };
  }

  const wsUrl = extractOtpWsUrl(rawOtp, baseUrl);
  if (!wsUrl) {
    return {
      ok: false,
      reason: 'invalid_response',
      message: 'Deriv OTP response did not contain a valid demo WebSocket URL or OTP token',
    };
  }

  // Safety check: confirm OTP WebSocket URL targets demo path, never /real
  if (/\/ws\/real(\?|$)/i.test(wsUrl)) {
    return {
      ok: false,
      reason: 'rejected_live',
      message: 'Deriv OTP returned a real-account WebSocket URL — blocked by demo-only safety lock.',
    };
  }

  return { ok: true, account: demoAccount, wsUrl };
}

function extractAccounts(raw: unknown): DerivOptionsAccount[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.accounts)) arr = obj.accounts;
    else if (Array.isArray(obj.data)) arr = obj.data;
    else if (obj.data && typeof obj.data === 'object' && Array.isArray((obj.data as Record<string, unknown>).accounts)) {
      arr = (obj.data as Record<string, unknown>).accounts as unknown[];
    }
  }

  return arr
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      accountId: String(item.account_id ?? item.id ?? ''),
      accountType: String(item.account_type ?? item.type ?? ''),
      currency: String(item.currency ?? 'USD'),
      status: String(item.status ?? 'enabled'),
    }))
    .filter((a) => a.accountId.length > 0);
}

function extractOtpWsUrl(raw: unknown, restBaseUrl: string): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj;

  const directUrl =
    (typeof data.url === 'string' && data.url) ||
    (typeof data.ws_url === 'string' && data.ws_url) ||
    (typeof obj.url === 'string' && obj.url) ||
    '';

  if (directUrl && (directUrl.startsWith('wss://') || directUrl.startsWith('ws://'))) {
    return directUrl;
  }

  const otp =
    (typeof data.otp === 'string' && data.otp) ||
    (typeof obj.otp === 'string' && obj.otp) ||
    '';

  if (otp) {
    try {
      const parsed = new URL(restBaseUrl);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${parsed.host}/trading/v1/options/ws/demo?otp=${encodeURIComponent(otp)}`;
    } catch {
      return null;
    }
  }

  return null;
}
