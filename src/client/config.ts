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
