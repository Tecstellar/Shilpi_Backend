# Production Hardening Runbook (Lightsail + AWS RDS + GitHub)

## 1. Make `Tecstellar/Shilpi-App` Private & Enable Dependabot
1. Open **https://github.com/Tecstellar/Shilpi-App/settings** -> **Danger Zone** -> **Change repository visibility** -> **Make private**.
2. In each repository (**Shilpi-App**, **Shilpi_Backend**, **Shilpi-Web**, **Shilpi-Dashboard**):
   - **Settings** -> **Code security and analysis** -> Enable **Dependabot alerts** and **Dependabot security updates**.
   - `.github/dependabot.yml` and `.github/workflows/ci.yml` are already committed in each repo.

## 2. Deploy New Backend Build & Baseline Prisma Migrations on Lightsail
SSH into Lightsail (`~/shilpi-backend`):

```bash
cd ~/shilpi-backend
git pull origin main
npm ci
npx prisma generate
```

### One-Time Baseline Resolve (AWS RDS already has the 28 core tables)
> Take an AWS RDS snapshot first as a safety checkpoint.

```bash
# 1. Record the full 28-table baseline as already applied (fixes P3005 without touching existing data)
npx prisma migrate resolve --applied 00000000000000_baseline

# 2. Apply the new security migration (refresh_tokens, revoked_access_tokens, UNLOGGED rate_limit_buckets)
npx prisma migrate deploy

# 3. Verify clean migration state ("Database schema is up to date!")
npx prisma migrate status
```

### Build & Restart PM2
```bash
npm run build
pm2 restart ecosystem.config.cjs --update-env
pm2 save
```

> **Ongoing Migration Rule**:
> - Locally: `npx prisma migrate dev --name <change>`
> - Production: `npx prisma migrate deploy`
> - **Never** run `npx prisma db push` or manual DDL against production RDS.

## 3. Verify Nginx + Let's Encrypt HTTPS (`api.shilpiapp.tecstellar.com`) & Close Port 4000
Reference template: `deploy/nginx-api.shilpiapp.tecstellar.com.conf`.

1. Verify Nginx TLS & WebSocket config is active and renews cleanly:
   ```bash
   sudo nginx -t
   sudo systemctl reload nginx
   sudo certbot renew --dry-run
   curl -fsS https://api.shilpiapp.tecstellar.com/api/v1/healthz
   ```
2. Check that Web, Dashboard, and Mobile all point to `https://api.shilpiapp.tecstellar.com` (never `:4000`).
3. Close port `4000` publicly:
   - **AWS Lightsail Console** -> Instance -> **Networking** -> delete the **Custom TCP 4000** rule (keep only HTTPS 443, HTTP 80 for ACME/redirect, and SSH 22).
   - **UFW on Ubuntu** (if enabled):
     ```bash
     sudo ufw delete allow 4000/tcp || true
     sudo ufw status
     ```
4. Confirm `http://32.237.40.95:4000/api/v1/healthz` times out from outside while `https://api.shilpiapp.tecstellar.com/api/v1/healthz` returns `200 OK`.
