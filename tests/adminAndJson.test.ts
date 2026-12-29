import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { isValidDerivAppId } from '../src/engine/config';
import { createDerivDemoOtpSession } from '../src/engine/derivAuth';
import { ApexTradingOrchestrator } from '../src/engine/trader';
import {
  decryptSecret,
  encryptSecret,
  getKeyDiagnostics,
  safeTimingEqual,
} from '../src/server/crypto';
import { createCommercialRouter } from '../src/server/commercialRoutes';
import { PlatformStore } from '../src/server/platformStore';
import { createApiRouter } from '../src/server/routes';

function startTestServer(dataDir: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
  orchestrator: ApexTradingOrchestrator;
}> {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  const orchestrator = new ApexTradingOrchestrator({
    derivApiToken: '',
    derivAuthMode: 'legacy_ws',
    dataDir,
  });
  const platformStore = new PlatformStore(dataDir);
  app.use('/api', createApiRouter(orchestrator, platformStore));
  app.use('/api', createCommercialRouter({ platformStore, orchestrator }));
  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'API route not found' });
  });
  app.use(
    (err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (res.headersSent) return next(err);
      const typed = err as { status?: number; statusCode?: number; type?: string };
      const status = typed?.status ?? typed?.statusCode ?? 500;
      if (typed?.type === 'entity.parse.failed' || (err instanceof SyntaxError && status === 400)) {
        res.status(400).json({ ok: false, error: 'Invalid JSON request body' });
        return;
      }
      if (req.path.startsWith('/api')) {
        res.status(status >= 400 && status < 600 ? status : 500).json({ ok: false, error: 'Error' });
        return;
      }
      next(err);
    }
  );

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        orchestrator,
        close: () =>
          new Promise<void>((resClose) => {
            orchestrator.stop();
            server.close(() => resClose());
          }),
      });
    });
  });
}

