# APEX Accumulator Scalper AI

Conservative, explainable automated **Deriv Accumulator (`ACCU`)** scalping platform built with 100% free, open-source technologies and **zero paid AI APIs**.

> **Risk Warning:** Trading Deriv Accumulator contracts carries substantial risk. An Accumulator can lose its **entire stake** if price breaches either barrier and early selling is unavailable or cannot execute in time. Planned stake percentages (0.25% default) are position-sizing targets, **not** guaranteed maximum losses. This software never promises profits and defaults strictly to **DEMO mode**.

---

## Architecture

| Layer | Responsibility | Deployment Target |
|---|---|---|
| **Frontend (`src/client/`)** | React 19 + Vite + Tailwind v4 dark trading terminal, AI Learning view, Journal/CSV reports, Public Website, Customer Vault, Admin Console | **Vercel** (static SPA) or served by the Node.js server |
| **Backend (`server.ts`, `src/engine/`, `src/server/`)** | Persistent Node.js 22 + Express + WebSocket hub, official Deriv WS API client, 12 strategies, ensemble, accumulator validator, risk engine, early-sale monitor, AES-256-GCM vault, licensing, local statistical learning | **Always-on VPS / Docker / Container** (local or cloud VM) |

> **Important:** **Vercel CANNOT run a permanently active trading bot or long-lived WebSocket monitoring process.** Use Vercel *only* for the frontend web app (`dist/`), and run `server.ts` on an always-on Node.js host configured via `VITE_API_BASE_URL` and `VITE_WS_URL`.

---

## Key Features
- **Isolated Dual Deriv Connections**: Dedicated **public** WebSocket feed (no token required) for ticks/history/`contracts_for`, plus a separate **authenticated** WebSocket (backend-only `DERIV_API_TOKEN`) for verified **DEMO** execution, balance, `proposal_open_contract`, and portfolio reconciliation.
- **Hard Demo-Only Verification**: Real-money accounts are permanently rejected in this build (`is_virtual === 1` and virtual `VR*` login ID required before Auto Trading can turn ON).
- **12 Independent Strategy Modules** feeding a weighted **80/100 ensemble** (`barrier_safety` 25%, `volatility_suitability` 20%, `momentum_tick_pressure` 15%, `mtf_alignment` 15%, `market_structure` 10%, `breakout_pullback` 10%, `reversal_exhaustion` 5%).
- **Accumulator Quote Validator**: Strictly checks official Deriv `ACCU` proposals (`high_barrier`, `low_barrier`, spot bounds, payout, available balance, min/max stake), approach speed, excursions, and supported growth rates (`0.01`–`0.05`) conservatively.
- **Adaptive Early-Exit Engine**: Evaluates sale value (`bid_price`), barrier proximity, approach speed, adverse tick momentum, volatility expansion, remaining max-tick opportunity, max holding time, and signal invalidation — with safe reconciliation on rejected sales.
- **Conservative Risk Engine**: Max 1 open contract, 0.25% stake target, max 2 consecutive losses, 1% daily and 3% weekly loss limits, zero martingale/loss chasing, API execution-uncertainty halt until reconciliation, emergency stop, and manual restart.
- **Protected Trading Controls**: Every mutating trading endpoint (`/api/demo/verify`, `/api/demo/reconcile`, `/api/symbol`, `/api/automation`, `/api/emergency-stop`, `/api/manual-restart`, `/api/sell-now`, `/api/learning/apply-weights`) requires a valid server-verified Admin Bearer session (kept strictly in React memory).
- **Local Explainable Learning & Reporting**: Zero-cost pattern analysis, false-breakout detection, score-bucket calibration, correlation weight suggestions (safety floors preserved), daily/weekly summaries, and formula-safe CSV exports.

---

## Local Installation (Demo Mode)

Requirements: **Node.js >= 22**, **npm >= 10**.

