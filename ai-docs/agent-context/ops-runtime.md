# Ops / Runtime Reference

> Load on demand — keywords: deploy, pm2, nginx, prod env, EC2, cloudinary,
> GHN ops, applied migration, seed. Moved out of `snapshot.md` on 2026-08-04 so
> the auto-loaded snapshot stays lean. Facts here are stable operational
> reference, not active work.

## Production runtime

- **`FRONTEND_URL` + `AUTH_COOKIE_SAME_SITE` are injected by pm2, not by `.env`**
  (PROD-PAY-01 2026-08-01 for payments; extended to the gateway 2026-08-08 when
  the storefront went live on its own domain). `ecosystem.config.js` sets both on
  `gateway` and `FRONTEND_URL` on `payments`. Deliberate: both `dotenv` and
  `@nestjs/config` only assign keys NOT already in `process.env`, so pm2-injected
  env structurally wins — declaring either key in `local/node{A,B}/.env` on the
  box is a **dead key** that silently loses. Changing them = edit
  `ecosystem.config.js` + deploy; no SSH, no `.env` edit.
  - Prod values (both frontends, comma-separated, storefront first):
    `FRONTEND_URL=https://fe-react-vite.quangtruong01234.workers.dev,https://web-flow-ghn.vercel.app`
    and `AUTH_COOKIE_SAME_SITE=none`. Entry [0] = TryBuy storefront (Cloudflare
    Workers), entry [1] = GHN shipping console (Vercel). The API is
    `https://<PROD_API_DOMAIN>` (nginx serves the gateway only, no static root),
    so BOTH frontends are cross-site and a `lax` cookie would be dropped on every
    credentialed XHR.
  - **Order matters.** Gateway `cors.ts` splits the value on `,` and allows every
    entry; payments `payments.service.ts:368` takes entry **[0] only** and builds
    `<origin>/payment-result?order=<pub>&method=<m>`. So the storefront must stay
    FIRST — the GHN console never handles payments; append further origins, never
    prepend. A wrong payments origin makes VNPay reject the link at its
    merchant-domain check; unset → `warn` + fallback `http://localhost:5173`.
  - **Matching is exact-string, not wildcard.** Vercel/Workers PREVIEW
    deployments get their own subdomain (`web-flow-ghn-git-<branch>-…
    .vercel.app`) and are CORS-rejected until listed. Verified by probe against
    the real `cors.ts`. Do not "fix" this with a wildcard: `cors.ts` drops `*`
    on purpose because credentials are enabled.
  - **Verify with curl, NOT `pm2 env <id>`.** `pm2 env` prints only what pm2
    injected at spawn; `dotenv` loads `.env` *inside* the process, so pm2 never
    sees those values and an empty line there proves nothing about runtime.
    Real check:
    `curl -sI -H "Origin: <fe-origin>" https://<PROD_API_DOMAIN>/live | grep -i access-control`
    — expect `access-control-allow-origin` + `access-control-allow-credentials: true`.
  - **A deploy alone applies an env change — no SSH step (proven 2026-08-10).**
    `pm2 startOrRestart ecosystem.config.js --env production --update-env` in
    the deploy re-reads the config file, so the first release of the pm2-owned
    keys restored CORS ~3.5 min after the push with no `pm2 delete`/`pm2 start`
    by hand. Keep `pm2 delete <app> && pm2 start ecosystem.config.js --env
    production --only <app> && pm2 save` as the fallback for the day
    `--update-env` does not take, not as the standard recipe. A plain
    `pm2 restart` still replays the spawn-time snapshot and will ignore the
    change.
  - Full post-deploy evidence for the 2026-08-10 release: both listed origins
    echo back `Access-Control-Allow-Origin` + `Allow-Credentials: true` with
    `Vary: Origin`; an unlisted origin gets none (response is still 200 — CORS
    is enforced by the browser, not by a server-side reject, so do not expect a
    403); `OPTIONS /api/user/login` → 204; login `Set-Cookie` is
    `HttpOnly; Secure; SameSite=None; Path=/; Max-Age=18000` and authenticates
    a subsequent `GET /api/user/me` → 200.
- **Prod EC2 runs on a stop/start schedule set by the user in the AWS console**
  (confirmed 2026-08-01) — roughly up ~08:00, stopped ~18:00 server time. Every
  boot writes a recurring burst of harmless ERROR lines that must NOT be
  re-diagnosed: RabbitMQ `Connection closed: 320 (CONNECTION-FORCED) ...
  'shutdown'` in every RMQ-connected service, and `[ioredis] ECONNREFUSED
  127.0.0.1:6379` / `write EPIPE` in gateway/user/product/social (NestJS starts
  before the `restart: unless-stopped` containers are back). Both self-heal.
  Tell-tale of a reboot vs crash: service PIDs drop back to 3–4 digits.
  `pm2 logs --lines N` is misleading — it tails the `*.error-*.log` FILE, so
  days-old bursts look current, and `grep -i error` also matches the
  `<svc>.error-N.log` header lines. Use `pm2 logs --lines 200 --nostream |
  grep -v 'last .* lines:' | grep "$(date +%F)"`, or `pm2 flush` before a deploy
  self-test. `redis-cli` is NOT installed on the host (Redis is containerized) —
  use `docker exec redis redis-cli ping`.
