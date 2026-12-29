# APEX Accumulator Scalper AI — Deployment & Compliance Guide

## 1. Hosting Options (Honest Comparison)

### A. Free Local Demo Hosting (Recommended for Testing & Phase 1/2 Validation)
- **Cost**: Free ($0/month).
- **Command**:
  ```bash
  cp .env.example .env
  npm install
  npm run test
  npm run build
  npm run start
  ```
- **Pros**: Complete control over secrets, persistent `./data` directory, zero cloud sleep interruptions while your machine stays awake.
- **Limitations**: Stops if your computer sleeps, loses power, or disconnects from the internet.

### B. Free-Tier Cloud Hosting (Limited — NOT Suitable for 24/7 Live Execution)
- Services with free tiers typically **sleep/suspend after inactivity** or have **ephemeral disks** that wipe `./data` on restart.
- Do **NOT** rely on a sleeping free-tier web host for continuous automated trading or open Accumulator contract monitoring. Use free cloud previews solely for dashboard demos, read-only tick observation, and customer website previews.

### C. Reliable Always-On Execution Hosting (Production Path)
- Run the included `Dockerfile` / `docker-compose.yml` on an always-on Linux VPS (e.g., Hetzner, DigitalOcean, Linode, or Oracle/AWS/GCP VM) with:
  - Persistent volume mounted at `/data`.
  - Strong random `SESSION_SECRET` (32+ chars) and `ENCRYPTION_KEY` (32+ chars) stored strictly in server environment variables (never committed).
  - HTTPS reverse proxy (Caddy or Nginx with Let's Encrypt).
  - Daily automated backup of `/data` (`POST /api/admin/backup` + off-server encrypted copy).
  - Uptime monitoring and process auto-restart (`restart: unless-stopped`).

## 2. Environment Security Checklist
- Keep `TRADING_MODE=demo` and `ALLOW_LIVE_TRADING=false` until full demo verification and legal review are complete.
- Never share `DERIV_API_TOKEN` across accounts. Customers connect their own least-privilege token via the encrypted vault (AES-256-GCM).
- APEX **never** asks for or stores Deriv account passwords.
- Set `SESSION_SECRET` and `ENCRYPTION_KEY` before production launch so sessions and encrypted vaults survive server restarts.

## 3. Payment Provider Integration Notes
- By default, `PAYMENT_PROVIDER_MODE=manual_invoice` creates pending subscription invoices (`INV-...`) that an admin activates after verifying payment.
- Before accepting automated online payments in Kenya or globally, wire a supported provider (e.g., **M-Pesa Daraja API**, **Flutterwave**, **Paystack**, or **Stripe**) server-side using webhook HMAC verification.

## 4. Legal, Financial & Kenya Compliance Review (Before Commercial Launch)
1. **Risk Warnings & No Profit Guarantees**: Derivatives / Deriv Accumulator contracts carry high risk and can lose 100% of stake on a barrier breach if early selling fails or is unavailable. Software licensing never guarantees trading profits.
2. **Kenya Data Protection Act, 2019 (ODPC)**:
   - Register as a Data Controller / Data Processor with the Office of the Data Protection Commissioner (ODPC) if required by processing volume.
   - Maintain lawful basis and explicit consent timestamps (`POST /api/customer/consent`).
   - Encrypt sensitive credentials at rest (AES-256-GCM), support data deletion/token revocation, and maintain breach-notification procedures.
3. **Financial Services / CMA Review**:
   - Consult qualified Kenyan legal counsel to confirm whether offering automated trading software vs. managed trading signals triggers licensing requirements under the Capital Markets Authority (CMA) or Central Bank of Kenya rules.
   - Publish clear Terms of Service, Privacy Policy, Refund Policy, and Risk Disclosure notices before onboarding paying customers.
