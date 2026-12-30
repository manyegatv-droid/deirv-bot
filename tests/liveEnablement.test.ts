import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { ApexTradingOrchestrator } from '../src/engine/trader';
import { createApiRouter } from '../src/server/routes';
import { PlatformStore } from '../src/server/platformStore';
import { MockDerivServer } from './mockDerivServer';

async function startMockOtpServer(params: {
  demoToken: string;
  liveToken: string;
  demoWsUrl: string;
  liveWsUrl: string;
}): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    const url = req.url || '';
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (token !== params.demoToken && token !== params.liveToken) {
      return sendJson(401, { error: 'Invalid Deriv API token' });
    }

    const isLive = token === params.liveToken;
    if (req.method === 'GET' && url === '/trading/v1/options/accounts') {
      return sendJson(200, {
        accounts: [
          {
            account_id: isLive ? 'CR900100' : 'DOT900100',
            account_type: isLive ? 'real' : 'demo',
            currency: 'USD',
            status: 'enabled',
          },
        ],
      });
    }
    if (req.method === 'POST' && url.includes('/otp')) {
      return sendJson(200, {
        url: isLive
          ? `${params.liveWsUrl}/trading/v1/options/ws/real?otp=LIVE_OTP_MOCK_999`
          : `${params.demoWsUrl}/trading/v1/options/ws/demo?otp=DEMO_OTP_MOCK_111`,
      });
    }
    return sendJson(404, { error: 'Not found' });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    stop: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

