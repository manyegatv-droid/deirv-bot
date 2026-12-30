# APEX Accumulator 2.0 — Deployment & Security Guide

## 1. Production Architecture (Vercel + Railway, Node.js 22)

- **Frontend:** Vercel (`https://deirv-bot.vercel.app/`) — static Vite SPA built from `dist/` (`vercel.json`).
- **Backend & Trading Engine:** Railway (`Dockerfile` / `railway.json`) — Node.js 22 running Express + WebSocket hub + isolated DEMO/LIVE trading orchestrators.
- **Persistent Storage:** Railway volume mounted at `/data` (`DATA_DIR=/data`). Stores `engine-state.json` (DEMO), `engine-state-live.json` (LIVE), stake settings, stake audit log, and engine logs.
- **Note:** Do **not** deploy the trading backend to Render or sleeping free-tier hosts.

## 2. Repository & Branch

- **GitHub Repository:** `manyegatv-droid/deirv-bot`
- **Active Branch:** `github-vercel-test`

## 3. Railway Backend Configuration

- **Runtime:** Node.js 22 (`FROM node:22-slim` in `Dockerfile`).
- **Start Command:** `npm run start` (`tsx server.ts`).
- **Healthcheck Path:** `/api/health` (readiness check: `/api/health/ready`).
- **Persistent Volume:** Mount volume at `/data`.
- **Required Environment Variables (Railway ONLY — never on Vercel, never committed):**
  - `NODE_ENV=production`
  - `PORT=3000` (or Railway-assigned `$PORT`)
  - `DATA_DIR=/data`
  - `ALLOWED_ORIGINS=https://deirv-bot.vercel.app`
  - `TRADING_MODE=demo`
  - `ALLOW_LIVE_TRADING=false`
  - `AUTO_START_DEMO_TRADING=false`
  - `DERIV_APP_ID=<your-deriv-app-id>`
  - `DERIV_DEMO_API_TOKEN=<your-deriv-demo-token>`
  - `SESSION_SECRET=<32+-char-random-secret>`
  - `ENCRYPTION_KEY=<32+-char-random-secret>`
  - Optional: `REQUIRE_ADMIN_AUTH=false`, `DERIV_LIVE_API_TOKEN=` (leave unset while testing DEMO), `LIVE_TEST_KEY=`

## 4. Vercel Frontend Configuration

- **Framework Preset:** Vite
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **Public Environment Variables (non-secret URLs ONLY):**
  - `VITE_API_BASE_URL=https://<your-railway-domain>.up.railway.app`
  - `VITE_WS_URL=wss://<your-railway-domain>.up.railway.app/ws`
- **Never** add `DERIV_DEMO_API_TOKEN`, `DERIV_LIVE_API_TOKEN`, `SESSION_SECRET`, or `ENCRYPTION_KEY` to Vercel.

## 5. Strict Safety Rules

- Keep `ALLOW_LIVE_TRADING=false` during deployment testing.
- Keep `AUTO_START_DEMO_TRADING=false` so automation always starts paused.
- Verify `/api/health`, `/api/health/ready`, `/api/state`, `/api/settings/stake?mode=demo`, and WebSocket streaming before manually enabling DEMO automation.
- Run DEMO and LIVE with strictly separated stakes, risk counters, and store files (`engine-state.json` vs `engine-state-live.json`).
