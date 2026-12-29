import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../src/server/crypto';
import { PlatformStore } from '../src/server/platformStore';

test('scrypt password hashing and timing-safe verification', () => {
  const hash = hashPassword('StrongPass!123');
  assert.ok(hash.startsWith('scrypt:'));
  assert.equal(verifyPassword('StrongPass!123', hash), true);
  assert.equal(verifyPassword('WrongPass!123', hash), false);
});

test('AES-256-GCM encryption round-trip and tamper rejection', () => {
  const token = 'deriv_demo_secret_token_987654';
  const enc = encryptSecret(token);
  assert.equal(enc.alg, 'aes-256-gcm');
  assert.notEqual(enc.ciphertext, token);
  assert.equal(decryptSecret(enc), token);

  // Tamper tag -> must throw
  assert.throws(() => decryptSecret({ ...enc, tag: Buffer.alloc(16, 1).toString('base64') }));
});

test('Bearer session token signing and expiry enforcement', () => {
  const valid = signSessionToken({ sid: 's1', uid: 'u1', role: 'customer', exp: Date.now() + 60_000 });
  assert.equal(verifySessionToken(valid)?.uid, 'u1');

  const expired = signSessionToken({ sid: 's1', uid: 'u1', role: 'customer', exp: Date.now() - 1000 });
  assert.equal(verifySessionToken(expired), null);

  assert.equal(verifySessionToken(`${valid}tamper`), null);
});

test('PlatformStore isolates customer Deriv tokens, blocks license sharing, and revokes tokens', () => {
  const store = new PlatformStore();
  const c1 = store.createUser({ email: 'alice@example.com', fullName: 'Alice', password: 'Password123!' });
  const c2 = store.createUser({ email: 'bob@example.com', fullName: 'Bob', password: 'Password123!' });
  assert.equal(c1.ok && c2.ok, true);
  if (!c1.ok || !c2.ok) return;

  store.saveDerivToken({
    customerId: c1.user.id,
    token: 'alice_token_abc123',
    accountLabel: 'Alice Demo',
    isVirtual: true,
    appId: '1089',
  });

  // Isolation check
  assert.equal(store.getDecryptedDerivToken(c1.user.id), 'alice_token_abc123');
  assert.equal(store.getDecryptedDerivToken(c2.user.id), null);
  assert.equal(store.getSafeDerivVault(c1.user.id)?.maskedToken.endsWith('123'), true);
  assert.equal(store.getSafeDerivVault(c1.user.id)?.maskedToken.includes('abc'), false);

  // License sharing check
  const aliceLic = store.getActiveLicense(c1.user.id)!;
  assert.equal(store.verifyLicenseKey(aliceLic.key, c1.user.id).valid, true);
  assert.equal(store.verifyLicenseKey(aliceLic.key, c2.user.id).valid, false);

  // Revocation check
  assert.equal(store.revokeDerivToken(c1.user.id), true);
  assert.equal(store.getDecryptedDerivToken(c1.user.id), null);

  // Consent timestamp check
  const consented = store.recordConsent(c1.user.id);
  assert.ok(consented?.consent.kenyaDpaNoticeAcceptedAt);
});