test('liveEnablement: invalid LIVE credentials fail safely without touching DEMO or exposing tokens', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-live-badcred-'));
  const mockDemo = new MockDerivServer({ isVirtual: 1, balance: 10000 });
  const mockLive = new MockDerivServer({ isVirtual: 0, balance: 1500 });
  const demoWsUrl = await mockDemo.start();
  const liveWsUrl = await mockLive.start();
  const otp = await startMockOtpServer({
    demoToken: 'VALID_DEMO_TOKEN_XYZ',
    liveToken: 'VALID_LIVE_TOKEN_ABC',
    demoWsUrl,
    liveWsUrl,
  });

  try {
    const engine = new ApexTradingOrchestrator({
      derivWsUrl: demoWsUrl,
      derivRestBaseUrl: otp.baseUrl,
      derivAuthMode: 'otp_rest',
      derivAppId: '35nfWNACuUXRaMKxR0FrA',
      derivDemoApiToken: 'VALID_DEMO_TOKEN_XYZ',
      derivLiveApiToken: 'BAD_LIVE_TOKEN_SECRET_999',
      allowLiveTrading: true,
      dataDir: tmpDir,
    });
    await engine.start();
    const snap = engine.getSnapshot();

    assert.equal(snap.accounts.demo.verificationStatus, 'verified_demo');
    assert.equal(snap.accounts.live.verificationStatus, 'failed');
    assert.equal(snap.accounts.live.authorized, false);
    assert.equal(snap.accounts.live.liveAuthorized, false);
    assert.equal(snap.accounts.live.automationEnabled, false);

    // Confirm invalid LIVE token never leaks into logs or snapshot
    const serializedLogs = JSON.stringify(engine.logger.getRecent(100));
    const serializedSnap = JSON.stringify(snap);
    assert.equal(serializedLogs.includes('BAD_LIVE_TOKEN_SECRET_999'), false);
    assert.equal(serializedSnap.includes('BAD_LIVE_TOKEN_SECRET_999'), false);
    assert.equal(mockLive.buyCount, 0);

    engine.stop();
  } finally {
    await otp.stop();
    await mockDemo.stop();
    await mockLive.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('liveEnablement: LIVE stake isolation, explicit ENABLE LIVE TRADING gate, separate Start LIVE, restart resets OFF, and Emergency Stop All', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-live-full-'));
  const mockDemo = new MockDerivServer({ isVirtual: 1, balance: 10000, barrierHalfWidthPct: 0.25 });
  const mockLive = new MockDerivServer({ isVirtual: 0, balance: 2000, barrierHalfWidthPct: 0.25 });
  const demoWsUrl = await mockDemo.start();
  const liveWsUrl = await mockLive.start();
  const otp = await startMockOtpServer({
    demoToken: 'MOCK_DEMO_TOK_111',
    liveToken: 'MOCK_LIVE_TOK_222',
    demoWsUrl,
    liveWsUrl,
  });

  const prevLiveKey = process.env.LIVE_TEST_KEY;
  process.env.LIVE_TEST_KEY = 'LiveTestKeyForSuite_123456';

  try {
    const engine = new ApexTradingOrchestrator({
      derivWsUrl: demoWsUrl,
      derivRestBaseUrl: otp.baseUrl,
      derivAuthMode: 'otp_rest',
      derivAppId: '35nfWNACuUXRaMKxR0FrA',
      derivDemoApiToken: 'MOCK_DEMO_TOK_111',
      derivLiveApiToken: 'MOCK_LIVE_TOK_222',
      allowLiveTrading: true,
      dataDir: tmpDir,
    });
    await engine.start();

    // 1. Both verified; LIVE authorization & automation strictly OFF on startup
    let snap = engine.getSnapshot();
    assert.equal(snap.accounts.demo.verificationStatus, 'verified_demo');
    assert.equal(snap.accounts.live.verificationStatus, 'verified_live');
    assert.equal(snap.accounts.live.balance, 2000);
    assert.equal(snap.accounts.live.liveAuthorized, false);
    assert.equal(snap.accounts.live.automationEnabled, false);

    // 2. Independent DEMO & LIVE stake configuration + strict validation
    assert.equal(
      engine.setStakeSettings({ mode: 'demo', stakeMode: 'manual', manualStake: 15.5 }).ok,
      true
    );
    assert.equal(
      engine.setStakeSettings({ mode: 'live', stakeMode: 'manual', manualStake: 4.25 }).ok,
      true
    );
    // Reject invalid LIVE stake (> 1% daily limit of $20 on $2000 balance) without modifying 4.25
    const tooHigh = engine.setStakeSettings({ mode: 'live', stakeMode: 'manual', manualStake: 25 });
    assert.equal(tooHigh.ok, false);
    assert.equal(engine.getStakeSettings('live').effectiveStake, 4.25);
    assert.equal(engine.getStakeSettings('demo').effectiveStake, 15.5);

    // 3. Cannot Start LIVE before authorization
    assert.equal(engine.setAutomationEnabled(true, 'live').ok, false);

    // 4. Authorize LIVE requires checkbox + exact phrase; NEVER starts automation automatically
    assert.equal(
      engine.authorizeLiveTrading({ acknowledgedRisk: false, confirmationText: 'ENABLE LIVE TRADING' }).ok,
      false
    );
    assert.equal(
      engine.authorizeLiveTrading({ acknowledgedRisk: true, confirmationText: 'enable live trading' }).ok,
      false
    );
    const authRes = engine.authorizeLiveTrading({
      acknowledgedRisk: true,
      confirmationText: 'ENABLE LIVE TRADING',
    });
    assert.equal(authRes.ok, true);
    assert.equal(engine.getSnapshot().accounts.live.liveAuthorized, true);
    assert.equal(engine.getSnapshot().accounts.live.automationEnabled, false);
    assert.equal(mockLive.buyCount, 0);

    // 5. HTTP API routes protect LIVE stake & authorization cleanly
    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter(engine, new PlatformStore(tmpDir)));
    const httpSrv = http.createServer(app);
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', () => r()));
    const port = (httpSrv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const unauthStake = await fetch(`${base}/api/settings/stake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'live', stakeMode: 'manual', stake: 2 }),
      });
      assert.equal(unauthStake.status, 401);

      const authStake = await fetch(`${base}/api/settings/stake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Live-Test-Key': 'LiveTestKeyForSuite_123456' },
        body: JSON.stringify({ mode: 'live', stakeMode: 'manual', stake: 3.5 }),
      });
      assert.equal(authStake.status, 200);
      assert.equal(engine.getStakeSettings('live').effectiveStake, 3.5);
    } finally {
      httpSrv.closeAllConnections?.();
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }

    // 6. Emergency Stop All halts both accounts & revokes LIVE authorization
    engine.emergencyStop('Test Emergency Stop All', 'all');
    snap = engine.getSnapshot();
    assert.equal(snap.accounts.demo.risk.emergencyShutdown, true);
    assert.equal(snap.accounts.live.risk.emergencyShutdown, true);
    assert.equal(snap.accounts.live.liveAuthorized, false);
    assert.equal(snap.accounts.live.automationEnabled, false);

    // Cannot re-authorize LIVE while emergency shutdown is active
    assert.equal(
      engine.authorizeLiveTrading({ acknowledgedRisk: true, confirmationText: 'ENABLE LIVE TRADING' }).ok,
      false
    );

    // 7. After server restart: LIVE stake persists (3.5), LIVE authorization & automation remain OFF
    engine.stop();
    const restarted = new ApexTradingOrchestrator({
      derivWsUrl: demoWsUrl,
      derivRestBaseUrl: otp.baseUrl,
      derivAuthMode: 'otp_rest',
      derivAppId: '35nfWNACuUXRaMKxR0FrA',
      derivDemoApiToken: 'MOCK_DEMO_TOK_111',
      derivLiveApiToken: 'MOCK_LIVE_TOK_222',
      allowLiveTrading: true,
      dataDir: tmpDir,
    });
    await restarted.start();
    const rSnap = restarted.getSnapshot();
    assert.equal(rSnap.accounts.live.liveAuthorized, false);
    assert.equal(rSnap.accounts.live.automationEnabled, false);
    assert.equal(restarted.getStakeSettings('live').effectiveStake, 3.5);
    assert.equal(restarted.getStakeSettings('demo').effectiveStake, 15.5);
    assert.equal(mockLive.buyCount, 0);
    restarted.stop();
  } finally {
    if (prevLiveKey === undefined) delete process.env.LIVE_TEST_KEY;
    else process.env.LIVE_TEST_KEY = prevLiveKey;
    await otp.stop();
    await mockDemo.stop();
    await mockLive.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
