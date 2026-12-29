import http from 'node:http';
import { ApexTradingOrchestrator } from '../engine/trader';

/**
 * Standalone persistent trading worker process for always-on hosts (VPS, Docker,
 * Railway, Fly.io, Render worker, etc.).
 *
 * Vercel serverless functions cannot maintain permanent WebSocket connections
 * or continuous trading loops. Run this worker (or `server.ts`) on persistent
 * infrastructure with `DERIV_API_TOKEN` set to a verified Deriv DEMO token.
 */
const WORKER_PORT = Number(process.env.WORKER_HEALTH_PORT || process.env.PORT) || 3001;

async function main() {
  const orchestrator = new ApexTradingOrchestrator();

  const healthServer = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/health/ready') {
      const snap = orchestrator.getSnapshot();
      const ready = snap.running && snap.connection.status === 'connected';
      res.writeHead(req.url === '/health/ready' && !ready ? 503 : 200, {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(
        JSON.stringify({
          ok: req.url === '/health/ready' ? ready : true,
          service: 'apex-dual-worker',
          activeMode: snap.activeMode,
          liveAllowedByEnv: snap.liveAllowedByEnv,
          derivPublicConnection: snap.connection.status,
          demoAuthConnection: snap.accounts.demo.authConnectionStatus,
          demoVerified: snap.accounts.demo.verificationStatus === 'verified_demo',
          demoOpenContractId: snap.accounts.demo.openContract?.contractId ?? null,
          liveAuthConnection: snap.accounts.live.authConnectionStatus,
          liveVerified: snap.accounts.live.verificationStatus === 'verified_live',
          liveAuthorized: snap.accounts.live.liveAuthorized,
          liveOpenContractId: snap.accounts.live.openContract?.contractId ?? null,
          dataHealthy: snap.dataQuality.isHealthy,
          executionUncertain:
            snap.accounts.demo.risk.executionUncertain || snap.accounts.live.risk.executionUncertain,
          uptimeSec: Math.round(process.uptime()),
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  healthServer.listen(WORKER_PORT, '0.0.0.0', () => {
    console.log(`APEX demo worker health endpoint listening on http://0.0.0.0:${WORKER_PORT}/health`);
  });

  await orchestrator.start();

  // Optional auto-enable ONLY if explicitly requested AND verified demo succeeds
  if (process.env.AUTO_START_DEMO_TRADING === 'true') {
    const res = orchestrator.setAutomationEnabled(true);
    console.log(`AUTO_START_DEMO_TRADING result: ${res.message}`);
  }

  const shutdown = () => {
    orchestrator.stop();
    healthServer.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Fatal worker startup error:', err);
  process.exit(1);
});
