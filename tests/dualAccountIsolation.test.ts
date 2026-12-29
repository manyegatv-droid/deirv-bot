import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createDerivOtpSession } from '../src/engine/derivAuth';
import { ApexTradingOrchestrator } from '../src/engine/trader';
import { createApiRouter } from '../src/server/routes';
import { PlatformStore } from '../src/server/platformStore';
import { MockDerivServer } from './mockDerivServer';

/** Minimal local REST-to-OTP server routing DEMO tokens -> mockDemo WS and LIVE tokens -> mockLive WS. */
async function startMockOtpRestServer(params: {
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
      return sendJson(401, { error: 'Invalid token' });
    }

    const isLive = token === params.liveToken;

    if (req.method === 'GET' && url === '/trading/v1/options/accounts') {
      return sendJson(200, {
        accounts: [
          {
            account_id: isLive ? 'CR888002' : 'DOT888001',
            account_type: isLive ? 'real' : 'demo',
            currency: 'USD',
            status: 'enabled',
          },
        ],
      });
    }

    if (req.method === 'POST' && url.includes('/otp')) {
      if (url.includes('CR888002') && isLive) {
        return sendJson(200, { url: `${params.liveWsUrl}/trading/v1/options/ws/real?otp=LIVE_OTP_SECRET_111` });
      }
      if (url.includes('DOT888001') && !isLive) {
        return sendJson(200, { url: `${params.demoWsUrl}/trading/v1/options/ws/demo?otp=DEMO_OTP_SECRET_222` });
      }
      return sendJson(403, { error: 'Account mismatch' });
    }

    sendJson(404, { error: 'Not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

test('derivAuth: createDerivOtpSession enforces strict targetMode filtering and WS URL checks', async () => {
  const makeFetch = (accounts: unknown[], otpUrl: string): typeof fetch => {
    return (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('/trading/v1/options/accounts')) {
        return new Response(JSON.stringify({ accounts }), { status: 200 });
      }
      return new Response(JSON.stringify({ url: otpUrl }), { status: 200 });
    }) as typeof fetch;
  };

  // DEMO slot rejects real-only account
  const demoGivenReal = await createDerivOtpSession({
    targetMode: 'demo',
    restBaseUrl: 'https://api.example.test',
    appId: 'app123',
    token: 'tok-real',
    fetchImpl: makeFetch(
      [{ account_id: 'CR1', account_type: 'real', currency: 'USD', status: 'enabled' }],
      'wss://api.example.test/trading/v1/options/ws/real?otp=abc'
    ),
  });
  assert.equal(demoGivenReal.ok, false);
  if (!demoGivenReal.ok) assert.equal(demoGivenReal.reason, 'rejected_live');

  // LIVE slot rejects demo-only account
  const liveGivenDemo = await createDerivOtpSession({
    targetMode: 'live',
    restBaseUrl: 'https://api.example.test',
    appId: 'app123',
    token: 'tok-demo',
    fetchImpl: makeFetch(
      [{ account_id: 'DOT1', account_type: 'demo', currency: 'USD', status: 'enabled' }],
      'wss://api.example.test/trading/v1/options/ws/demo?otp=abc'
    ),
  });
  assert.equal(liveGivenDemo.ok, false);
  if (!liveGivenDemo.ok) assert.equal(liveGivenDemo.reason, 'rejected_wrong_type');

  // DEMO slot blocks /ws/real URL even if account_type claimed demo
  const demoGotRealUrl = await createDerivOtpSession({
    targetMode: 'demo',
    restBaseUrl: 'https://api.example.test',
    appId: 'app123',
    token: 'tok-demo',
    fetchImpl: makeFetch(
      [{ account_id: 'DOT1', account_type: 'demo', currency: 'USD', status: 'enabled' }],
      'wss://api.example.test/trading/v1/options/ws/real?otp=oops'
    ),
  });
  assert.equal(demoGotRealUrl.ok, false);
  if (!demoGotRealUrl.ok) assert.equal(demoGotRealUrl.reason, 'rejected_live');

  // LIVE slot blocks /ws/demo URL even if account_type claimed real
  const liveGotDemoUrl = await createDerivOtpSession({
    targetMode: 'live',
    restBaseUrl: 'https://api.example.test',
    appId: 'app123',
    token: 'tok-real',
    fetchImpl: makeFetch(
      [{ account_id: 'CR1', account_type: 'real', currency: 'USD', status: 'enabled' }],
      'wss://api.example.test/trading/v1/options/ws/demo?otp=oops'
    ),
  });
  assert.equal(liveGotDemoUrl.ok, false);
  if (!liveGotDemoUrl.ok) assert.equal(liveGotDemoUrl.reason, 'rejected_wrong_type');

  // Matching demo & live succeed cleanly
  const okDemo = await createDerivOtpSession({
    targetMode: 'demo',
    restBaseUrl: 'https://api.example.test',
    appId: 'app123',
    token: 'tok-demo',
    fetchImpl: makeFetch(
      [
        { account_id: 'CR1', account_type: 'real', currency: 'USD', status: 'enabled' },
        { account_id: 'DOT1', account_type: 'demo', currency: 'USD', status: 'enabled' },
      ],
      'wss://api.example.test/trading/v1/options/ws/demo?otp=d1'
    ),
  });
  assert.equal(okDemo.ok, true);
  if (okDemo.ok) assert.equal(okDemo.account.accountId, 'DOT1');

  const okLive = await createDerivOtpSession({
    targetMode: 'live',
    restBaseUrl: 'https://api.example.test',
    appId: 'app123',
    token: 'tok-real',
    fetchImpl: makeFetch(
      [
        { account_id: 'DOT1', account_type: 'demo', currency: 'USD', status: 'enabled' },
        { account_id: 'CR1', account_type: 'real', currency: 'USD', status: 'enabled' },
      ],
      'wss://api.example.test/trading/v1/options/ws/real?otp=l1'
    ),
  });
  assert.equal(okLive.ok, true);
  if (okLive.ok) assert.equal(okLive.account.accountId, 'CR1');
});

test('dual isolation: separate sockets, OTP routing, risk states, stores, preview, confirmation gate, emergency stops & secret scrubbing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-dual-iso-'));
  const mockDemo = new MockDerivServer({ isVirtual: 1, balance: 10000, barrierHalfWidthPct: 0.25 });
  const mockLive = new MockDerivServer({ isVirtual: 0, balance: 2500, barrierHalfWidthPct: 0.25 });
  const demoWsUrl = await mockDemo.start();
  const liveWsUrl = await mockLive.start();
  const demoToken = 'SECRET_DEMO_TOKEN_ALPHA_777';
  const liveToken = 'SECRET_LIVE_TOKEN_OMEGA_999';
  const otpServer = await startMockOtpRestServer({ demoToken, liveToken, demoWsUrl, liveWsUrl });

  try {
    const engine = new ApexTradingOrchestrator({
      derivWsUrl: demoWsUrl,
      derivRestBaseUrl: otpServer.baseUrl,
      derivAuthMode: 'otp_rest',
      derivAppId: '35nfWNACuUXRaMKxR0FrA',
      derivDemoApiToken: demoToken,
      derivLiveApiToken: liveToken,
      allowLiveTrading: true,
      dataDir: tmpDir,
    });

    await engine.start();
    const snap = engine.getSnapshot();

    // Both sockets connected to their own account type; automation strictly OFF on boot
    assert.equal(snap.activeMode, 'demo');
    assert.equal(snap.liveAllowedByEnv, true);
    assert.equal(snap.accounts.demo.verificationStatus, 'verified_demo');
    assert.equal(snap.accounts.demo.isVirtual, true);
    assert.equal(snap.accounts.demo.balance, 10000);
    assert.equal(snap.accounts.demo.automationEnabled, false);

    assert.equal(snap.accounts.live.verificationStatus, 'verified_live');
    assert.equal(snap.accounts.live.isVirtual, false);
    assert.equal(snap.accounts.live.balance, 2500);
    assert.equal(snap.accounts.live.liveAuthorized, false);
    assert.equal(snap.accounts.live.automationEnabled, false);

    // Distinct state files on disk
    assert.equal(fs.existsSync(path.join(tmpDir, 'engine-state.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'engine-state-live.json')), true);

    // Switching mode NEVER enables automation
    const sw = engine.setActiveMode('live');
    assert.equal(sw.ok, true);
    assert.equal(engine.getSnapshot().activeMode, 'live');
    assert.equal(engine.getSnapshot().accounts.live.automationEnabled, false);
    assert.equal(engine.setAutomationEnabled(true, 'live').ok, false);

    // Read-only proposal preview returns real quote details and places ZERO buy orders
    const preview = await engine.previewProposal('live');
    assert.equal(preview.ok, true);
    assert.equal(preview.mode, 'live');
    assert.ok(preview.proposalId);
    assert.ok(preview.highBarrier !== null && preview.lowBarrier !== null);
    assert.equal(mockLive.buyCount, 0);

    // LIVE authorization safety gate
    assert.equal(
      engine.authorizeLiveTrading({ acknowledgedRisk: false, confirmationText: 'ENABLE LIVE TRADING' }).ok,
      false
    );
    assert.equal(
      engine.authorizeLiveTrading({ acknowledgedRisk: true, confirmationText: 'yes' }).ok,
      false
    );
    const authOk = engine.authorizeLiveTrading({
      acknowledgedRisk: true,
      confirmationText: 'ENABLE LIVE TRADING',
    });
    assert.equal(authOk.ok, true);
    assert.equal(engine.getSnapshot().accounts.live.liveAuthorized, true);
    assert.equal(engine.getSnapshot().accounts.live.automationEnabled, false);

    // Independent idempotency sets & closed contract tracking
    assert.equal(engine.getSlotStore('demo').markContractClosed('SHARED-CID-1'), true);
    assert.equal(engine.getSlotStore('demo').markContractClosed('SHARED-CID-1'), false);
    assert.equal(engine.getSlotStore('live').markContractClosed('SHARED-CID-1'), true);

    assert.equal(engine.getSlotStore('demo').reserveClientOrderId('ORDER-1'), true);
    assert.equal(engine.getSlotStore('demo').reserveClientOrderId('ORDER-1'), false);
    assert.equal(engine.getSlotStore('live').reserveClientOrderId('ORDER-1'), true);

    // Independent risk state: 2 consecutive losses + shutdown on DEMO leaves LIVE untouched
    engine.getSlotRiskEngine('demo').recordTradeOutcome(-10);
    engine.getSlotRiskEngine('demo').recordTradeOutcome(-10);
    assert.equal(engine.getSlotRiskEngine('demo').getSnapshot().emergencyShutdown, true);
    assert.equal(engine.getSlotRiskEngine('live').getSnapshot().emergencyShutdown, false);
    assert.equal(engine.getSlotRiskEngine('live').getSnapshot().consecutiveLosses, 0);

    // Uncertainty halt on LIVE leaves DEMO independent
    engine.getSlotRiskEngine('live').markExecutionUncertain('Simulated live timeout');
    assert.equal(engine.getSlotRiskEngine('live').isExecutionUncertain(), true);
    assert.equal(engine.getSlotRiskEngine('demo').isExecutionUncertain(), false);

    // Targeted emergency stop on DEMO does not revoke LIVE authorization
    engine.emergencyStop('Demo halt only', 'demo');
    assert.equal(engine.getSnapshot().accounts.demo.risk.emergencyShutdown, true);
    assert.equal(engine.getSnapshot().accounts.live.liveAuthorized, true);

    // Revoke LIVE leaves DEMO state unchanged
    const revoked = engine.revokeLiveAuthorization();
    assert.equal(revoked.ok, true);
    assert.equal(engine.getSnapshot().accounts.live.liveAuthorized, false);

    // Global emergency stop halts both accounts
    engine.emergencyStop('Global halt', 'all');
    assert.equal(engine.getSnapshot().accounts.demo.risk.emergencyShutdown, true);
    assert.equal(engine.getSnapshot().accounts.live.risk.emergencyShutdown, true);
    assert.equal(engine.getSnapshot().accounts.live.liveAuthorized, false);

    // Verify zero token / OTP leakage in logs
    const logs = engine.logger.getRecent(200);
    for (const entry of logs) {
      const serialized = `${entry.message} ${JSON.stringify(entry.data || {})}`;
      assert.equal(serialized.includes(demoToken), false);
      assert.equal(serialized.includes(liveToken), false);
      assert.equal(serialized.includes('LIVE_OTP_SECRET_111'), false);
      assert.equal(serialized.includes('DEMO_OTP_SECRET_222'), false);
    }

    // Never placed a real-money trade during tests
    assert.equal(mockLive.buyCount, 0);

    // Restart recovery preserves each account's own state independently
    engine.getSlotStore('demo').setOpenContract({
      contractId: 'DEMO-OPEN-1',
      proposalId: 'P-D1',
      clientOrderId: 'O-D1',
      symbol: 'R_100',
      growthRate: 0.01,
      currency: 'USD',
      buyPrice: 10,
      currentSpot: 1000,
      highBarrier: 1002,
      lowBarrier: 998,
      bidPrice: 10.1,
      profit: 0.1,
      profitPct: 1,
      tickCount: 2,
      tickPassed: 2,
      maximumTicks: 100,
      isValidToSell: true,
      isSold: false,
      status: 'open',
      entryTime: Date.now(),
      lastUpdateTime: Date.now(),
      sellUnavailableSince: null,
      sellAttemptCount: 0,
      lastSellError: null,
      emergencyMonitoring: false,
      entryEnsembleScore: 84,
      entryRegime: 'ranging_calm',
      entryVolatility: 0.0001,
    });
    engine.stop();

    const restarted = new ApexTradingOrchestrator({
      derivWsUrl: demoWsUrl,
      derivRestBaseUrl: otpServer.baseUrl,
      derivAuthMode: 'otp_rest',
      derivAppId: '35nfWNACuUXRaMKxR0FrA',
      derivDemoApiToken: demoToken,
      derivLiveApiToken: liveToken,
      allowLiveTrading: true,
      dataDir: tmpDir,
    });
    assert.equal(restarted.getSnapshot().accounts.demo.openContract?.contractId, 'DEMO-OPEN-1');
    assert.equal(restarted.getSnapshot().accounts.live.openContract, null);
    assert.equal(restarted.getSlotRiskEngine('live').isExecutionUncertain(), true);
    assert.equal(restarted.getSlotRiskEngine('demo').isExecutionUncertain(), false);
    assert.equal(restarted.getSnapshot().accounts.live.liveAuthorized, false);
    restarted.stop();
  } finally {
    await otpServer.stop();
    await mockDemo.stop();
    await mockLive.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dual isolation: allowLiveTrading=false blocks LIVE verify & authorize, and legacy_ws blocks wrong account types', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-dual-policy-'));
  const mockDemoOnly = new MockDerivServer({ isVirtual: 1, balance: 10000 });
  const demoUrl = await mockDemoOnly.start();

  try {
    // 1) Policy locked
    const policyLocked = new ApexTradingOrchestrator({
      derivWsUrl: demoUrl,
      derivAuthMode: 'legacy_ws',
      derivAppId: '1089',
      derivDemoApiToken: 'demo-tok-1',
      derivLiveApiToken: 'live-tok-1',
      allowLiveTrading: false,
      dataDir: path.join(tmpDir, 'policy'),
    });
    await policyLocked.start();
    const liveVerify = await policyLocked.verifyLiveAccountAndReconcile();
    assert.equal(liveVerify.ok, false);
    assert.equal(liveVerify.status, 'disabled_by_policy');
    const authAttempt = policyLocked.authorizeLiveTrading({
      acknowledgedRisk: true,
      confirmationText: 'ENABLE LIVE TRADING',
    });
    assert.equal(authAttempt.ok, false);
    policyLocked.stop();

    // 2) LIVE slot rejects a DEMO account token in legacy_ws mode
    const wrongType = new ApexTradingOrchestrator({
      derivWsUrl: demoUrl,
      derivAuthMode: 'legacy_ws',
      derivAppId: '1089',
      derivDemoApiToken: '',
      derivLiveApiToken: 'actually-a-demo-token',
      allowLiveTrading: true,
      dataDir: path.join(tmpDir, 'wrong-type'),
    });
    await wrongType.start();
    const snap = wrongType.getSnapshot();
    assert.equal(snap.accounts.live.verificationStatus, 'rejected_wrong_type');
    assert.equal(snap.accounts.live.authorized, false);
    assert.equal(snap.accounts.live.liveAuthorized, false);
    assert.equal(snap.accounts.demo.risk.emergencyShutdown, false);
    wrongType.stop();
  } finally {
    await mockDemoOnly.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP testing phase: DEMO works without login, LIVE stays protected behind X-Live-Test-Key, emergency stop always reachable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-http-auth-split-'));
  const mockDemo = new MockDerivServer({ isVirtual: 1, balance: 10000, barrierHalfWidthPct: 0.25 });
  const mockLive = new MockDerivServer({ isVirtual: 0, balance: 2500, barrierHalfWidthPct: 0.25 });
  const demoWsUrl = await mockDemo.start();
  const liveWsUrl = await mockLive.start();
  const demoToken = 'DEMO_HTTP_TOKEN_111';
  const liveToken = 'LIVE_HTTP_TOKEN_222';
  const otpServer = await startMockOtpRestServer({ demoToken, liveToken, demoWsUrl, liveWsUrl });

  const prevReqAdmin = process.env.REQUIRE_ADMIN_AUTH;
  const prevLiveKey = process.env.LIVE_TEST_KEY;
  delete process.env.REQUIRE_ADMIN_AUTH;
  process.env.LIVE_TEST_KEY = 'TempLiveTestKey_Secure_987654';

  const orchestrator = new ApexTradingOrchestrator({
    derivWsUrl: demoWsUrl,
    derivRestBaseUrl: otpServer.baseUrl,
    derivAuthMode: 'otp_rest',
    derivAppId: '35nfWNACuUXRaMKxR0FrA',
    derivDemoApiToken: demoToken,
    derivLiveApiToken: liveToken,
    allowLiveTrading: true,
    dataDir: tmpDir,
  });
  await orchestrator.start();

  const platformStore = new PlatformStore(tmpDir);
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter(orchestrator, platformStore));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. DEMO controls work with ZERO login headers
    const modeRes = await fetch(`${base}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'demo' }),
    });
    assert.equal(modeRes.status, 200);

    const demoPreviewRes = await fetch(`${base}/api/account/proposal-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'demo' }),
    });
    assert.equal(demoPreviewRes.status, 200);
    const demoPreview = (await demoPreviewRes.json()) as { ok: boolean; proposalId: string };
    assert.equal(demoPreview.ok, true);
    assert.ok(demoPreview.proposalId);

    // 2. Public unauthenticated LIVE endpoints MUST be rejected (401)
    const unauthLiveVerify = await fetch(`${base}/api/account/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'live' }),
    });
    assert.equal(unauthLiveVerify.status, 401);

    const unauthLiveAuth = await fetch(`${base}/api/live/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ acknowledgedRisk: true, confirmationText: 'ENABLE LIVE TRADING' }),
    });
    assert.equal(unauthLiveAuth.status, 401);

    // 3. Wrong X-Live-Test-Key rejected (401)
    const badKeyRes = await fetch(`${base}/api/account/proposal-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Live-Test-Key': 'wrong-key-attempt' },
      body: JSON.stringify({ mode: 'live' }),
    });
    assert.equal(badKeyRes.status, 401);

    // 4. Valid X-Live-Test-Key allows protected LIVE verify & read-only proposal preview (zero buy!)
    const validLiveVerify = await fetch(`${base}/api/account/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Live-Test-Key': 'TempLiveTestKey_Secure_987654',
      },
      body: JSON.stringify({ mode: 'live' }),
    });
    assert.equal(validLiveVerify.status, 200);

    const validLivePreview = await fetch(`${base}/api/account/proposal-preview`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Live-Test-Key': 'TempLiveTestKey_Secure_987654',
      },
      body: JSON.stringify({ mode: 'live' }),
    });
    assert.equal(validLivePreview.status, 200);
    const livePreviewData = (await validLivePreview.json()) as { ok: boolean; mode: string; proposalId: string };
    assert.equal(livePreviewData.ok, true);
    assert.equal(livePreviewData.mode, 'live');
    assert.ok(livePreviewData.proposalId);
    assert.equal(mockLive.buyCount, 0);

    // 5. Emergency stop ALWAYS succeeds without auth (fail-safe)
    const stopRes = await fetch(`${base}/api/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'all', reason: 'Unauthenticated safety halt check' }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(orchestrator.getSnapshot().accounts.demo.risk.emergencyShutdown, true);
    assert.equal(orchestrator.getSnapshot().accounts.live.risk.emergencyShutdown, true);
  } finally {
    if (prevReqAdmin === undefined) delete process.env.REQUIRE_ADMIN_AUTH;
    else process.env.REQUIRE_ADMIN_AUTH = prevReqAdmin;
    if (prevLiveKey === undefined) delete process.env.LIVE_TEST_KEY;
    else process.env.LIVE_TEST_KEY = prevLiveKey;
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    orchestrator.stop();
    await otpServer.stop();
    await mockDemo.stop();
    await mockLive.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
