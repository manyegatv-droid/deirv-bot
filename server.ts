import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { ApexTradingOrchestrator } from './src/engine/trader';
import { createApiRouter } from './src/server/routes';
import { createCommercialRouter } from './src/server/commercialRoutes';
import { getKeyDiagnostics } from './src/server/crypto';
import { PlatformStore } from './src/server/platformStore';
import { createRateLimiter } from './src/server/rateLimit';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const isProd = process.env.NODE_ENV === 'production';

async function bootstrap() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Safe CORS allowlist for separately hosted frontend (e.g. Vercel).
  // Never emits wildcard '*' so authenticated Bearer requests stay restricted.
  const allowedOrigins = new Set(
    (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter((o) => /^https?:\/\//i.test(o))
  );
  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '') : '';
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Live-Test-Key');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.status(origin && allowedOrigins.has(origin) ? 204 : 403).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '256kb' }));
  app.use('/api', createRateLimiter({ windowMs: 60_000, maxRequests: 180 }));

  const orchestrator = new ApexTradingOrchestrator();
  const platformStore = new PlatformStore(orchestrator.config.dataDir);

  // Top-level liveness endpoint (zero secrets exposed)
  app.get('/health', (_req, res) => {
    const snap = orchestrator.getSnapshot();
    res.json({
      ok: true,
      service: 'apex-accumulator-scalper-ai',
      uptimeSec: Math.round(process.uptime()),
      activeMode: snap.activeMode,
      tradingMode: snap.activeMode,
      liveAllowedByEnv: snap.liveAllowedByEnv,
      derivPublicConnection: snap.connection.status,
      derivAuthConnection: snap.accounts.demo.authConnectionStatus,
      demoVerified: snap.accounts.demo.verificationStatus === 'verified_demo',
      liveAuthConnection: snap.accounts.live.authConnectionStatus,
      liveVerified: snap.accounts.live.verificationStatus === 'verified_live',
      liveAuthorized: snap.accounts.live.liveAuthorized,
      dataHealthy: snap.dataQuality.isHealthy,
      executionUncertain:
        snap.accounts.demo.risk.executionUncertain || snap.accounts.live.risk.executionUncertain,
    });
  });

  // REST API routes (Phase 1 engine + Phase 2 learning/reports + Phase 3 commercial platform)
  app.use('/api', createApiRouter(orchestrator, platformStore));
  app.use('/api', createCommercialRouter({ platformStore, orchestrator }));

  // Ensure every unknown /api/* path returns valid JSON (never empty body or HTML)
  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'API route not found' });
  });

  // Global JSON error handler (catches malformed JSON request bodies and unexpected errors)
  app.use(
    (err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const typed = err as { status?: number; statusCode?: number; type?: string; message?: string };
      const status = typed?.status ?? typed?.statusCode ?? 500;
      if (typed?.type === 'entity.parse.failed' || (err instanceof SyntaxError && status === 400)) {
        res.status(400).json({ ok: false, error: 'Invalid JSON request body' });
        return;
      }
      if (req.path.startsWith('/api') || req.path === '/health') {
        res.status(status >= 400 && status < 600 ? status : 500).json({
          ok: false,
          error: status >= 500 ? 'Internal server error' : typed?.message || 'Request error',
        });
        return;
      }
      next(err);
    }
  );

  const server = http.createServer(app);

  // Real-time WebSocket hub on the same HTTP server (port 3000)
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'snapshot',
          payload: orchestrator.getSnapshot(),
        })
      );
    }
  });

  let broadcastTimer: NodeJS.Timeout | null = null;
  orchestrator.onSnapshot((snap) => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      const msg = JSON.stringify({ type: 'snapshot', payload: snap });
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(msg);
        }
      }
    }, 250);
  });

  if (isProd) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, HOST, () => {
    let dataDirWritable = false;
    try {
      const probe = path.join(orchestrator.config.dataDir, '.write-probe');
      fs.writeFileSync(probe, 'ok', 'utf8');
      fs.unlinkSync(probe);
      dataDirWritable = true;
    } catch {
      dataDirWritable = false;
    }
    const keys = getKeyDiagnostics();
    console.log(`APEX Accumulator Scalper AI server running at http://${HOST}:${PORT}`);
    console.log(
      JSON.stringify({
        event: 'RAILWAY_ENV_CHECK',
        port: PORT,
        dataDirWritable,
        corsOriginsCount: allowedOrigins.size,
        sessionSecretConfigured: keys.sessionSecretConfigured,
        encryptionKeyFormat: keys.encryptionKeyFormat,
        demoTokenConfigured: Boolean(orchestrator.config.derivDemoApiToken),
        liveTokenConfigured: Boolean(orchestrator.config.derivLiveApiToken),
        allowLiveTrading: orchestrator.config.allowLiveTrading,
      })
    );
  });

  orchestrator.start().catch((err) => {
    console.error('Engine start error:', err);
  });

  const shutdown = () => {
    orchestrator.stop();
    wss.close();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