test('admin bootstrap binds to manyegatv@gmail.com, enforces setup token & strong password, and blocks overwrite', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-admin-'));
  const prevEmail = process.env.INITIAL_ADMIN_EMAIL;
  const prevSetup = process.env.ADMIN_SETUP_TOKEN;
  const prevRecovery = process.env.ADMIN_RECOVERY_CODE;
  const prevReqAdmin = process.env.REQUIRE_ADMIN_AUTH;
  process.env.INITIAL_ADMIN_EMAIL = 'manyegatv@gmail.com';
  process.env.ADMIN_SETUP_TOKEN = 'SetupTokenTest!1234567890';
  process.env.ADMIN_RECOVERY_CODE = 'RecoveryCodeTest!1234567890';
  process.env.REQUIRE_ADMIN_AUTH = 'true';

  const srv = await startTestServer(tmpDir);
  try {
    // 1. Wrong email rejected
    const wrongEmailRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'intruder@example.com',
        fullName: 'Intruder',
        password: 'StrongPassword!99',
        setupToken: 'SetupTokenTest!1234567890',
      }),
    });
    assert.equal(wrongEmailRes.status, 403);

    // 2. Wrong setup token rejected
    const wrongTokenRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'manyegatv@gmail.com',
        fullName: 'Super Admin',
        password: 'StrongPassword!99',
        setupToken: 'wrong-token',
      }),
    });
    assert.equal(wrongTokenRes.status, 403);

    // 3. Weak password rejected
    const weakPwRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'manyegatv@gmail.com',
        fullName: 'Super Admin',
        password: 'weakpassword12',
        setupToken: 'SetupTokenTest!1234567890',
      }),
    });
    assert.equal(weakPwRes.status, 400);

    // 4. Valid first-run bootstrap succeeds and returns scrypt-backed session (no passwordHash leaked)
    const okRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'manyegatv@gmail.com',
        fullName: 'Super Admin',
        password: 'StrongPassword!99',
        setupToken: 'SetupTokenTest!1234567890',
      }),
    });
    assert.equal(okRes.status, 201);
    const okBody = (await okRes.json()) as { ok: boolean; token: string; user: Record<string, unknown> };
    assert.equal(okBody.ok, true);
    assert.equal('passwordHash' in okBody.user, false);
    const adminToken1 = okBody.token;

    // 5. Re-running bootstrap is permanently blocked (409)
    const dupRes = await fetch(`${srv.baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'manyegatv@gmail.com',
        fullName: 'Overwrite Attempt',
        password: 'AnotherStrongPassword!88',
        setupToken: 'SetupTokenTest!1234567890',
      }),
    });
    assert.equal(dupRes.status, 409);

    // 6. Unauthorized access to admin & trading routes returns 401
    const unauthAdmin = await fetch(`${srv.baseUrl}/api/admin/overview`);
    assert.equal(unauthAdmin.status, 401);
    const unauthTrade = await fetch(`${srv.baseUrl}/api/automation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(unauthTrade.status, 401);

    // 7. Second admin session + change password revokes the FIRST session
    const login2Res = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'manyegatv@gmail.com', password: 'StrongPassword!99' }),
    });
    const login2 = (await login2Res.json()) as { token: string };
    const changeRes = await fetch(`${srv.baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${login2.token}`,
      },
      body: JSON.stringify({
        currentPassword: 'StrongPassword!99',
        newPassword: 'UpdatedStrongPassword!77',
      }),
    });
    assert.equal(changeRes.status, 200);

    const oldSessionCheck = await fetch(`${srv.baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${adminToken1}` },
    });
    assert.equal(oldSessionCheck.status, 401);

    // 8. Admin recovery rejects bad code and succeeds with valid code (revoking remaining session)
    const badRecRes = await fetch(`${srv.baseUrl}/api/auth/admin-recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'manyegatv@gmail.com',
        recoveryCode: 'bad-code-value-123456',
        newPassword: 'RecoveredStrongPassword!66',
      }),
    });
    assert.equal(badRecRes.status, 403);

    const goodRecRes = await fetch(`${srv.baseUrl}/api/auth/admin-recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'manyegatv@gmail.com',
        recoveryCode: 'RecoveryCodeTest!1234567890',
        newPassword: 'RecoveredStrongPassword!66',
      }),
    });
    assert.equal(goodRecRes.status, 200);

    const revokedAfterRec = await fetch(`${srv.baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${login2.token}` },
    });
    assert.equal(revokedAfterRec.status, 401);
  } finally {
    if (prevEmail === undefined) delete process.env.INITIAL_ADMIN_EMAIL;
    else process.env.INITIAL_ADMIN_EMAIL = prevEmail;
    if (prevSetup === undefined) delete process.env.ADMIN_SETUP_TOKEN;
    else process.env.ADMIN_SETUP_TOKEN = prevSetup;
    if (prevRecovery === undefined) delete process.env.ADMIN_RECOVERY_CODE;
    else process.env.ADMIN_RECOVERY_CODE = prevRecovery;
    if (prevReqAdmin === undefined) delete process.env.REQUIRE_ADMIN_AUTH;
    else process.env.REQUIRE_ADMIN_AUTH = prevReqAdmin;
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('API routes always return valid JSON for 404 and malformed request bodies', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-json-'));
  const srv = await startTestServer(tmpDir);
  try {
    const res404 = await fetch(`${srv.baseUrl}/api/nonexistent-endpoint`);
    assert.equal(res404.status, 404);
    assert.match(res404.headers.get('content-type') || '', /application\/json/i);
    const body404 = (await res404.json()) as { ok: boolean };
    assert.equal(body404.ok, false);

    const resBadJson = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email": "broken',
    });
    assert.equal(resBadJson.status, 400);
    assert.match(resBadJson.headers.get('content-type') || '', /application\/json/i);
    const bodyBad = (await resBadJson.json()) as { ok: boolean };
    assert.equal(bodyBad.ok, false);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('alphanumeric DERIV_APP_ID, ENCRYPTION_KEY formats, and safeTimingEqual work cleanly', () => {
  assert.equal(isValidDerivAppId('35nfWNACuUXRaMKxR0FrA'), true);
  assert.equal(isValidDerivAppId('1089'), true);
  assert.equal(isValidDerivAppId('bad id with spaces!'), false);

  assert.equal(safeTimingEqual('secret-a', 'secret-a'), true);
  assert.equal(safeTimingEqual('secret-a', 'secret-b'), false);

  const prevEnc = process.env.ENCRYPTION_KEY;
  try {
    // 64-char hex (32 bytes)
    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    assert.equal(getKeyDiagnostics().encryptionKeyFormat, 'hex_32b');
    const c1 = encryptSecret('deriv_demo_secret_token_test');
    assert.equal(decryptSecret(c1), 'deriv_demo_secret_token_test');

    // 44-char base64 (32 bytes)
    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    assert.equal(getKeyDiagnostics().encryptionKeyFormat, 'base64_32b');
    const c2 = encryptSecret('deriv_demo_secret_token_test');
    assert.equal(decryptSecret(c2), 'deriv_demo_secret_token_test');

    // Passphrase >= 16 chars
    process.env.ENCRYPTION_KEY = 'a-strong-passphrase-for-aes-gcm-test';
    assert.equal(getKeyDiagnostics().encryptionKeyFormat, 'passphrase_sha256');
  } finally {
    if (prevEnc === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevEnc;
  }
});

test('createDerivDemoOtpSession selects demo account, rejects real-only, and blocks /ws/real URLs', async () => {
  // 1. Selects demo account even if real account also exists
  const demoRes = await createDerivDemoOtpSession({
    restBaseUrl: 'https://api.derivws.com',
    appId: '35nfWNACuUXRaMKxR0FrA',
    token: 'fake-test-token',
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.endsWith('/accounts')) {
        return new Response(
          JSON.stringify({
            accounts: [
              { account_id: 'CR11111', account_type: 'real', currency: 'USD', status: 'enabled' },
              { account_id: 'DOT99999', account_type: 'demo', currency: 'USD', status: 'enabled' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      assert.match(s, /DOT99999\/otp$/);
      return new Response(
        JSON.stringify({ url: 'wss://api.derivws.com/trading/v1/options/ws/demo?otp=OTP123' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    },
  });
  assert.equal(demoRes.ok, true);
  if (demoRes.ok) {
    assert.equal(demoRes.account.accountId, 'DOT99999');
    assert.match(demoRes.wsUrl, /\/ws\/demo\?otp=/);
  }

  // 2. Rejects real-only account list
  const realOnlyRes = await createDerivDemoOtpSession({
    restBaseUrl: 'https://api.derivws.com',
    appId: '35nfWNACuUXRaMKxR0FrA',
    token: 'fake-test-token',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          accounts: [{ account_id: 'CR11111', account_type: 'real', currency: 'USD', status: 'enabled' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      ),
  });
  assert.equal(realOnlyRes.ok, false);
  if (!realOnlyRes.ok) {
    assert.equal(realOnlyRes.reason, 'rejected_live');
  }

  // 3. Blocks /ws/real OTP URL
  const realWsRes = await createDerivDemoOtpSession({
    restBaseUrl: 'https://api.derivws.com',
    appId: '35nfWNACuUXRaMKxR0FrA',
    token: 'fake-test-token',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/accounts')) {
        return new Response(
          JSON.stringify({
            accounts: [{ account_id: 'DOT123', account_type: 'demo', currency: 'USD', status: 'enabled' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ url: 'wss://api.derivws.com/trading/v1/options/ws/real?otp=BAD' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    },
  });
  assert.equal(realWsRes.ok, false);
  if (!realWsRes.ok) {
    assert.equal(realWsRes.reason, 'rejected_live');
  }
});