```bash
cp .env.example .env
# Required for demo execution:
#   DERIV_APP_ID=<your numeric Deriv app id> (1089 works for testing)
#   DERIV_API_TOKEN=<your Deriv DEMO account token with Read + Trade scope>
#   SESSION_SECRET=<32+ random chars>
#   ENCRYPTION_KEY=<32+ random chars>
# Leave TRADING_MODE=demo and ALLOW_LIVE_TRADING=false (real-money trading is disabled in code)
npm install
npm test
npx tsc --noEmit
npm run build
npm run dev
```

Visit `http://localhost:3000`:
1. Open the **Admin** tab to claim your first-run admin password (unlocks protected trading controls).
2. Return to **Terminal**, click **Verify Demo** to verify your `DERIV_API_TOKEN` belongs to a Deriv DEMO account (`VR*`), then click **Start Auto**.

---

## Health-Check Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness check (`ok`, `uptimeSec`, `tradingMode`, `derivPublicConnection`, `derivAuthConnection`, `demoVerified`, `dataHealthy`, `executionUncertain`) — zero secrets exposed |
| `GET /api/health` | API health summary |
| `GET /api/health/ready` | Readiness check (`200` when engine running & public Deriv stream connected; `503` otherwise) |

---

## Deployment: GitHub + Vercel (Frontend) + Always-On Backend / Worker

### 1. Push to GitHub
Never commit `.env`, `data/`, database files, backups, or certificates (protected by `.gitignore`).

```bash
git status
git add .
git commit -m "Harden Deriv demo execution lifecycle"
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin github-vercel-test
```

### 2. Deploy Frontend to Vercel
1. Import the GitHub repository in **Vercel** and select branch `github-vercel-test`.
2. Vercel auto-reads `vercel.json` (`framework: vite`, `buildCommand: npm run build`, `outputDirectory: dist`).
3. Add **ONLY** these public frontend Environment Variables in Vercel Project Settings:
   - `VITE_API_BASE_URL=https://api.your-backend-host.com`
   - `VITE_WS_URL=wss://api.your-backend-host.com/ws` *(optional — auto-derived from `VITE_API_BASE_URL`)*
4. **NEVER** add `DERIV_API_TOKEN`, `ENCRYPTION_KEY`, `SESSION_SECRET`, or `ADMIN_PASSCODE` to Vercel or any `VITE_` variable.

### 3. Deploy Persistent Node.js Backend / Worker Separately
Run the included `Dockerfile` / `docker-compose.yml` on an always-on Linux VPS or container host (see `DEPLOYMENT.md` for full details):

```bash
cp .env.example .env
# Set DERIV_APP_ID, DERIV_API_TOKEN (demo only), SESSION_SECRET, ENCRYPTION_KEY
# Set ALLOWED_ORIGINS=https://<your-vercel-app>.vercel.app
docker compose up -d --build
```

For a headless background trading worker without Vite/UI hosting, run:
```bash
npm run start:worker
```
*(Set `AUTO_START_DEMO_TRADING=true` only after verifying your demo token; the worker exposes `/health` and `/health/ready` on `WORKER_HEALTH_PORT`, default `3001`.)*

Verify:
```bash
curl https://api.your-backend-host.com/health
curl https://api.your-backend-host.com/api/health/ready
```

---

## Scripts

| Command | Action |
|---|---|
| `npm run dev` | Start full-stack Express + WebSocket + Vite server on port `3000` |
| `npm test` | Run automated unit & Deriv WebSocket integration test suite |
| `npx tsc --noEmit` | Run strict TypeScript typechecking |
| `npm run build` | Build production frontend SPA into `dist/` |
| `npm run start` | Start production Express + WebSocket backend (`NODE_ENV=production`) |
| `npm run start:worker` | Start standalone persistent DEMO trading worker (`src/server/worker.ts`) |

See [`DEPLOYMENT.md`](./DEPLOYMENT.md) for hosting comparisons, backups, security checklist, and legal/compliance notes.
