import type { TradingMode } from '../shared/types';

export interface DerivOptionsAccount {
  accountId: string;
  accountType: string;
  currency: string;
  status: string;
}

export interface DerivOtpSessionResult {
  ok: true;
  mode: TradingMode;
  account: DerivOptionsAccount;
  wsUrl: string;
}

export interface DerivOtpSessionFailure {
  ok: false;
  reason:
    | 'rejected_live'
    | 'rejected_wrong_type'
    | 'unauthorized'
    | 'no_accounts'
    | 'http_error'
    | 'invalid_response';
  status?: number;
  message: string;
}

/**
 * Authenticates via Deriv's current REST-to-OTP Options API flow for EITHER
 * strictly 'demo' OR strictly 'live' ('real') accounts:
 * 1) GET {restBaseUrl}/trading/v1/options/accounts
 * 2) Filters strictly by account_type ('demo' for demo mode, 'real' for live mode)
 * 3) POST {restBaseUrl}/trading/v1/options/accounts/{accountId}/otp
 * 4) Confirms returned WebSocket URL matches target mode (/ws/demo vs /ws/real)
 *
 * Tokens and OTP URLs are NEVER logged or returned to browsers.
 */
export async function createDerivOtpSession(params: {
  targetMode: TradingMode;
  restBaseUrl: string;
  appId: string;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<DerivOtpSessionResult | DerivOtpSessionFailure> {
  const fetchFn = params.fetchImpl ?? fetch;
  const baseUrl = params.restBaseUrl.replace(/\/+$/, '');
  const expectedType = params.targetMode === 'live' ? 'real' : 'demo';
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
      message: `Deriv REST auth rejected (HTTP ${accountsRes.status}). Verify ${params.targetMode.toUpperCase()} token type, Trade scope, and Deriv-App-ID.`,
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
      message: `No Deriv Options accounts found for this ${params.targetMode.toUpperCase()} token`,
    };
  }

  // Hard cross-mode security filter:
  // - DEMO slot accepts ONLY account_type === 'demo'
  // - LIVE slot accepts ONLY account_type === 'real'
  const matched = parsedAccounts.find(
    (a) => a.accountType.toLowerCase() === expectedType && a.status.toLowerCase() !== 'disabled'
  );
  if (!matched) {
    if (params.targetMode === 'demo') {
      return {
        ok: false,
        reason: 'rejected_live',
        message: 'Only non-demo Deriv accounts were returned for the DEMO slot. Rejected by cross-mode safety lock.',
      };
    }
    return {
      ok: false,
      reason: 'rejected_wrong_type',
      message: 'Only DEMO Deriv accounts were returned for the LIVE slot. Use a real-money account token.',
    };
  }

  let otpRes: Response;
  try {
    otpRes = await fetchFn(
      `${baseUrl}/trading/v1/options/accounts/${encodeURIComponent(matched.accountId)}/otp`,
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
      message: `Deriv ${params.targetMode.toUpperCase()} OTP request failed: ${(err as Error).message}`,
    };
  }

  if (!otpRes.ok) {
    return {
      ok: false,
      reason: otpRes.status === 401 || otpRes.status === 403 ? 'unauthorized' : 'http_error',
      status: otpRes.status,
      message: `Deriv ${params.targetMode.toUpperCase()} OTP request returned HTTP ${otpRes.status}`,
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

  const wsUrl = extractOtpWsUrl(rawOtp, baseUrl, params.targetMode);
  if (!wsUrl) {
    return {
      ok: false,
      reason: 'invalid_response',
      message: `Deriv OTP response did not contain a valid ${params.targetMode.toUpperCase()} WebSocket URL or OTP token`,
    };
  }

  // Strict endpoint verification preventing cross-mode WS routing
  if (params.targetMode === 'demo' && /\/ws\/real(\?|$)/i.test(wsUrl)) {
    return {
      ok: false,
      reason: 'rejected_live',
      message: 'Deriv OTP returned a real-account WebSocket URL for DEMO slot — blocked by cross-mode safety lock.',
    };
  }
  if (params.targetMode === 'live' && /\/ws\/demo(\?|$)/i.test(wsUrl)) {
    return {
      ok: false,
      reason: 'rejected_wrong_type',
      message: 'Deriv OTP returned a demo WebSocket URL for LIVE slot — blocked by cross-mode safety lock.',
    };
  }

  return { ok: true, mode: params.targetMode, account: matched, wsUrl };
}

/** Backwards-compatible strict DEMO-only wrapper */
export async function createDerivDemoOtpSession(params: {
  restBaseUrl: string;
  appId: string;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<DerivOtpSessionResult | DerivOtpSessionFailure> {
  return createDerivOtpSession({ ...params, targetMode: 'demo' });
}

function extractAccounts(raw: unknown): DerivOptionsAccount[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.accounts)) arr = obj.accounts;
    else if (Array.isArray(obj.data)) arr = obj.data;
    else if (
      obj.data &&
      typeof obj.data === 'object' &&
      Array.isArray((obj.data as Record<string, unknown>).accounts)
    ) {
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

function extractOtpWsUrl(raw: unknown, restBaseUrl: string, targetMode: TradingMode): string | null {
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
      const segment = targetMode === 'live' ? 'real' : 'demo';
      return `${wsProto}//${parsed.host}/trading/v1/options/ws/${segment}?otp=${encodeURIComponent(otp)}`;
    } catch {
      return null;
    }
  }

  return null;
}
