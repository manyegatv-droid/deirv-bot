import crypto from 'node:crypto';

// Runtime-only fallback keys (never hardcoded literals, never written to disk)
const fallbackSessionSecret = crypto.randomBytes(32);
const fallbackEncryptionKey = crypto.randomBytes(32);

export type EncryptionKeyFormat = 'hex_32b' | 'base64_32b' | 'passphrase_sha256' | 'ephemeral';

export interface KeyDiagnostics {
  sessionSecretConfigured: boolean;
  encryptionKeyConfigured: boolean;
  encryptionKeyFormat: EncryptionKeyFormat;
  ephemeralKeysActive: boolean;
}

function parseEncryptionKey(raw: string | undefined): { key: Buffer | null; format: EncryptionKeyFormat } {
  const val = (raw || '').trim();
  if (!val) return { key: null, format: 'ephemeral' };

  // 1) 64-character hex string => exact 32 bytes
  if (/^[0-9a-fA-F]{64}$/.test(val)) {
    return { key: Buffer.from(val, 'hex'), format: 'hex_32b' };
  }

  // 2) Standard/URL base64 decoding to exact 32 bytes
  if (/^[A-Za-z0-9+/=_-]{43,44}$/.test(val)) {
    try {
      const normalized = val.replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(normalized, 'base64');
      if (decoded.length === 32) {
        return { key: decoded, format: 'base64_32b' };
      }
    } catch {
      // Fall through to passphrase check
    }
  }

  // 3) Strong passphrase (16+ chars) => SHA-256 derived 32-byte key
  if (val.length >= 16) {
    return { key: crypto.createHash('sha256').update(val).digest(), format: 'passphrase_sha256' };
  }

  return { key: null, format: 'ephemeral' };
}

function getSessionSecret(): Buffer {
  const envVal = (process.env.SESSION_SECRET || '').trim();
  if (envVal.length >= 16) {
    return crypto.createHash('sha256').update(envVal).digest();
  }
  return fallbackSessionSecret;
}

function getEncryptionKey(): Buffer {
  const parsed = parseEncryptionKey(process.env.ENCRYPTION_KEY);
  return parsed.key ?? fallbackEncryptionKey;
}

export function getKeyDiagnostics(): KeyDiagnostics {
  const sessionSecretConfigured = (process.env.SESSION_SECRET || '').trim().length >= 16;
  const enc = parseEncryptionKey(process.env.ENCRYPTION_KEY);
  const encryptionKeyConfigured = enc.key !== null;
  return {
    sessionSecretConfigured,
    encryptionKeyConfigured,
    encryptionKeyFormat: enc.format,
    ephemeralKeysActive: !sessionSecretConfigured || !encryptionKeyConfigured,
  };
}

export function isUsingEphemeralKeys(): boolean {
  return getKeyDiagnostics().ephemeralKeysActive;
}

/** Constant-time string comparison via SHA-256 digest to avoid leaking length or prefix. */
export function safeTimingEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/** Hashes passwords with Node's native scrypt and a unique 16-byte random salt. */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export interface EncryptedPayload {
  iv: string;
  tag: string;
  ciphertext: string;
  alg: 'aes-256-gcm';
}

/** Encrypts sensitive credentials (e.g., customer Deriv API tokens) with AES-256-GCM. */
export function encryptSecret(plaintext: string): EncryptedPayload {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function decryptSecret(payload: EncryptedPayload): string {
  if (payload.alg !== 'aes-256-gcm') {
    throw new Error('Unsupported encryption algorithm');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(payload.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export interface SessionTokenClaims {
  sid: string;
  uid: string;
  role: 'customer' | 'admin';
  exp: number;
}

export function signSessionToken(claims: SessionTokenClaims): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = `${header}.${body}`;
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(signingInput)
    .digest('base64url');
  return `${signingInput}.${sig}`;
}

export function verifySessionToken(token: string): SessionTokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`${header}.${body}`)
    .digest();
  const actualSig = Buffer.from(sig, 'base64url');
  if (expectedSig.length !== actualSig.length) return null;
  if (!crypto.timingSafeEqual(expectedSig, actualSig)) return null;

  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionTokenClaims;
    if (!claims.uid || !claims.sid || typeof claims.exp !== 'number') return null;
    if (Date.now() > claims.exp) return null;
    return claims;
  } catch {
    return null;
  }
}

export function maskSecret(secret: string): string {
  if (secret.length <= 6) return '••••••';
  return `${secret.slice(0, 3)}••••••${secret.slice(-3)}`;
}

export function generateLicenseKey(): string {
  const bytes = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `APEX-${bytes.slice(0, 4)}-${bytes.slice(4, 8)}-${bytes.slice(8, 12)}-${bytes.slice(12, 16)}`;
}