- **Deploy runtime**: host PM2 runs compiled NestJS apps from
  `ecosystem.config.js`; Docker Compose runs Redis/RabbitMQ only
  (`docker compose up -d redis rabbitmq`); MySQL/PostgreSQL are external Aiven.
  Internal TCP/payments callback listeners bind to `127.0.0.1` (chat's hardcoded
  `0.0.0.0` and product's stray HTTP bind on 3106 fixed 2026-07-18). Gateway bind
  host is `GATEWAY_HOST` env, default `0.0.0.0` for dev — **set
  `GATEWAY_HOST=127.0.0.1` on the VPS** so only Nginx is public. Nginx exposes
  the gateway on `127.0.0.1:3000` only (incl. `/zalopay/callback` and
  `/vnpay/callback` facades); firewall exposes only 80/443; set the real domain
  in `nginx/trybuy.conf`. Nginx owns L7 load absorption (SCALE-03): per-IP
  `limit_req` 30r/s burst 60 + `limit_conn 32`, gzip, upstream keepalive 32, 5s
  micro-cache on the four @Public catalog GETs. At deploy: `mkdir
  /var/cache/nginx/trybuy` (steps in conf header) and set
  `RATE_LIMIT_SKIP_PUBLIC_GET=true` in the gateway prod env (ONLY behind nginx;
  skips the Redis rate-limit counter for @Public GETs without explicit
  `@RateLimit`). **Actually set on prod 2026-09-22, not before** — it sat unset
  from 2026-07-20 while the CHANGELOG claimed otherwise, so every @Public GET
  paid a Redis round-trip for two months. The guard reads the flag once at
  construction (`rate-limit.guard.ts:36`), so editing `local/nodeA/.env` does
  nothing until `pm2 restart gateway`; the app loads its own env via
  `dotenv.config()`, so a plain restart re-reads the file and `--update-env` is
  not involved. Verify by probe, not by reading the file: 140 requests to a
  `@Public` GET outside the nginx micro-cache regex must all return 200, where
  the counted behaviour 429s from #121.
- **Metrics scrape (RESIL-03, 2026-08-14)**: `GET /metrics` on the gateway
  serves Prometheus text (default process metrics + `http_requests_total` /
  `http_request_duration_seconds` / `http_requests_in_flight`, labelled with the
  route pattern). It is **open in dev** and **404 in production unless
  `METRICS_TOKEN` is set** in `local/nodeA/.env`; when set, scrape with
  `Authorization: Bearer $METRICS_TOKEN`. nginx `location /` proxies it, so the
  token is the only gate. An nginx `allow/deny` on `location = /metrics` is NOT
  an option with the scraper below: Grafana Cloud scrapes from its own shifting
  IP ranges. The endpoint is also scrapeable by hand
  (`curl -H "Authorization: Bearer …" https://<PROD_API_DOMAIN>/metrics`).
  Only the gateway is instrumented, and the registry is per-process — do not set
  `GATEWAY_INSTANCES>1` and expect whole-gateway numbers.
  - **Scraper = Grafana Cloud free tier, hosted "Metrics Endpoint" integration
    (MONITOR-01, 2026-09-28)** — Grafana Cloud pulls the public URL itself, so
    nothing runs on the EC2 (no Prometheus, no Alloy agent eating the box's
    RAM). Setup: Connections → Add new connection → *Metrics Endpoint* → URL
    `https://<PROD_API_DOMAIN>/metrics`, auth **Bearer** = the `METRICS_TOKEN`
    value, interval 60s. The token value lives in
    `../.agent-local/prod-endpoints.md`; on the box it goes in
    `local/nodeA/.env`, then `pm2 restart gateway` (the gateway `dotenv`-loads
    that file at boot, so a plain restart picks it up — it is not a pm2-owned
    key). Verify: no header → 401, right header → 200 with
    `http_requests_total`.
  - Dashboard: `grafana/gateway-dashboard.json` (Dashboards → New → Import;
    pick the Grafana Cloud Prometheus data source). Every query was evaluated
    against a real Prometheus scraping the local gateway, and the JSON imported
    cleanly into Grafana, on 2026-09-28. Imported on prod as uid
    `trybuy-gateway`; on 2026-10-03 all 17 panel queries were run over 24h
    against Grafana Cloud — 15 return data, the two EMPTY ones (5xx-by-route,
    429/s) are empty because neither status has ever been served.
  - **Reading it as an agent**: a *Viewer* service-account token
    (`GRAFANA_URL` + `GRAFANA_SA_TOKEN`) is in
    `../.agent-local/prod-endpoints.md`. PromQL goes through the data source
    proxy: `GET $GRAFANA_URL/api/datasources/proxy/uid/grafanacloud-prom/api/v1/query`
    (or `query_range`) with `Authorization: Bearer $GRAFANA_SA_TOKEN`;
    dashboards via `/api/dashboards/uid/trybuy-gateway`. Have the script read
    the token from that file — a token inlined in a shell command is blocked by
    the permission classifier. With traffic this sparse, `increase()` drops
    each series' first sample and undercounts badly; for "how many since
    boot" use `max_over_time(http_requests_total[…])` per series instead.
  - Budget: the free tier allows 10k active series. Each (method, route,
    status) combination the gateway has actually served costs 14 series (11
    histogram buckets + sum + count + the counter), plus ~100 process series,
    so ~700 distinct combinations is the ceiling. `route` is the matched
    pattern and unmatched paths collapse into `unmatched`, so scanner traffic
    cannot mint series.
  - The EC2 runs on a stop/start schedule, so the graphs have a nightly gap
    and counters restart at 0 each morning — `rate()`/`increase()` handle the
    reset; a raw counter panel would not.
- **Captcha (CAPTCHA-01, 2026-09-28)**: Cloudflare Turnstile on
  `POST /api/user/register` and `/forgot-password`, driven by two gateway env
  vars in `local/nodeA/.env`. `TURNSTILE_SECRET_KEY` unset means off. Prod
  is ENFORCED since 2026-10-06 (secret set, `CAPTCHA_ENFORCE=true`; the
  storefront bakes the public site key in at build time as
  `VITE_TURNSTILE_SITE_KEY`, a Workers build var). Rolling back to shadow is
  `CAPTCHA_ENFORCE=false` + `pm2 restart gateway`. A
  secret
  with `CAPTCHA_ENFORCE` not `true` means shadow: tokens are verified and logged
  but never rejected. `CAPTCHA_ENFORCE=true` means a missing or refused token is
  a 400 `CAPTCHA_REQUIRED`. The guard reads both vars **per request**, but the
  gateway loads the file only at boot, so a change still needs
  `pm2 restart gateway`. Order of rollout: secret first (shadow), FE ships the
  widget, then enforce. Flipping enforce before the FE sends tokens 400s every
  register. Cloudflare test secrets for a local check: `1x0000000000000000000000000000000AA`
  (always passes) and `2x0000000000000000000000000000000AA` (always fails).
- **nodeB idle-crash (FIXED 2026-06-26, keep the check)**: inventory/payments/
  rewards used to die silently after machine sleep / broker restart —
  `registerDirectPublisher()` opened a raw amqplib connection with no
  `'error'`/`'close'` listeners. Now: handlers attached, `?heartbeat=30`,
  background connect, self-healing Proxy reconnect. If a nodeB service is ever
  found down, check whether its compiled `dist/apps/<svc>/main` process is
  actually running — `nest --watch` does NOT auto-restart a runtime crash.
- **Local dev: Cloudflare WARP stalls TLS handshakes to Aiven Postgres**
  (LOCAL-INV-01, 2026-09-25). With WARP on (interface `CloudflareWARP`, MTU
  1300), TCP connect and the `SSLRequest` to the Aiven PG host succeed, but the
  TLS handshake hung in 4 of 6 probes. Before the fix this wedged the whole
  inventory pool: it worked right after a restart, then every inventory route
  answered 408/500 `Timeout has occurred`. `PostgresDatabaseModule` now sets
  `connectionTimeoutMillis: 10000` and TCP keep-alive, so a stalled attempt
  fails and frees its slot, and the service recovers without a restart. It does
  not make a lossy path usable: in the verification soak, requests kept
  answering 408/500 for about five minutes while WARP was congested.
  **Fix the path, not the code:** exclude `*.aivencloud.com`
  from WARP (split tunnel), or turn WARP off, while running nodeB. MySQL
  (`database.module.ts`) already had a 10s `connectTimeout`.
- **CORS**: one shared gateway delegate `apps/gateway/src/common/cors.ts`
  (`gatewayCorsOptions`) used by HTTP + both WS gateways (`/chat`,
  `/notifications`). Allows: no-Origin requests, any origin in `FRONTEND_URL`
  (comma-split), and — only when `NODE_ENV !== "production"` — any
  localhost/127.0.0.1 origin. Prod is strict → every allowed web origin MUST be
  in `FRONTEND_URL`. Sockets live on the gateway origin/port (3000), namespaces
  `/chat` + `/notifications`, connect `withCredentials:true`.
- Login route is `POST /api/user/login` (sets the HttpOnly `access_token` cookie).

## CI / CD

- **CI** (`.github/workflows/ci.yml`): validates PRs and pushes to `main` only —
  install / prettier check / lint / typecheck / audit / Jest / build / `dist`
  artifact upload / PM2 syntax / Compose config / whitespace checks with dummy
  env values. No deploy, no Aiven, no migrations, no secrets. Audit split on
  purpose: `npm audit --omit=dev --audit-level=high` BLOCKS; the all-deps run is
  `continue-on-error` (the @nestjs/cli→@swc/cli→@xhmikosr build-tool chain is
  permanently red). Three scoped `overrides` in `package.json` keep the blocking
  gate green — `@nestjs/swagger`→`js-yaml ^5.4.3`, `@nestjs/platform-express`→
  `proxy-addr ^2.0.8`, `typeorm`→`brace-expansion ^2.1.3` (drop an override
  once the parent ships a fixed pin). The gate goes red with NO repo change
  when an advisory is published against a locked version (2026-10-07: CI on
  `a612495` failed, Deploy skipped). Two early warnings exist for that since
  2026-10-07: `.github/workflows/audit.yml` runs the same blocking audit daily
  at 07:30 VN (email on failure, also `workflow_dispatch`), and Dependabot
  security updates (enabled in repo settings; `.github/dependabot.yml` keeps
  version bumps off and groups fixes into one `chore(api)` PR). A Dependabot
  fix needing an `overrides` entry cannot be opened by the bot — the daily
  audit is the signal then. Merging a Dependabot PR deploys: do it inside the
  EC2 window, or re-run Deploy by hand after the box is up.
  Fixing locally: plain `npm audit fix`, never `--omit=dev` (it prunes every
  devDependency out of `node_modules`).
- **CD** (`.github/workflows/deploy.yml`, shipped 2026-08-03, **first successful
  production run 2026-08-06**, sha `19309f6`):
  SSHes into the EC2 and repeats the proven manual sequence — `git reset --hard
  origin/main` → `npm ci` → `db:migrate:nodeA`+`nodeB` (always BEFORE restart;
  migrations are additive) → `npm run build` → `pm2 flush` → `pm2 startOrRestart
  ecosystem.config.js --env production --update-env` → `pm2 save` → poll
  `http://127.0.0.1:3000/live` (10×5s). **Triggers on CI completion for `main`**
  (`workflow_run`; the job's `if:` drops runs whose CI conclusion is not
  `success`), so merging a PR into `main` releases. `workflow_dispatch` remains
  for redeploys no commit triggers — box stopped at merge time, rollback, env
  change. `concurrency: deploy-production`, `environment: production`. Previous sha saved to
  `~/.trybuy-deploy-prev-sha` before reset; `if: failure()` step rolls back
  (reset + `npm ci` + build + restart + `/live`); the marker is deleted before
  `cd` on every run, so an early failure aborts loudly instead of resetting to a
  stale sha. Asserts Node major 22 on the box and sources `~/.nvm/nvm.sh`
  only if it exists (non-interactive SSH shell reads no login profile). This
  box has NO nvm (seen 2026-10-08): node is already on PATH in an SSH session,
  so never tell anyone to `source ~/.nvm/nvm.sh` there. **Env changes need no
  manual pm2 step** — the workflow's `startOrRestart … --update-env` re-reads
  `ecosystem.config.js`, proven 2026-08-10 (see "Production runtime" above). It
  is a plain `pm2 restart` that replays the spawn-time snapshot; the workflow
  does not use one.
- **CD box facts** (verified 2026-08-06): checkout is `/opt/trybuy/api` (NOT
  `~/MCR/api` — older notes are wrong), owned by `ubuntu`, which is also the
  user pm2 runs under, so the workflow's `pm2 restart` hits the right daemon.
  `origin` is the SSH alias `git@github-trybuy:` (deploy key in `~/.ssh/config`),
  so `git fetch` never prompts for credentials. Node on the box is v22.23.1.
  Repo secrets set: `EC2_HOST` = `<PROD_API_DOMAIN>` (the **domain**, because
  the instance has no Elastic IP and its public IP changes on every stop/start),
  `EC2_USER` = `ubuntu`, `EC2_PATH` = `/opt/trybuy/api`, `EC2_SSH_KEY` =
  `trybuy_key_prod_Mumbai` (ed25519). Security-group `sg-0e16141656b4c24a0` must
  keep port 22 open to `0.0.0.0/0`: GitHub-hosted runners have unpredictable IPs
  and the ~4000 CIDRs in GitHub's meta API do not fit the 60-rule SG limit.
- **`production` Environment has NO protection rules.** GitHub only offers
  required reviewers / wait timers for private repos on paid plans, and this repo
  is private on Free — the section simply does not render. Accepted (CD-04): a
  green CI on `main` ships with nobody in the loop. If that ever needs a brake,
  the options are a paid plan or moving the trigger to `push: tags: ['v*']`.
- **A down Aiven instance silently cancels the release** (DEPLOY-PG-01, hit
  2026-09-16, resolved by the user restarting the service — but the failure mode
  recurs every time an instance is down). The migrate step runs on the EC2 BEFORE
  `pm2 startOrRestart` under `set -e`, so a nodeB leg dying on `getaddrinfo
  ENOTFOUND <pg host>` aborts the whole run and `if: failure()` resets prod to the
  previous sha. Node B needs no deploy to recover: pm2 holds
  inventory/payments/rewards in *waiting restart* and they reconnect on their own
  once DNS resolves (`GET /api/products/with-inventory/all` went 500 → 200 with
  real `availableStock`, not the `inventory: null` BATCH-FAIL-01 degrade). The
  code deploy does NOT retry itself — nothing re-fires `workflow_run` without a
  new push, so `gh workflow run Deploy --ref main` is the recovery step.
- **A green push is NOT a release — verify with a runtime probe, never the git
  head** (learned 2026-09-16). The 14:07Z deploy of `87fc2f8` failed on the
  nodeB migrate leg and the `if: failure()` step rolled prod back, so
  `git ls-remote origin main` reported the new sha while prod still served the
  old code. Any statement that something "is live" must come from curling prod
  for the behaviour itself. Note the probe window: the EC2 runs on a schedule
  (~08:00–18:00 VN), so outside it every probe returns curl code `000` — that is
  the box being off, not a broken deploy, and it is not evidence either way.
- **Two traps the first CD run walked into** (both fixed in `19309f6`, keep in
  mind for any future deploy script): `npm run db:migrate:*` must be called with
  `-- --confirm-production`, because `scripts/migrate-database.mjs` refuses an
  apply when `NODE_ENV=production` (which the box's `local/<node>/.env` sets) —
  it never trips locally, where the env files say `development`. And any `/live`
  probe needs the retry loop: `pm2 restart` returns before the gateway binds
  :3000, so a single `curl` always loses the race (`curl: (7) ... after 0 ms`).

## Database migrations

- **Cutoff (2026-07-17)**: all schema work through PUBID-07 is squashed into
  `database/prod-baseline-20260717/`. Retired standalone `database/*.sql` files
  must not be replayed. Empty databases use the Node A/B baseline files; later
  changes use only post-cutoff manifest migrations (`database/migrations/nodeA|nodeB/`
  + `database/migrations.manifest.json`). Historical `schema_migrations` rows are
  `baseline-absorbed`. Full policy + commands: `database.md`.
- **`nodeA-20260802-001-add-version-to-products`** — `products.version` INT NOT
  NULL DEFAULT 1 (additive, guarded). **Applied to prod Aiven 2026-08-02** before
  the code deploy. Dev auto-created the column via `synchronize:true`, so
  `db:migrate:status` reports it `[pending]` on DEV — cosmetic ledger gap only.
- **`nodeA-20260804-001-widen-product-reviews-product-id`** — widens
  `product_reviews.product_id` INT → BIGINT to match `products.id`. Applied to
  DEV Aiven, and **applied to prod Aiven 2026-08-06** by the first CD run (the
  workflow's migration step, before the restart). Background: product forces
  `synchronize:false` in prod and the entity declares `type: "bigint"`; a review
  insert against a still-INT column would silently truncate a product id past
  2,147,483,647. Widening is value-preserving → zero downtime. Runtime note: TypeORM
  maps bigint to a JS **string**, so `ProductReview.productId` is a string on
  read/delete legs — gateway rewrites it to the `prod_` public id (verified);
  `recalculateProductRating` verified on the string path.

- **`nodeA-20260811-001-add-paid-at-to-orders`** — `orders.paid_at` DATETIME NULL
  (additive, guarded) + a NULL-only backfill (non-COD at processing/shipped/
  delivering/completed, COD at completed → `updated_at`). **Applied to DEV Aiven
  2026-08-11; APPLIED TO PROD 2026-08-15** by the deploy of `6bcb6da` (the
  workflow migrates under `set -euo pipefail` before `pm2 startOrRestart`, so
  the observed gateway restart is itself proof the apply exited 0). Code that
  depends on it: `assertOnlinePaymentSettled()`
  in `orders.service.ts` (prod forces `synchronize:false`, so the column will
  not appear on its own).

- **`nodeA-20260813-001-add-order-outbox`** — creates `order_outbox` (+ index
  `idx_order_outbox_pending`) for RESIL-02; additive, guarded, no backfill.
  Dev auto-created the table via `synchronize:true`, so `db:migrate:status`
  reports it `[pending]` on DEV — cosmetic ledger gap only. **APPLIED TO PROD
  2026-08-15** by the deploy of `6bcb6da`. It had to be: prod forces
  `synchronize:false` and the orders service writes an outbox row inside every
  order-create transaction, so checkout would have failed there without the
  table. The migrate step runs before `pm2 startOrRestart` under
  `set -euo pipefail`, so the restart could not have happened had it failed.

- **`nodeA-20260818-001-add-voucher-indexes`** — VOUCHER-CONC-01: adds
  `uq_vouchers_code` (UNIQUE), `uq_voucher_redemptions_voucher_order` (UNIQUE)
  and `idx_voucher_redemptions_voucher_user` (non-unique). Additive, guarded by
  INFORMATION_SCHEMA, safe to re-run. **Applied to DEV Aiven 2026-08-18; APPLIED
  TO PROD 2026-08-26** by the deploy of `e10506f`. The two UNIQUE indexes
  deliberately ABORT rather than silently skip if the target already holds
  duplicates, so the apply exiting 0 is also proof prod carried no duplicate
  `vouchers.code` and no duplicate `(voucher_id, order_id)` pair. Code that
  depends on it: the `ER_DUP_ENTRY` → 409 mapping in `createVoucher` and the
  locking per-user re-check in `redeemVoucher` (`orders.service.ts`).

- **`nodeA-20260825-001-add-voucher-seller-id`** — VOUCHER-SHOP-01 phase 1:
  `vouchers.seller_id` INT NULL (NULL = platform voucher) + index
  `idx_vouchers_seller_active`. Additive, guarded, no backfill — existing rows
  become platform vouchers, which is exactly their pre-change behaviour.
  **Applied to DEV Aiven 2026-08-25; APPLIED TO PROD 2026-08-26** by the deploy
  of `e10506f`. It had to be: prod forces `synchronize:false` and every voucher
  read now selects `seller_id`, so an unapplied migration would have 500'd the
  whole voucher surface. Verified live on prod after the deploy —
  `GET /api/order/vouchers/mine` → 200 and `POST /api/order/vouchers/available`
  prices the seeded `TRYBUY10` with `sellerId: null` / `scope: "platform"`.

- **`nodeA-20260911-001-add-expected-delivery-time-to-orders`** — GHN-ETA-01:
  `orders.expected_delivery_time` DATETIME NULL. Additive, guarded by
  INFORMATION_SCHEMA, no backfill (the ETA exists only in a GHN response, so
  recovering it for old rows would cost one API call per order). Dev auto-created
  the column via `synchronize:true`, so `db:migrate:status` reports it `[pending]`
  on DEV — cosmetic ledger gap only. **APPLIED TO PROD 2026-09-16.** It landed in
  the 14:07Z deploy that then failed on the nodeB leg: the `if: failure()` step
  rolls back the CODE, never the SCHEMA, so the column survived the rollback. The
  14:39Z redeploy confirms it — `[apply] target=nodeA pending-check=8` with no
  pending entries, `target=nodeB pending-check=0`. Worth remembering generally: a
  rolled-back deploy can still leave prod's schema advanced past its code.

- **`nodeA-20260925-001-add-cart-unique-constraints`** — AUD-0925-02 /
  CART-UNIQ-01: merges duplicate carts/lines, then adds `uq_carts_user_id` and
  the functional `uq_cart_items_cart_product_sku`
  (`cart_id, product_id, (COALESCE(sku_id,0))`, needs MySQL ≥ 8.0.13). Guarded
  by INFORMATION_SCHEMA, safe to re-run. Unlike 20260818-001 it MERGES
  duplicates instead of aborting, so the CD migrate step cannot be blocked by
  user-created data. **Applied to DEV Aiven 2026-09-25** (0 duplicates there;
  the merge was exercised on scratch copies). **APPLIED TO PROD 2026-09-27** by
  the CD deploy of `2456fbf` (`[applied]` at 14:16:59Z, before the 14:18:08Z
  `pm2 startOrRestart`). The code does not depend on it
  to run (without the index the `ER_DUP_ENTRY` paths simply never fire), so the
  order of schema vs code is harmless. On a real table MySQL drops the implicit
  FK index `FK_6385a745d9e12a89b859bb25623` because the new index's `cart_id`
  prefix now serves the FK — expected, not a failed apply.

- **`nodeA-20260928-001-add-export-jobs`** — EXPORT-CSV-01 T5: new table
  `export_jobs` (job row + the CSV as MEDIUMBLOB), `uq_export_jobs_public_id`,
  `idx_export_jobs_state`, `idx_export_jobs_requested_by`. Guarded CREATE TABLE,
  safe to re-run, no backfill. DEV auto-created the table via
  `synchronize:true`; `db:migrate:status` reads it `[applied]` on DEV
  (2026-09-28). **Prod-owed.** The CD
  migrate step applies it before `pm2 startOrRestart`; if it did not, the code
  still boots, the 30 s worker cron logs `[EXPORT-JOB] worker pass failed` every
  tick, and the five `export/jobs` routes 500. The sync export routes do not
  touch the table.

- **`nodeA-20260928-002-add-order-checkout-voucher-columns`** — VOUCHER-SHOP-01
  phase 2: `orders.checkout_id` VARCHAR(36) NULL + `idx_orders_checkout_id`,
  `orders.platform_voucher_code` NULL. Guarded by INFORMATION_SCHEMA, additive,
  no backfill (NULL is the correct value for every pre-existing order).
  **`[applied]` on DEV 2026-09-28. Prod-owed**, and it must land BEFORE the
  code: the orders entity selects both columns, so without them every order read
  and write fails with `ER_BAD_FIELD_ERROR`. The CD migrate step runs before
  `pm2 startOrRestart`, which gives exactly that order.

- **`nodeA-20261001-001-add-notification-product-public-id`** —
  WISHLIST-ALERT-01: `notifications.product_public_id` VARCHAR(32) NULL. Guarded
  by INFORMATION_SCHEMA, additive, no backfill (NULL is right for every existing
  row, which is not a wishlist alert). **`[applied]` on DEV 2026-10-01.
  Prod-owed**, and it must land BEFORE the code: the notification entity selects
  the column, so without it every notification read and write fails with
  `ER_BAD_FIELD_ERROR` — the bell, the list, every lifecycle notice.

- **`nodeA-20261002-001-add-order-status-history`** — ORDER-TIMELINE-01: new
  table `order_status_history` (`order_id`, `from_status` NULL, `to_status`,
  `created_at` DATETIME(6)) + `idx_order_status_history_order (order_id,
  created_at)`. Guarded CREATE TABLE, additive, no backfill (status changes
  were never persisted before, so there is nothing to backfill from).
  **`[applied]` on DEV 2026-10-02. Prod-owed.** Order of schema vs code is
  survivable: without the table every status change still commits and only
  logs `status history … not recorded`, but `GET /api/order/:id/history`
  answers 500.

- **`nodeA-20261002-002-add-return-request-image-urls`** — RETURN-PHOTO-01:
  `order_return_requests.image_urls` JSON NULL. Guarded by INFORMATION_SCHEMA,
  additive, no backfill (NULL = no photos; the gateway exposes it as `[]`).
  **`[applied]` on DEV 2026-10-02. Prod-owed**, and it must land BEFORE the
  code: the return-request entity selects the column, so without it every
  return-request read and write fails with `ER_BAD_FIELD_ERROR`. No Cloudinary
  setup needed — the prod physical folder `trybuy-prod/returns` is created on
  first upload.

- **`nodeA-20261002-003-add-shipping-history-and-return-request-indexes`** —
  SWEEP-1002-02: `idx_shipping_history_order (order_id, created_at)`,
  `idx_order_return_requests_order (order_id)` and
  `idx_order_return_requests_user (user_id)`. Index-only, each guarded by
  INFORMATION_SCHEMA.STATISTICS, online DDL (`ALGORITHM=INPLACE, LOCK=NONE`).
  **`[applied]` on DEV 2026-10-02. Prod-owed**, but order vs code does not
  matter: no query depends on it, it only turns the per-order full scans into
  `ref` lookups. The entities declare the same names in `@Index`, so a DEV
  service under `synchronize:true` creates identical indexes and the migration
  then no-ops — a watch-mode `start:nodeA` did exactly that on DEV before the
  migration ran.
- **`nodeA-20261128-001-add-orders-created-at-index`** — ADMIN-ORDERS-PERF-01:
  `idx_orders_created_at_id (created_at, id)` for the unfiltered admin order
  list (`ORDER BY created_at DESC, id DESC`). Before it, the only created_at
  index led with `status`, so page 1 was a full scan + filesort (~40ms SQL at
  50k orders, linear in the table). Index-only, guarded, online DDL.
  **`[applied]` on the local Docker MySQL 2026-11-28. Prod-owed**: the CD
  migrate step applies it on the next deploy, and order vs code does not
  matter (no query needs it to be correct). The entity declares the same
  name in `@Index`. Deep pages (OFFSET ~10k) still filesort: the optimizer
  prefers a scan there, which is accepted for an admin console.

### Pre-cutoff applied-migration history (fresh-DB reference only)

All absorbed into the 2026-07-17 baseline; listed for context on WHY columns
exist. Never replay on a baseline-bootstrapped DB: P1-03 social `posts.product_id`
+ `post_reports`; P1-06 chat read-tracking (`user1/2_last_read_at`); P2-02 order
snapshot (`order_items.product_image`/`sku_label`); F1 `product_reviews`; F2
`order_return_requests` + orders status enum extend; F3 `vouchers`/
`voucher_redemptions` + `orders.voucher_code`/`discount_amount`; F5 moderation
columns on `post_reports`/`posts`; F6 `wishlist_items`; AI-02 risk columns on
`products`; shipping roles (`logistics_operator`/`shipping_manager`, `shipping`
resource — authorization driven by `apps/user/src/rbac/grants.ts`, not DB JSON);
user `user_addresses`; social-notification metadata (`notifications.post_id`/
`actor_id`/`preview`, `order_id`→BIGINT); PERF-04/05/06 indexes;
GHN-ADDR-01 `orders.to_district_id`/`to_ward_code` (applied to prod 2026-07-30);
PUBID-00..07 `public_id` columns.

## Seed / fresh-environment bootstrap (SEED-01, 2026-07-29)

An empty catalog makes `scripts/load/baseline.mjs` abort (`No prod_ product
found`). The prod baseline seeds NO categories, product create rejects
non-`active` categories, and shop-submitted categories stay `pending` — a shop
account alone cannot bootstrap. Run `node scripts/seed/seed-products.mjs --count 8`
(credentials in gitignored `api/.env.seed`, template `.env.seed.example`; needs a
shop AND an admin account) to create+approve 5 categories and N image-less
products with `stockQuantity`. `--dry-run` reports without writing. Images
deliberately skipped — add later via `PATCH /api/products/:id` after a real
Cloudinary signed upload. **Env caveat:** `.env.seed` is read ONLY by the seed
script — service runtime config, including the whole payment block
(`FRONTEND_URL`, `VNP_*`, `ZALOPAY_*`), belongs in `local/nodeB/.env` (missing it
caused PROD-PAY-01). A fresh bootstrap must BOTH fill `local/node{A,B}/.env` from
the `.env.example` templates (then `pm2 restart ... --env production`) and run
the seed script.

**Local dev DB + perf-test load data (2026-11-28).** Aiven deleted the free DEV
MySQL for inactivity, so local nodeA runs on `docker compose -f
docker-compose.db.yml up -d` (`trybuy-mysql`, bootstrapped from
`database/prod-baseline-20260717/nodeA-mysql-baseline.sql` + `npm run
db:migrate:nodeA`); nodeB stays on the DEV Aiven PostgreSQL. For query/index
work at realistic volume, `node scripts/seed/seed-load-data.mjs` bulk-inserts
10k products / 50k orders / 20k reviews (users `load.*`, skus `LOAD-%`, PG
`inventory_v2` rows too) straight into the DB in ~15s, bypassing the API so no
embeds, mail, notifications or outbox rows fire; `--purge` removes exactly that
set. Local-only by its guards. A local run measures query plans and before/after
deltas, never capacity (SCALE-06 gate rule in `scripts/load/baseline.mjs`).

## GHN shipping reference

- **Env** (`local/nodeA/.env`): `GHN_API_URL=https://dev-online-gateway.ghn.vn/shiip/public-api`,
  `GHN_API_TOKEN`, `GHN_SHOP_ID=200481`; `GHN_WEBHOOK_SECRET` required on the
  gateway webhook (`x-ghn-webhook-token` header preferred; `?token=` still
  accepted but logs a deprecation warn — removal gated by OQ-2). Webhook body
  runtime-validated (`GhnWebhookDto`, extra GHN fields tolerated); rate limit
  300/60s.
- **Webhook dual-path**: served at BOTH `POST /ghn/webhook` (legacy) AND
  `POST /api/ghn/webhook` — same handler, both excluded from the global `api`
  prefix. Body accepts PascalCase (`OrderCode`/`Status`, real GHN) or snake_case
  (manual tests). Public-URL registration is operational: email api@ghn.vn at
  deploy time.
- **shipping_address format**: pipe-delimited
  `name|phone|addr|ward|district|province`; GHN failure non-fatal (order saved
  with `ghn_order_code=null`).
- **Address ids at checkout (GHN-ADDR-01)**: `orders.to_district_id` INT NULL +
  `to_ward_code` VARCHAR(20) NULL persist the GHN location from the FE checkout
  dropdowns (optional `toDistrictId`/`toWardCode` on `POST /api/order` +
  `POST /api/order/shipping-fee`; both DTOs have `@Type(() => Number)` on
  `toDistrictId`; `toWardCode` stays `@IsString()` — ward codes can carry leading
  zeros). When BOTH present, waybill/fee-preview use the exact ids and skip
  free-text resolution; a partial pair is treated as absent → free-text fallback.
  Runtime-verified on prod 2026-07-30 (4/4).
- **Sandbox fees are always 0 — not a bug (probed 2026-08-07).** The dev gateway
  (`dev-online-gateway.ghn.vn`, used by local AND prod) answers
  `code: 200 Success` with `total_fee: 0` and every component zero on BOTH
  `/v2/shipping-order/preview` and `/v2/shipping-order/fee`, for every
  destination district/ward and every weight. `service_type_id: 2` ("Hàng nhẹ",
  what `buildShippingOrderBody` sends) prices at zero; "Hàng nặng" rejects a 2 kg
  parcel as an invalid weight. So `shippingFee: 0` on `POST /api/order/shipping-fee`
  and on created orders is EXPECTED — it is not a missing seller origin, not a
  same-district rule, and not a dropped item `weight`. Real fees require real GHN
  production credentials. Do not "fix" this in code.
- **Free-text address resolution** (fallback when ids absent,
  `apps/orders/src/ghn/ghn.service.ts`): ward/district/province resolved via
  master-data (`GET /master-data/province|district|ward`, 24h TTL cache) using
  `normalizeAddressPart` (NFD strip, đ→d, drops VN admin prefixes) +
  `rankMasterDataMatches` (exact first, then containment). Walks ALL ranked
  candidates and falls through stub entries (GHN dev sandbox has polluted
  duplicate provinces, e.g. "Hà Nội 02" ProvinceID 2002 with 0 districts).
  Unresolvable → 400. Best-effort: garbage placeholder addresses can resolve to a
  wrong-but-valid location (see `known-behaviors.md`).
- **ready-to-ship gating**: `PATCH /api/order/:id/ready-to-ship` (seller,
  CONFIRMED→PROCESSING) creates the GHN waybill BEFORE advancing and persists
  `ghnOrderCode`. GHN create failure propagates and the order stays CONFIRMED —
  never PROCESSING without a waybill. For COD the waybill is created at
  ORDER-CREATE time, so ready-to-ship just re-uses the existing code.
- **COD**: handled via GHN `cod_amount`; payments service guard skips COD orders
  (no payment row).
- **Status map** (`mapGhnStatus`, webhook + manual sync): `picking|picked`→SHIPPED,
  `delivering`→DELIVERING, `delivered`→COMPLETED (+stock consume/COD
  payment_completed), `cancel` + any `*return*`→CANCELED (+release reserved stock
  + `ORDER_CANCELED_EVENT`, no cancel pushed back to GHN). Forward-only by rank;
  terminal orders untouched. Everything else keeps the local status: the ten
  recognised no-local-equivalent statuses (`GHN_STATUSES_WITHOUT_LOCAL_STATUS`
  in `libs/constant/shipping.constant.ts` — `ready_to_pick`, the in-transit
  legs, `delivery_fail`, `exception`, `damage`, `lost`) log at `log` level and
  write "acknowledged; no local equivalent"; anything else logs at `warn` and
  writes "Unhandled GHN status" (GHN-FAIL-01, 2026-08-16).
- **Admin actions (B1 cancel/return)**: `POST /api/order/admin/ghn/orders/:id/cancel`
  and `:id/return` (`@CheckPermission("shipping","update:any")`). Both call GHN
  `POST /v2/switch-status/{cancel|return}` and resolve the local order to
  CANCELED via `applyAdminGhnAction` (release stock + `ORDER_CANCELED_EVENT`).
  GHN rejection → re-throw (4xx/5xx) + `success:false` ACTION `shipping_history`
  row, local order untouched. Allowed matrix (`getAvailableShippingActions`):
  `cancel` for CONFIRMED/PROCESSING/SHIPPED, `return` for SHIPPED/DELIVERING —
  both only with non-null `ghnOrderCode` on a non-terminal order; else 400.
- **Admin actions (B2 update-COD/receiver)**: `POST .../:id/update-cod`
  (`{codAmount}` ≥0; 0 clears) and `:id/update-receiver`
  (`{toName?,toPhone?,toAddress?}`, ≥1 required). GHN `POST
  /v2/shipping-order/updateCOD` / `/v2/shipping-order/update`. On success:
  persist locally (`codAmount` / rewrite `name|phone|addr` head of
  `shippingAddress`) + `success:true` ACTION row; on reject: re-throw +
  `success:false` row. Window: CONFIRMED/PROCESSING with non-null `ghnOrderCode`.
- **Shop-callable GHN surface (live probe, not guessed)**: `cancel`, `return`,
  `storing`, `updateCOD`, `update` (receiver). `delivered|deliver|delivering` →
  400 "không tìm thấy permission command" → delivery-again is NOT shop-callable
  (GHN drives redelivery internally); dropped from Phase 2.
- **Demo-status endpoint (DEMO ONLY)**: `POST /api/order/admin/ghn/orders/:id/demo-status`
  simulates a GHN status without calling GHN, through the same
  `mapGhnStatus`/`applyGhnStatus` path (MANUAL_SYNC history row with
  `action:"demo_status"`). Body `{ghnStatus}` ∈ `ready_to_pick|picking|delivering|
  delivered|delivery_fail|waiting_to_return|returned|cancelled`. Gated by env
  `GHN_DEMO_ENDPOINTS_ENABLED` (else 403). **This demo project deliberately keeps
  it enabled even in prod.** When ON and the latest history row is a
  `demo_status`, GHN order detail overlays that status as `ghnDetail.status` so
  the console badge advances like a real webhook.
- **Stale-reservation sweeper** (orders): hourly `@Cron` cancels
  PENDING/CONFIRMED/PROCESSING orders with `ghn_order_code` null older than
  `ORDER_STALE_RESERVATION_TTL_HOURS` (default 24h), reusing the idempotent
  cancel flow. Orders with a GHN code are never swept.

## RabbitMQ dead-letter queue (RMQ-DLQ-01, 2026-10-01)

- **Mechanism: a broker POLICY, not queue arguments.** Re-declaring an existing
  queue with `x-dead-letter-*` args is a `PRECONDITION_FAILED` channel error, so
  the gateway PUTs two policies through the management HTTP API on every
  startup: `trybuy-dead-letter` (priority 0, every queue except the DLQ and
  `amq.*` → default exchange, routing key `trybuy.dead_letter`) and
  `trybuy-dead-letter-cap` (priority 1, DLQ only, `max-length` 10000,
  `drop-head`). It also asserts the durable `trybuy.dead_letter` queue.
- **Needs the management API reachable from the gateway.** `docker-compose.yml`
  already binds `127.0.0.1:${RABBITMQ_MANAGEMENT_PORT:-15672}` and the image has
  the plugin. Env: `RABBITMQ_MANAGEMENT_PORT` (default 15672),
  `RABBITMQ_MANAGEMENT_HOST` (default `RABBITMQ_HOST`); credentials are the AMQP
  `RABBITMQ_USER`/`RABBITMQ_PASS`, so that user needs the `policymaker` (or
  `administrator`) tag. **Fail-open**: unreachable or refused ⇒ one warn line
  and the gateway boots anyway, with no dead-lettering. Check it applied:
  the gateway log line `Dead-letter policy applied`, or the management UI
  Admin → Policies on vhost `rabbit-trybuy`.
- **Admin routes** (`@Roles("admin")`): `GET /api/admin/dead-letters?limit=1..50`
  (peek, non-destructive — but every peeked message comes back marked
  `redelivered`) and `POST /api/admin/dead-letters/replay {count:1..100}`
  (republish to the queue that rejected it). Replay is bounded by the DLQ depth
  at call time. Purge has no route: `rabbitmqctl purge_queue trybuy.dead_letter
  -p rabbit-trybuy` inside the container.
- Residual behaviour (what dead-letters and what never does): `known-behaviors.md`
  → RMQ-DLQ-01.

## Product Q&A assistant (PRODUCT-QA-01, 2026-10-07)

- **Process:** nodeB `assistant`, TCP :3010, loads `local/nodeB/.env`, pm2 PG
  pool 2 (`ecosystem.config.js`). One more Node process on the nodeB host —
  check `free -m` headroom before the first deploy.
- **Env (nodeB only, never sent to the FE):** `GEMINI_API_KEY` (AI Studio, free
  tier). Unset ⇒ the assistant still boots, indexes nothing, and an ask answers
  503 `ASSISTANT_UNAVAILABLE` (`NO_SOURCES` for a never-indexed product).
  Optional overrides with their defaults are listed in
  `local/nodeB/.env.example` (`GEMINI_EMBED_MODEL`, `GEMINI_MODEL`, the two
  timeouts, `RAG_MIN_SIMILARITY`, `RAG_MAX_CHUNKS_PER_PRODUCT`,
  `RAG_RETRY_BATCH`, `RAG_MAX_ATTEMPTS`). Free-tier traffic may be used by
  Google for training: review text is indexed with phone numbers and emails
  redacted, and nothing else about a user is sent.
- **pgvector:** `nodeB-20261007-001-add-rag-tables` runs
  `CREATE EXTENSION IF NOT EXISTS vector` — the first extension in the nodeB
  database. If Aiven refuses it the whole file rolls back and nothing is
  recorded. The assistant connection is `synchronize:false` everywhere, so the
  tables exist only through that migration.
- **Indexing:** event-driven from `product.index_changed`. A Gemini failure
  leaves the product `pending`; a 5-minute cron retries up to
  `RAG_RETRY_BATCH` pending rows (oldest first) until `RAG_MAX_ATTEMPTS`, after
  which only the next write to that product retries it. An unchanged content
  hash skips Gemini entirely.
- **Backfill (once per environment, after the migration and with the
  assistant up):** products written before the assistant existed have no row.
  From the api root on the nodeA host (reads `local/nodeA/.env`:
  `MYSQL_*`, `RABBITMQ_*`):

  ```bash
  npm run rag:backfill -- --dry-run    # count + queue depth, publishes nothing
  npm run rag:backfill                 # one event per active product, 4s apart
  npm run rag:backfill -- --from-id=N  # resume after an interruption
  ```

  `RAG_BACKFILL_DELAY_MS` (default 4000) paces it under the embed quota;
  `RAG_BACKFILL_LIMIT` caps the count. It refuses to run when the
  `ASSISTANT_PRODUCT_SERVICE` queue does not exist (the assistant has never
  started on that broker). Re-running is safe — unchanged products skip Gemini.
  Check progress with `SELECT status, count(*) FROM rag_documents GROUP BY status`.
- Residual behaviour: `known-behaviors.md` → PRODUCT-QA-01.

## Payments

- `payment_methods.is_active` controls active options; `PAYMENT_GATEWAY` env is
  fully unused (strategy chosen per-request from `paymentMethod`).
- `VNPAY_IPN_URL` in `vnpay.config.ts` is dead code — VNPay reads the IPN URL
  from the merchant portal, never from the request.
- **VNPay sandbox redirect codes** (learned 2026-10-08, VNPAY-TMN-71-01):
  `Error.html?code=71` = "Website này chưa được phê duyệt" — the terminal
  (`VNP_TMN_CODE`) exists but is not approved. It is checked BEFORE the
  signature (a wrong hash still gives 71) and does not depend on
  `vnp_ReturnUrl` or the Referer, so no code or domain change fixes it.
  `code=72` = unknown terminal. Fix for 71: re-register at
  `sandbox.vnpayment.vn/devreg` (or fix the terminal's website in the merchant
  portal), set the new `VNP_TMN_CODE` + `VNP_HASH_SECRET` in the nodeB env,
  restart payments, and test with a NEW order — a payment row stores its URL
  already signed with the old terminal.
- `vnp_IpAddr` is always `127.0.0.1`: the URL is built in the RMQ
  `order_created` consumer, which has no request context. Sending the real
  client IP would mean threading it gateway → orders → the event → payments.
  `vnp_TxnRef` (`<epochMs><orderPk>`) still embeds the numeric PK, because
  `verifyCallback` matches the payment by it; `vnp_OrderInfo` / the ZaloPay
  `description` carry only the public `ord_` id (none for a multi-order payment).

## Feature ops contracts

- **PDF invoice** (2026-07-15, no migration): `GET /api/order/:id/invoice` → A4
  PDF. Access = buyer OR order's seller OR admin (else 403; role threaded to
  orders TCP as `requestingUserRole`). Vietnamese glyphs need the bundled Roboto
  TTFs at `apps/orders/src/invoice/fonts/*.ttf` — webpack copies them via the
  orders `assets` entry in `nest-cli.json`; if a build drops them Vietnamese
  renders blank, keep that assets rule. Invoice number
  `INV-YYYYMM-<6-digit orderId>`; VAT line intentionally not rendered; generator:
  `apps/orders/src/invoice/invoice.generator.ts`.
- **Forgot-password** (2026-07-11, no migration): `POST /api/user/forgot-password`
  (`@Public`, 5/60s, always generic 201) + `POST /api/user/reset-password`
  (`@Public`, 10/60s, `{email, code, newPassword}`). 6-digit crypto code stored
  PLAINTEXT in Redis `user:pwreset:code:<userId>` (**TTL 60s** as of 2026-09-09,
  was 600s — **not on prod yet**, held as release class C until the storefront
  stops hardcoding "10 phút"; until that push lands, prod still expires at 600s
  — deliberate: short TTL + attempt cap `user:pwreset:attempts:<userId>`
  max 5 + 60s resend cooldown; enables self-test via
  `docker exec redis redis-cli GET ...`). The TTL must never drop BELOW the 60s
  resend cooldown, or the code dies while the user is still barred from asking
  for a new one; equal is the tightest safe value. The duration quoted in the
  email is derived from that constant (`Math.round(TTL / 60)` → "1 phút"), so
  changing the constant changes the mail — never hardcode it in the template.
  Email via dependency-free `MailerService` (`libs/common/src/mailer/`,
  implicit-TLS SMTPS, e.g. Gmail :465 app password; env `SMTP_*` — keys in
  `local/nodeA/.env.example` only; the real `.env` is write-denied to agents).
  SMTP unconfigured → user service logs the code, endpoint still 201.
  **Live on prod since 2026-09-09**, on a Gmail app password (:465 implicit TLS
  — the mailer does not speak STARTTLS, so :587 hangs to the 15s timeout).
  Correction: this entry previously read "Live since 2026-08-29", which was
  never true of PROD — the box had no `SMTP_*` at all until 2026-09-09, and
  every reset mail before that was only logged. Do not trust that date if it
  resurfaces elsewhere. How to actually verify, since the endpoint answers a
  generic 201 either way and `pm2 env <id>` cannot see what `dotenv` loaded:
  time the send branch against the 60s-cooldown branch of the same endpoint —
  ~0.3s delta means SMTP is UNSET (the config resolves to null with zero I/O),
  ~4s means a real Gmail session.
  The mail is HTML (`renderPasswordResetEmail`, MAIL-UI-01) with the code in the
  subject;
  `nest start --watch` does NOT re-read `.env`, so after editing SMTP keys touch
  a source file of the user AND notification services or they keep the old env.
- **Order email notifications** (F7, 2026-07-12, no migration): notification
  service mirrors order in-app notifications to email, best-effort. Handlers:
  `order_created` (buyer — NEW consumer; also a new in-app notification type/WS
  push), `payment_completed` (buyer), `order_canceled` (buyer),
  `order.return_requested` (seller), `order.return_approved|rejected` (buyer).
  `emailUser` NEVER throws — TCP/mail failure logs a warn, RMQ ack/nack
  unchanged. Needs `SMTP_*` in the notification service env for real delivery.
  **HTML since MAIL-UI-02 (2026-09-08)** — one template for all nine events,
  with a "Xem chi tiết đơn hàng" button built from `FRONTEND_URL` entry [0]
  (buyer ⇒ `/order/<publicId>`, seller ⇒ `/sell/orders`). That is why
  `ecosystem.config.js` injects `FRONTEND_URL` into the notification service;
  unset ⇒ the mail still ships, just without the button. `nest start --watch`
  does NOT re-read `.env`, so touch a notification source file after editing it.
- **Checkout addressing** (2026-07-01): GHN master-data proxy
  `GET /api/shipping/{provinces,districts?provinceId=,wards?districtId=}`
  (JwtAuthGuard; items `{id,name}`, id = GHN code — number for province/district,
  string WardCode; FE never sees the GHN token). Per-user address book
  `GET/POST /api/user/me/addresses`, `PATCH .../:id`, `PATCH .../:id/default`,
  `DELETE .../:id` (scoped to `req.user.id`; single-default invariant enforced in
  a tx; not-owned/unknown → 404). Order money fields (`total`/`codAmount`/
  `shippingFee`/`discountAmount`) serialize as JSON numbers (`decimalToNumber`).
- **Seller/admin analytics** (F4, 2026-07-01, read-only, no migration):
  `GET /api/order/seller/analytics` (self-scoped) + `GET /api/order/admin/analytics`
  (`@CheckPermission("shipping","read:any")`) → orders TCP `order.analytics`.
  Query: `from`/`to` ISO (default last 30 days; from>to → 400), `interval`
  `day|month`, `topN` 1–50 (default 5). Response `{scope, from, to, interval,
  summary{totalRevenue,completedOrders,totalOrders,averageOrderValue},
  revenueOverTime[], statusDistribution (zero-filled), topProducts[]}`. Revenue =
  goods GMV over COMPLETED orders only (excludes shipping + discount).
  Route ordering: `seller/analytics` + `admin/analytics` BEFORE `seller/:id`.
- **Post moderation** (F5, 2026-07-02): RBAC resource `post` (admin
  `read:any`/`update:any`/`delete:any`, in-memory grants). Gateway
  `social/admin`: `GET reports?status=&page=&limit=` (grouped by post),
  `POST posts/:id/{hide,unhide,dismiss}`, `DELETE posts/:id` (tx-removes post +
  reports). Hidden posts excluded from all feeds; `GET /social/posts/:id` → 404
  when hidden.
- **Low-stock endpoint** (2026-07-06): `GET /api/inventory/low-stock` —
  `@Roles("shop","admin")`. Admin → all rows; shop → auto-scoped server-side via
  `GET_PRODUCT_IDS_BY_SELLER` (empty → `[]` without hitting inventory). Returns
  `Inventory[]` (max 100, `availableStock ASC`, `isActive` only; bigint ids as
  strings; + denormalized `productName: string | null` since 2026-07-10).
  Remaining HTTP inventory surface: `POST /api/inventory`,
  `GET /api/inventory/product/:productId` (`@Public`), `PUT /api/inventory/:id`.
- **Cloudinary**: client uploads direct; server signs via
  `POST /api/upload/signature`; allowed logical folders `trybuy/products`,
  `trybuy/posts`, `avatars`. Upload `publicId` must be a basename matching
  `${userId}_...`; delete `public_id` must be full `<folder>/${userId}_...`
  unless admin; invalid folder → 400, foreign prefix → 403 (before Cloudinary is
  called). Signatures sign `allowed_formats` (SEC-M8): products/avatars
  `jpg,png,webp`, posts `jpg,png,webp,mp4` — FE must forward the returned field
  to Cloudinary. Orphan cleanup is server-side (SEC-M7:
  `CloudinaryService.destroyAssets` in `libs/common/src/cloudinary/`, wired
  post-commit into social/product/user mutations; needs `CLOUDINARY_*` env or it
  warns and no-ops). Folders switch by `NODE_ENV` (2026-07-15): production →
  `trybuy-prod/products|posts`, else `trybuy/products|posts`; avatars always
  legacy `avatars`. Logical→physical resolved server-side
  (`resolvePhysicalUploadFolder`); DTO validators + FE keep the STABLE logical
  names — no FE change needed.
