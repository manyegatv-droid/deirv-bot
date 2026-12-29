/**
 * Public frontend endpoint configuration.
 * ONLY safe, non-secret URL variables (VITE_API_BASE_URL, VITE_WS_URL) are read here.
 * NEVER add DERIV_API_TOKEN, ENCRYPTION_KEY, SESSION_SECRET, or ADMIN_PASSCODE here.
 */
const rawBase = (import.meta.env.VITE_API_BASE_URL ?? '').trim().replace(/\/+$/, '');
const rawWs = (import.meta.env.VITE_WS_URL ?? '').trim();

export const API_BASE_URL = rawBase;

export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return API_BASE_URL ? `${API_BASE_URL}${normalized}` : normalized;
}

export function getWsUrl(): string {
  if (rawWs && (rawWs.startsWith('wss://') || rawWs.startsWith('ws://'))) {
    return rawWs;
  }
  if (API_BASE_URL) {
    try {
      const parsed = new URL(API_BASE_URL);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${parsed.host}/ws`;
    } catch {
      // Fall back to current origin below
    }
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export const IS_SPLIT_DEPLOYMENT = API_BASE_URL.length > 0;

export interface SafeJsonResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
}

/**
 * Safe JSON fetch wrapper that never throws "Unexpected end of JSON input".
 * Handles empty responses, non-JSON error pages (e.g. static Vercel host without VITE_API_BASE_URL),
 * and HTTP errors cleanly.
 */
export async function safeFetchJson<T = Record<string, unknown>>(
  pathOrUrl: string,
  init?: RequestInit
): Promise<SafeJsonResult<T>> {
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : apiUrl(pathOrUrl);
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: `Network error reaching backend API: ${(err as Error).message}`,
    };
  }

  let text = '';
  try {
    text = await res.text();
  } catch (err) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `Failed reading API response (HTTP ${res.status}): ${(err as Error).message}`,
    };
  }

  const trimmed = text.trim();
  if (!trimmed) {
    const hint =
      !API_BASE_URL && typeof window !== 'undefined' && /vercel\.app$/i.test(window.location.hostname)
        ? ' Backend URL is not configured (set VITE_API_BASE_URL to your live Node trading server).'
        : '';
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `Backend returned an empty response (HTTP ${res.status || 'unknown'}).${hint}`,
    };
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let parsed: T | null = null;
  try {
    parsed = JSON.parse(trimmed) as T;
  } catch {
    const isHtml = contentType.includes('text/html') || /^<!doctype html|^<html/i.test(trimmed);
    const hint = isHtml && !API_BASE_URL
      ? ' Received HTML instead of JSON — configure VITE_API_BASE_URL to point to your Node.js backend.'
      : '';
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `Expected JSON from backend but received ${isHtml ? 'HTML' : contentType || 'non-JSON'} (HTTP ${res.status}).${hint}`,
    };
  }

  if (!res.ok) {
    const obj = parsed as Record<string, unknown> | null;
    const msg =
      (typeof obj?.error === 'string' && obj.error) ||
      (typeof obj?.message === 'string' && obj.message) ||
      `Request failed (HTTP ${res.status})`;
    return { ok: false, status: res.status, data: parsed, error: msg };
  }

  return { ok: true, status: res.status, data: parsed, error: null };
}

export interface BackendHealthProbe {
  ok: boolean;
  checkedAt: number;
  latencyMs: number;
  status: number;
  targetUrl: string;
  wsUrl: string;
  apiBaseUrl: string;
  demoVerified: boolean;
  connection: string | null;
  authConnection: string | null;
  error: string | null;
}

export async function probeBackendHealth(): Promise<BackendHealthProbe> {
  const targetUrl = apiUrl('/api/health');
  const wsUrl = getWsUrl();
  const started = performance.now();
  const res = await safeFetchJson<{
    ok?: boolean;
    demoVerified?: boolean;
    connection?: string;
    authConnection?: string;
  }>('/api/health');
  const latencyMs = Math.round(performance.now() - started);

  return {
    ok: res.ok && Boolean(res.data?.ok),
    checkedAt: Date.now(),
    latencyMs,
    status: res.status,
    targetUrl,
    wsUrl,
    apiBaseUrl: API_BASE_URL,
    demoVerified: Boolean(res.data?.demoVerified),
    connection: res.data?.connection ?? null,
    authConnection: res.data?.authConnection ?? null,
    error: res.error,
  };
}


