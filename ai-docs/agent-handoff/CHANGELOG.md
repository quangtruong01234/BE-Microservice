# CHANGELOG — TryBuy Backend

> Historical record of completed work. **NOT auto-loaded** by any agent entry point.
> Read on demand only when you need the history/rationale of a past change.
> Current state (overview, active tasks, known issues) lives in `snapshot.md`.

## Completed Milestones

- **ADMIN-ORDERS-PERF-01 — admin and seller order lists fixed on the 50k-order
  load dataset; the seller list now pages newest first (2026-11-28). Release
  class A, orders (nodeA) only, 1 index-only migration.** Measured on the local
  Docker MySQL against `http://127.0.0.1:3000`. Use 127.0.0.1, not
  `localhost`: Windows' IPv6 fallback adds ~210ms per request.
  - **Admin list** `GET /api/order/admin/orders`: 195ms → ~22ms on page 1, and
    the orders TCP leg went from ~176ms to ~13ms. There were two causes:
    - `findAndCount({ relations: ["items"], skip, take })` made TypeORM page
      through a DISTINCT join and count with COUNT(DISTINCT) over
      `order_items`. Items are now loaded by a separate
      `attachOrderItems()` (one `IN` query), after the page is cut.
    - `orders` had no index that leads with `created_at`, so the
      unfiltered `ORDER BY created_at DESC` was a full scan plus a
      filesort. The new `idx_orders_created_at_id (created_at, id)` turns it
      into a backward index scan.
    - Residual: deep pages (page 500, OFFSET ~10k) still take ~100ms, because
      the optimizer prefers a scan there. Accepted for an admin console.
  - **Seller list** `GET /api/order/seller`: had the same join pattern. Items
    are attached after paging too, and it now sorts by `createdAt DESC,
    id DESC`.
    - Correctness bug: before this change it had **no ORDER BY at all**, so
      page 1 mixed dates from July to November and rows could repeat or
      vanish between pages.
    - It is ~75ms for a seller with 1,569 products and 2,536 orders. ~37ms of
      that is SQL; the rest is the product-ids TCP leg and enrichment.
      Filtering by `orders.seller_id` would be faster, but it changes the
      filter's meaning and was not done.
  - Investigated, not a code problem:
    - `GET /api/products/trending` takes 1.2–1.4s cold. Its inventory leg is
      network RTT to Aiven dev PG (~133ms per query, ~4s TLS connect) and the
      SQL executes in 0.1ms. Cached responses take 5ms.
    - `GET /api/order/admin/analytics` takes ~140ms. That is 3 indexed
      aggregations over ~16k orders in the 30-day window, roughly 30x prod
      volume, so no change.
  - Tests: 3 new unit tests in `orders.service.spec.ts`. Two fail on the old
    code. The orders suite is 212/212; tsc, eslint and `check:conventions`
    are clean. The migration dry-run is green, it is applied locally, and a
    re-run is a no-op.

- **PROD-METRICS-01 — real production traffic numbers from Grafana in
  METRICS.md and the README (2026-10-08). Release class A, docs + a read-only
  script, no service code.**
  - Tool: `scripts/grafana-report.mjs` (`npm run metrics:prod -- --from
    <UTC> --to <UTC>`). It reads the gateway's scraped `/metrics` history
    from Grafana Cloud with the Viewer token in `../.agent-local/prod-endpoints.md`
    and prints the markdown that METRICS.md quotes.
  - Bug found before quoting: `counterDeltas` flagged a restart when a boot
    fell between two steps, but the first step after a boot still resolves to
    the OLD process's last scrape. The script then counted that stale
    cumulative total as fresh, which counted the whole earlier run twice. Over
    10-08 09:05–12:10 that gave 2,802 requests and a fake busiest minute of
    1,349 at the 11:29 deploy. Fix: compare `process_start_time_seconds` at
    the same step as each counter sample. The result is 1,453 requests and a
    peak of 70/min, which matches an independent per-minute recount
    (1,453). The latency buckets go through the same function, so the fix
    covers them too.
  - Cross-check against the `trybuy-gateway` dashboard queries over the same
    session: `increase()` gives 1,307 (lower, as expected, because it drops
    each new series' first sample). Its p50/p95 of 65/410 ms agree with the
    script's 67/440 ms.
  - Window, picked by the user: 2026-10-07 18:50 → 2026-10-08 12:10 UTC,
    covering both FE test sessions. Builds `96e87ca` → `a5c4448`. Result:
    1,944 requests over 123 routes, 0 5xx, p50/p95/p99 66 ms/423 ms/1.16 s,
    151 MiB max RSS.
  - No unit test: `scripts/*.mjs` has no test harness. The fix was verified
    against raw Grafana samples instead. prettier, eslint, `check:conventions`
    and the hostname/token `git grep` are clean.

- **VNPAY-TMN-71-01 — VNPay sandbox code 71 diagnosed; the provider page no
  longer shows the internal order id (2026-10-08). Release class A, payments
  (nodeB) only, no migration.** From FE prod route test 7.1: every VNPay
  checkout ended on `Error.html?code=71`.
  - Diagnosis: 71 is "website not approved" for the terminal. Both our
    terminals get it — prod `C8XARG2R` and local `JQNZCA3V` — while a bogus
    terminal code gets 72. 71 comes back with a wrong signature too, and
    whatever `vnp_ReturnUrl` / Referer is sent, so it is decided before any
    check our code influences. The fix is a sandbox re-registration plus new
    `VNP_TMN_CODE` / `VNP_HASH_SECRET` — tracked as a user action in
    snapshot §Prod-owed; the codes are documented in `ops-runtime.md`
    §Payments.
  - Code (the entry's side note): `vnp_OrderInfo` and the ZaloPay
    `description` were `Payment for order <numeric PK>` (a PUBID-01 leak on
    the hosted page). A new `buildPaymentDescription`
    (`apps/payments/src/payment-strategy.interface.ts`) uses the `ord_` id,
    which `issueGatewayPaymentUrl` (`payments.service.ts`) now passes as
    `PaymentOrder.publicId`; a multi-order payment, which has no public id,
    gets `Payment for TryBuy order`. Used by `vnpay.service.ts` and
    `zalopay.service.ts`.
  - Not changed: `vnp_IpAddr` stays `127.0.0.1` (the URL is built in the RMQ
    consumer, so a real IP needs it threaded through `order_created` — a
    multi-service change for a sandbox-only field); `vnp_TxnRef` still
    embeds the PK because callback matching depends on it.
  - Unit: two new `VNPayStrategy.createPayment` tests in
    `vnpay.service.spec.ts` were red against the old code (received
    `Payment for order 51`), then green. `payments.service.spec.ts`
    expectations now include `publicId`. `npx jest apps/payments`: 5 suites /
    32 tests passed. `tsc`, eslint and `check:conventions` clean.
  - Runtime, local (DEV): a VNPay order `ord_8hDrFnSJqBuJAPIC` → 201;
    `GET /api/order/:id/payment-url` → 200, the decoded URL carries
    `vnp_OrderInfo=Payment for order ord_8hDrFnSJqBuJAPIC` and the
    `payment-result?order=ord_…&method=vnpay` return URL. Opening it → 302
    `Error.html?code=71`, the same as prod, which confirms the terminal is
    the blocker. The test order was canceled (200).
- **CHECKOUT-INACTIVE-01 — a deactivated product could be ordered through an
  active SKU (2026-10-08). Release class B, gateway only, no migration.**
  Found during CART-STOCK-01. `OrderService.enrichOrderItems`
  (`apps/gateway/src/order/order.service.ts`) checked `product.isActive`
  only in its no-SKU branch, so an SKU line of a deactivated product priced
  and ordered at 201. The SKU branch now throws the same 400
  `Product <id> is not available` before the SKU checks. The helper is shared,
  so `voucher/validate` and `vouchers/available` answer that 400 for such a
  basket too. Class B, not C: it is the 400 shape the no-SKU branch and an
  inactive SKU already produce, and the storefront shows any create 400 as the
  form's root error (`CheckoutPage.tsx`, `checkoutSubmitErrorMessage`), so
  no FE change is needed. KB: CHECKOUT-INACTIVE-01.
  - Unit (`order.service.spec.ts`, "checkout product availability"): the
    deactivated-product test was red first (the order reached
    `CREATE_ORDER`), then green. A guard test asserts that an active product
    with an active SKU still creates the order. Gateway order and cart specs:
    4 suites / 38 tests passed. `tsc` clean.
  - Runtime, local (DEV Aiven), product `prod_ffc802c681d211f1` SKU 23,
    deactivated by its owner through `PATCH /api/products/:id`:
    `POST /api/order` → 400 `Product prod_ffc802c681d211f1 is not available`;
    `POST /api/order/vouchers/available` → the same 400. Reactivated → order
    201 (`ord_C1lvplN50P2Vs97d`, then canceled 200), and available → 201.
    The product was left active.

- **SWEEP-1005 leftover — orphaned single-line inventory handlers deleted
  (2026-10-08, `/sweep 2`). Release class A, nodeB only, no migration.** The
  `INVENTORY_RESERVE_STOCK`, `INVENTORY_RELEASE_STOCK` and
  `INVENTORY_CONSUME_RESERVED_STOCK` `@MessagePattern` handlers in
  `apps/inventory/src/inventory.controller.ts` and their three pattern
  constants are gone. They had no sender since SWEEP-1002-05 / SWEEP-1005-02
  (both deployed 2026-10-05) and had been kept one release for rollback. The
  `InventoryService.reserveStock/releaseStock/consumeReservedStock` methods
  stay: the ledger specs (idempotent reserve/release, restock after consume)
  drive them directly. Rollback note: nodeA from before SWEEP-1005 now needs
  nodeB rolled back with it (CANCEL-RELEASE-01 updated).
  - No new unit test: a deletion has no behaviour to pin. The red → green
    signal is `check:conventions`, which flagged the three as orphan handlers
    and now reports 0 warnings. `tsc` clean. Scoped jest for inventory,
    orders and the gateway cart: 12 suites / 234 tests passed.
  - Runtime, local, on the restarted inventory: a 1-unit COD checkout of a
    simple product moved available stock 5 → 4 (`RESERVE_STOCK_MANY`), and
    canceling it brought it back to 5 (`RELEASE_STOCK_MANY`).

- **CAPTCHA-01 FE status entry closed (2026-10-08, confirm-only, no code).**
  Enforce on prod is intentional (step 2 above, 2026-10-06). The FE's
  "broken since `1ddcb97`, 2026-10-05" timeline does not hold: that commit is
  docs only, and the guard is off until `TURNSTILE_SECRET_KEY` is set, which
  first happened on 2026-10-06. Counting the enforced 400s would need the prod
  gateway log; not done.

- **CART-STOCK-01 — add-to-cart refuses inactive and out-of-stock lines
  (2026-10-08, `/sweep 2`, from `backend-handoff.md`). Release class B, no
  migration, gateway only.** Residuals: `known-behaviors.md` → CART-STOCK-01.
  - `POST /api/cart` now answers 409 with an `errorCode` and adds nothing:
    `PRODUCT_INACTIVE` (product or SKU `isActive: false`), `OUT_OF_STOCK`
    (inventory `availableStock <= 0`, including no inventory row) and
    `QUANTITY_EXCEEDS_STOCK` (units already in that exact line + the request
    > available; the message names in-cart, requested and available).
  - `CartGatewayService` gained the inventory TCP client; the existing line
    quantity comes from `CART_GET` started in parallel with the SKU fetch,
    then one `INVENTORY_CHECK_STOCK` (READ timeout). Both legs fail open with
    a warn — checkout's reserve stays the authoritative gate. `PATCH
    /api/cart/items/:id` is deliberately unchecked.
  - Unit: `apps/gateway/src/cart/cart.service.spec.ts` (new, 8 tests; red 6 →
    green 8). Runtime on local: inactive → 409 PRODUCT_INACTIVE; avail 0 → 409
    OUT_OF_STOCK; avail 5: +3 → 201, +3 → 409 QUANTITY_EXCEEDS_STOCK "Only 5
    left in stock — the cart already holds 3, so 3 more cannot be added", +2 →
    201; an un-stocked SKU → 409 OUT_OF_STOCK; a stocked SKU → 201. The test
    cart was restored afterwards.
  - Found on the way, NOT fixed (recorded in snapshot): checkout's SKU branch
    never checks `product.isActive`, so an existing cart line of a
    deactivated product with active SKUs can still be ordered.

- **F16 PRODUCT-QA-01 — grounded product Q&A (2026-10-07, two-session mode,
  branch `feat/PRODUCT-QA-01-be`). Release class B; 1 nodeB migration.** Spec
  and agreed contract: `ai-docs/specs/PRODUCT-QA-01/`. Residuals:
  `known-behaviors.md` → PRODUCT-QA-01. Ops/runbook: `ops-runtime.md` §
  Product Q&A assistant.
  - **Route.** `POST /api/products/:id/ask` (cookie, any role) takes
    `{question}` (trimmed, 3..300) and answers `{answer, abstained,
    abstainReason, citations[{index, source, snippet}]}`. A missing or
    inactive product is a 404 before the assistant is called; any timeout,
    dead leg or Gemini quota/outage is one `503 ASSISTANT_UNAVAILABLE`, kept on
    prod through the new `PROD_PRESERVED_5XX_ERROR_CODES` allow-list (every
    other 5xx is still sanitized).
  - **Per-user rate limit.** `@RateLimit({ per: "user" })` re-runs
    `CustomRateLimitGuard` at route level after `JwtAuthGuard`, keyed
    `user:<id>` (5/60s on the new route). The global pass skips such routes; a
    request is counted once. Every other `@RateLimit` is unchanged and still
    IP-keyed — which also corrected the EMAIL-REAUTH-01 entry, which claimed
    "per user".
  - **New nodeB `assistant` service** (TCP 3010, own PG connection,
    `synchronize:false`). It consumes `product.index_changed` (PRODUCT_EXCHANGE
    → `ASSISTANT_PRODUCT_SERVICE`), pulls `product.rag_source` over TCP, chunks
    name/description, SKU label+price and the newest reviews (PII-scrubbed,
    ≤100 chunks), embeds them with Gemini (768-d) into `rag_chunks`, and skips
    Gemini when the content hash is unchanged. A failed embed marks the row
    pending; a 5-minute cron retries. An ask is hybrid retrieval (pgvector
    cosine + an in-process BM25, fused by RRF), a two-step abstain gate
    (`NO_SOURCES`, `LOW_CONFIDENCE`), and a JSON-mode Gemini answer whose
    `[S n]` labels are renumbered into `[n]` citations.
  - **Product service** publishes `product.index_changed` after create /
    update / delete product, create / delete review, brand and category
    rejection and account purge (best-effort, OUTBOX-SCOPE-01).
  - **Migration** `nodeB-20261007-001-add-rag-tables`: `CREATE EXTENSION
    vector` (the first extension on the PG database), `rag_documents`,
    `rag_chunks`, no ANN index (≤100 chunks per product, filtered by
    `product_id`).
  - **Backfill** `npm run rag:backfill` (`--dry-run`, `--from-id=`,
    `RAG_BACKFILL_DELAY_MS`, `RAG_BACKFILL_LIMIT`) enqueues every active
    product straight to the assistant queue. Deviation from the spec: it reads
    `local/nodeA/.env` (it needs the MySQL `products` table), so its env keys
    live in the nodeA examples, not nodeB.
  - **Verified locally** with a real free-tier key: unit TC-1..27 (each seen
    red by a source mutation), runtime TC-30..41 (answer with citations, both
    abstains, 400/401/404/429/503, PII redacted with nothing raw in the log,
    hash skip, deactivate deletes, pending → indexed by the cron, paced
    backfill, change-password still IP-keyed), and a malformed event reaching
    `trybuy.dead_letter`. Prod legs owed: snapshot § Prod-owed.

- **CAPTCHA-01 prod rollout, step 1 — shadow mode (2026-10-06, ops only, no
  code).** The user created the Cloudflare Turnstile site and put
  `TURNSTILE_SECRET_KEY` (with `CAPTCHA_ENFORCE=false`) in the box's
  `local/nodeA/.env`, then restarted the gateway. Verified from outside: 4
  empty-body registers with a bogus `captchaToken` vs 4 without both answered
  the validation 400 with no `errorCode` (so not enforced), the token calls ~17
  ms slower (siteverify is being called, so the secret is loaded); the gateway
  log, read by the user, shows exactly 4 `Turnstile refused a token`
  WARNs and no `invalid-input-secret`, so Cloudflare accepts the secret.
  CAPTCHA-01 provenance moved to `verified=prod:2026-10-06`.
  **Step 2 — enforce, same day.** The user set the storefront's
  `VITE_TURNSTILE_SITE_KEY` build var, redeployed it, and set
  `CAPTCHA_ENFORCE=true`. Verified: register with no token / a bogus token and
  forgot-password with no token all answer 400 `CAPTCHA_REQUIRED`; the live
  storefront `LoginPage` chunk carries the site key and the Turnstile script.
  Rollback: `CAPTCHA_ENFORCE=false` + `pm2 restart gateway`.

- **SWEEP-1005-01..04 — cancel completeness, batched release/consume, dead
  payments handler, capped conversation list (2026-10-05, `/sweep` fix mode,
  "do them all" after `/sweep audit` 2026-10-05). Release class A for -01/-02/-03,
  B for -04. nodeA and nodeB must deploy together.** Deployed 2026-10-05 (Deploy run 37351597811).
  - **-01 Problem.** `finalizeCancellation` / `finalizeGhnCancellation`
    flipped the order to CANCELED, then called `releaseReservedItems(…, true)`,
    which threw a 503 on any failed line and skipped the voucher give-back, the
    GHN waybill cancel and `publishOrderCanceledEvent`. A retry was a 400
    CANNOT_CANCEL and the sweeper skips CANCELED orders, so nothing finished it.
    **Fix:** both cancel paths now release without throwing (failure is
    logged) and always run the voucher, GHN and event legs. The inventory
    `order_canceled` consumer becomes the retry: it re-releases idempotently by
    reservationKey, requeues on a thrown error, and on a line that can never
    release it now nacks with requeue=false (DLQ) instead of looping forever
    (the landmine noted in the audit). `cancelOrderAfterPaymentInitializationFailure`
    still throws, but releases the voucher first.
  - **-02 Problem.** release, consume and return-restock were one PG
    transaction per line, each behind a literal `timeout(5000)`; at ~100 ms prod
    RTT a 20-line cancel outran the gateway's WRITE budget. **Fix:** new
    `INVENTORY_RELEASE_STOCK_MANY` / `INVENTORY_CONSUME_RESERVED_STOCK_MANY`
    (`libs/constant/message-pattern-inventory.constant.ts`) backed by
    `InventoryService.transitionReservationMany`: one transaction, id-ordered
    pessimistic locks, one `UPDATE inventory_v2 … FROM (VALUES …)` plus one
    ledger UPDATE, partial-tolerant (`{ failedProductIds }`, an already-moved
    line counts as done), `stock_changed` emitted after commit. Orders calls it
    through `transitionReservedItems` with `TCP_TIMEOUT_MS.WRITE`; a transport
    failure counts every line as failed. Return-restock keeps its per-line
    pattern but fans out in parallel with the WRITE timeout. The single-line
    RELEASE/CONSUME handlers stay one release for rollback.
  - **-03.** Deleted `PaymentsController.handlePaymentCompleted(): void {}`
    (no `@Ctx`, never acked). Dormant today, but binding payments to
    `payment.fanout` would have left every message unacked.
  - **-04.** `ChatService.getConversations` now orders by last activity in SQL
    (derived `MAX(created_at)` per conversation, `COALESCE(last_at,
    c.created_at) DESC, c.id DESC`) and `LIMIT 100`
    (`CONVERSATION_LIST_LIMIT`); the lastMessage/unread queries run over those
    100 only. The array shape is kept (class B, not a `PaginatedResponse`).
  - **Files.** `apps/orders/src/orders.service.ts`, `orders.types.ts`,
    `orders.service.spec.ts`; `apps/inventory/src/inventory.service.ts`,
    `inventory.controller.ts`, `inventory.types.ts`, `inventory.service.spec.ts`;
    `apps/payments/src/payments.controller.ts`, `payments.controller.spec.ts`;
    `apps/chat/src/chat.service.ts`, `chat.service.spec.ts`;
    `libs/constant/message-pattern-inventory.constant.ts`.
  - **Tests** (each seen red, then green): orders `it.each` "still publishes
    order_canceled and cancels GHN when %s" + batch-pattern updates (120 in the
    file); inventory "batch release/consume (SWEEP-1005-02)" — 5 cases (one
    stock UPDATE with exact params, consume does not credit availability,
    partial failure ids, already-RELEASED writes nothing, quantity mismatch);
    payments "subscribes to order_created only"; chat `limit(100)` + activity
    ordering. Full jest 83 suites / 849 tests green; `tsc --noEmit`, `lint:check`
    clean; `check:conventions` OK with three expected orphan warnings.
  - **Self-test (DEV, all services in watch mode).** Cancel: COD order
    `ord_qdskC43hbYJraqY8` qty 2 moved stock 105/15 → 103/17, cancel 200 →
    105/15, still 105/15 six seconds later (consumer re-release a no-op), DLQ
    depth 0. Completion: `ord_FMHNUTejZWGkAnSn` qty 1, 105/15 → 104/16, seller
    confirm/ready-to-ship and admin ship/deliver/complete all 200 → 104/15.
    Chat: two new conversations plus a message in the older one → list 200,
    array of 2, the messaged one first with unread 1. Not runtime-exercised:
    the -01 failure leg (unit test only).
  - **Owed after deploy.** Delete the orphaned single `INVENTORY_RESERVE_STOCK`,
    `INVENTORY_RELEASE_STOCK` and `INVENTORY_CONSUME_RESERVED_STOCK` handlers.
  - **KB.** New CANCEL-RELEASE-01 and CHAT-LIST-CAP-01; ACCOUNT-DELETE-01's
    503 bullet rewritten. FE handoff written for -04.

- **F15 NOTIF-INBOX-01 — notification inbox management: mark all read,
  delete one, unread-only filter (2026-10-05, `/sweep` fix mode, picked from
  `/sweep propose` 2026-10-05). Release class B: two new routes and one
  optional query param; nothing existing changes shape.** Not pushed.
  - **Problem.** The inbox could only be read and marked read one row at a
    time: no bulk "mark all read", no way to remove a notification, and no
    unread-only view. Clearing a 30-item badge took 30 PATCH calls.
  - **Routes** (gateway `NotificationController`, JWT):
    - `PATCH /api/notifications/read-all` → 200 `{ updatedCount }`, the
      caller's rows that flipped (0 when nothing was unread). It is declared
      before `PATCH :id/read`, although the two never collide (different
      segment count).
    - `DELETE /api/notifications/:id` → 204 with no body. The id goes through
      `ParsePublicIdPipe(ntf)`, so a malformed id is a 400. An unknown id, an
      already-deleted one, or another user's id is the SAME 404
      (`NOTIFICATION_MESSAGE.NOT_FOUND`), so ids cannot be probed. It is one
      `DELETE ... WHERE public_id AND user_id`; ownership needs no prior read.
    - `GET /api/notifications?unreadOnly=true`. Only the literal
      `true`/`false` are accepted (local `toStrictBoolean` + `@IsBoolean`);
      `?unreadOnly=yes` is a 400 instead of silently reading as false. The
      filter changes `total`/`totalPages`/`hasNext`.
  - **TCP.** New patterns `notification.mark_all_read` and
    `notification.delete` (`NOTIFICATION_MESSAGE_PATTERN`), bare-string on
    both sides. Both are WRITE timeout, no retry. `GET_USER_NOTIFICATIONS`
    gained an optional `isUnreadOnly`; an old gateway that omits it gets the
    old behaviour.
  - **Migration** `nodeA-20261005-001-add-notifications-user-index`: adds
    `idx_notifications_user_read_created (user_id, is_read, created_at)`,
    guarded and online (`INPLACE`/`LOCK=NONE`). The prod baseline gives
    `notifications` only the PK (+ `uq_notifications_public_id`), so every
    inbox read, the badge count and the account-delete purge were full scans.
    Without the index, read-all's UPDATE would also row-lock the whole table.
    The entity mirrors it with `@Index`. On DEV, EXPLAIN of the unread page
    picks the index (range, backward index scan, no filesort). DEV also has
    hand-made `idx_notifications_user_id` / `idx_notifications_order_id`
    that are not in any migration (DEV drift, left alone; the first is now a
    redundant prefix there).
  - **Tests.** `apps/notification/src/notification.inbox.spec.ts` (6 cases:
    default/unread where-clause, mark-all scoping + count, delete ownership +
    404), red first on TS2339. `apps/gateway/src/notification/dto/get-notifications-query.dto.spec.ts`
    (6 cases), seen red by making the transform lenient (3 failed). Scoped
    jest: 5 suites / 24 tests green. tsc 0, `lint:check` clean,
    `check:conventions` OK (only the known `INVENTORY_RESERVE_STOCK` orphan
    warning).
  - **Self-test (DEV)**, testadmin (30 unread) + testuser_403 (13 unread):
    `?unreadOnly=true` → 200 total 29, all `isRead:false`, the row just
    marked read absent; `=false` → total 30; `=yes` → 400 `unreadOnly must be
    a boolean value`. testuser_403 `DELETE` of an admin id → 404; the admin's
    delete → 204, 0 bytes; again → 404; `not-an-id` → 400; anonymous → 401.
    `read-all` → 200 `{updatedCount: 28}` (30 − 1 read − 1 deleted), badge
    → 0, testuser_403's badge still 13, a second `read-all` → 0, the
    unread-only page → `{total:0, data:[], totalPages:1, hasNext:false}`,
    anonymous → 401. Migration applied on DEV, then the guarded SQL re-run
    directly as a no-op.
  - **Docs.** New known-behaviors entry NOTIF-INBOX-01; FE handoff written;
    the migration is listed under snapshot Prod-owed.

- **CTX-CONTRACT-01 — contract-first two-session protocol in the AI context
  (2026-10-05). Documentation only, class A, no runtime steps.** Not pushed.
  Closes the FE inbox item PAIR-CONTRACT-01. Its path is accepted; its
  proposed `spec:` anchor is not, and the contract anchor below is used instead.
  - **Why.** A BE session and a FE session building one feature in parallel
    had no shared, versioned contract, and a sub-agent chain could compound a
    wrong summary into code (the E1–E8 failure modes).
  - **What.**
    - New template `ai-docs/specs/_templates/contract.md`. The contract has its
      own anchor, `<!-- contract: id=<KEY>; status=draft|agreed|implemented -->`,
      separate from the spec anchor's `draft|approved|done`.
      `ai-docs/specs/README.md` says when a contract is required.
    - `docs/AGENT-WORKFLOW.md`:
      - §6 gains the E1–E8 chain rules. Briefs carry paths, not summaries.
      - New §7 holds the two-session protocol: six message kinds, each sent
        at most once, on `feat/<KEY>-be` / `feat/<KEY>-fe`.
      - Release-gate cells are flipped per session.
      - §5 handoff entries point at the contract instead of restating it.
    - Agent definitions:
      - `researcher` (`.claude` and `.codex`) reports a Contract conflict and
        does not resolve it.
      - `code-reviewer` (both) treats a contract deviation as a Blocker.
      - `test-guard` asserts the contract (E8).
      - `planner` writes `contract.md` when FE builds in parallel.
      - `/feature`, `/handoff` and the CLAUDE.md auto-context row point at
        §7.
      - `/sweep` gets a contract check after picking an item. An item the
        FE builds in parallel is reported as needing two-session mode,
        not implemented. An existing `contract.md` is passed by path to
        every brief. `/sweep propose` now rates contract-first yes/no.
    - Outside this repo, these were reconciled to the same anchor
      vocabulary:
      - the local two-session prompt
      - the FE `/pair` workflow
      - the FE reviewer role
  - **Known gap, not fixed.** `.codex/agents/researcher.toml` still says
    "7 services", maps the DBs wrongly, and keeps a frontend section, which
    predates this change.

- **RETURN-PHOTO-ERRCODE-01 — return-photo rejections carry a stable
  `errorCode` (2026-10-04, `/sweep` fix mode, from the FE inbox). Release
  class B: additive `errorCode` keys only, messages and statuses unchanged.
  No migration. nodeA only (gateway).** Not pushed.
  - **Problem.** On `POST /api/order/:id/return-request` a bad `imageUrls`
    was a bare class-validator 400, indistinguishable from the "order not
    eligible" 400, and another account's upload was a 403 with no code. The
    FE told them apart with a `/imageUrls/i` regex on `message`.
  - **Fix.**
    - Two codes in `libs/constant/error-code.constant.ts`:
      `RETURN_PHOTO_INVALID` and `MEDIA_NOT_OWNED`.
    - The global `ValidationPipe`'s `exceptionFactory` moved out of
      `apps/gateway/src/main.ts` into
      `apps/gateway/src/common/pipes/validation-exception.factory.ts`
      (`createValidationException`; the message flattening is unchanged).
      It reads class-validator's `context: { errorCode }` off every failing
      constraint, and emits `errorCode` **only when every failing constraint
      carries the same code**. A photo failure together with a missing
      `reason` or an unknown property gets no code, so a code never hides a
      second problem. A DTO without any `context` produces the exact old
      body.
    - `CreateReturnRequestDto.imageUrls` tags its four rules (`IsArray`,
      `ArrayMaxSize`, `ArrayUnique`, `IsCloudinaryUrl`) with
      `RETURN_PHOTO_INVALID`. Landmine: `@ArrayUnique(undefined, { context })`
      silently drops the options — class-validator only reads the second
      argument when the first is a function — so it must be
      `@ArrayUnique({ context })`.
    - `assertCloudinaryUrlsOwnedBy` now throws
      `ForbiddenException({ message, errorCode: MEDIA_NOT_OWNED })`. The
      helper is shared, so the code also appears on product create/update/
      image, post create/update and the avatar PATCH — same 403, same
      message, one extra key.
  - **Tests.** New `validation-exception.factory.spec.ts` (8: four tagged
    rejections, three mixed/untagged cases with no code, one accept) and
    `cloudinary-ownership.spec.ts` (2). Seen red with the DTO/helper change
    stashed (5 failing), then green; `npx jest apps/gateway` 35 suites /
    304 tests pass. tsc, eslint and `check:conventions` clean (only the
    known `INVENTORY_RESERVE_STOCK` orphan warning from SWEEP-1002-05).
  - **Runtime (DEV, gateway watch build).** On a canceled order: 6 photos,
    a duplicate and a `trybuy/posts` URL → 400 `RETURN_PHOTO_INVALID`;
    another user's upload → 403 `MEDIA_NOT_OWNED`; a valid photo → 400 "not
    eligible" with no code; an empty reason → 400 with no code. The avatar
    PATCH with another user's upload → 403 `MEDIA_NOT_OWNED`.

- **VOUCHER-AVAIL-STACK-01 — the basket voucher list is rated next to the
  codes already applied (2026-10-04, `/sweep` fix mode, from the FE inbox).
  Release class B: one optional request field and one new
  `ineligibleReason` value. No migration. nodeA only (gateway + orders).** Not
  pushed.
  - **Problem.** `POST /api/order/vouchers/available` could not see the
    applied codes, so it priced platform rows against the bare basket. But
    since VOUCHER-SHOP-01 phase 2, validate and order create price the
    platform voucher AFTER the shop discounts. The list could therefore call
    a platform code eligible that then 400'd at apply. The FE was re-pricing
    it client-side (`repriceAfterShopVouchers()`).
  - **Fix.**
    - Optional `voucherCodes: string[]` on the request, with the same
      validation as on validate: at most 20 codes, each at most 64 chars.
      The gateway forwards it as `codes`. An older gateway sends none, and
      orders treats that as `[]`.
    - `OrdersService.listAvailableVouchers` resolves the applied set the way
      checkout does: the first shop code per seller and the first platform
      code. It looks applied codes up among the candidates first, and only
      the missing ones cost one extra query.
    - Platform rows are evaluated on the post-shop base. The new module
      helper `buildRemainingBySellerId` builds that base, and
      `resolveCheckoutVouchers` now uses the same helper, so the list and
      checkout cannot drift.
    - An eligible shop row is re-rated as replacing its seller's applied
      code. If that swap breaks an applied platform code that currently
      applies, the row becomes `BREAKS_PLATFORM_VOUCHER`, with
      `amountToAdd` set to the platform code's shortfall.
    - Unknown or ineligible applied codes count as zero and never throw.
  - **Shape chosen for the FE.** The FE offered a new reason or a
    `platformDiscountAfter` field. A reason was picked: it slots into the
    existing `isEligible`/`ineligibleReason`/`amountToAdd` rendering, with
    no second number to explain.
  - **Tests.** 6 new unit tests in `orders.service.spec.ts`. With the applied
    codes ignored, 4 were red. All 161 tests across the orders and gateway
    order suites are green.
  - **Runtime check.** Run locally with nodeA in watch mode. The basket was
    149k from one seller. Three throwaway vouchers (ids 47–49) were created
    as `testadmin` and deactivated afterwards: AVSTSHOP30 fixed 30k,
    AVSTSHOP10 fixed 10k, and AVSTPLAT130 platform fixed 20k with a 130k
    minimum.
    - With no codes, all three are eligible on 149k.
    - With `[avstshop30]`, the platform row is `MIN_ORDER_NOT_MET` on a
      119k base, 11k short.
    - With `[AVSTSHOP10, AVSTPLAT130]`, the platform row is eligible on a
      139k base, and AVSTSHOP30 is `BREAKS_PLATFORM_VOUCHER` with
      `amountToAdd` 11000.
    - `voucher/validate` agrees: `[AVSTSHOP30, AVSTPLAT130]` is a 400
      ("must be at least 130000"), and `[AVSTSHOP10, AVSTPLAT130]` is a 201
      with a 30k discount.
    - An unknown applied code gives a 201, and a non-array `voucherCodes`
      gives a 400.
  - Residuals are in `known-behaviors.md` → VOUCHER-SHOP-01 (that entry also
    had the route's method wrong: it is POST, not GET). FE handoff written.

- **MONITOR-01 closed — Grafana Cloud dashboard verified on prod
  (2026-10-03, docs/ops only, no code).** The `TryBuy Gateway` dashboard
  (uid `trybuy-gateway`) is imported; all 17 panel queries were run over 24h
  through the Grafana API — 15 return data, the 5xx-by-route and 429/s panels
  are empty only because prod has served neither status. The scrape has been
  `up` for the whole ~61h of retained data, 435 active series (free tier: 10k).
  A Viewer service-account token now lets agents query Grafana directly
  (`ops-runtime.md` §Metrics scrape).

- **SWEEP-1002-05 — checkout reserves every line of a seller's cart in one
  inventory call and one PG transaction (2026-10-03, `/sweep` fix mode, from
  the SWEEP-1002 audit). Release class A: no route, no response field, no
  migration. Both nodeA (orders) and nodeB (inventory) change.** Not pushed.
  - **Problem.** `OrdersService.reserveOrderItems` sent one
    `INVENTORY_RESERVE_STOCK` per line, serially. Each one is its own PG
    transaction of about 7 round trips (`reserveStockWithLedger`).
    - Prod measurement, 2026-10-03: the metrics histogram was empty after
      the 07:00 UTC restart, so public reads were timed instead. One app→Aiven
      PG round trip came out at about 90–110 ms.
    - That puts one line at about 0.7 s, so a 20-line cart is about 14 s.
      That is over the gateway's 10 s WRITE budget, which gives a 408 and
      then a late commit under a held key (IDEM-HOLD-01).
    - On DEV a 3-item COD checkout had already 408'd at 10.7 s.
  - **Fix.**
    - New pattern `INVENTORY_RESERVE_STOCK_MANY` and
      `InventoryService.reserveStockMany(lines, reservationKey)`. It runs one
      transaction with a fixed number of statements, however many lines:
      - one `pessimistic_write` SELECT of every line's row, ordered by
        `inventory.id` so two carts lock in the same order and cannot
        deadlock;
      - one ledger read by (key, `In(inventoryIds)`);
      - one `UPDATE … FROM (VALUES …)` for all the stock deltas;
      - one bulk ledger INSERT.
    - It is **all-or-nothing**. A missing row, a short line, or an existing
      hold under the key with a different quantity or a status other than
      RESERVED throws inside the transaction, so it rolls back. The reply is
      `{ isReserved: false, failedProductId }`, naming the first failing
      line in request order.
    - A same-key retry of an identical batch is idempotent and holds nothing
      twice. `stock_changed` is emitted after commit.
    - Orders sends the whole cart in one call. A rejected batch needs no
      compensation. A lost reply (timeout or transport) releases every line
      under the key, because the batch may still have committed.
    - Multi-seller checkout makes one batch per seller, serially, and keeps
      its existing rollback of earlier sellers.
  - **Behaviour edge.** Two lines that resolve to the same stock row (same
    product, same or absent SKU) now fail the batch before any transaction,
    with that product as `failedProductId`. Before this, an equal-quantity
    duplicate silently held only once. The storefront cart is unique per
    (product, SKU) (CART-UNIQ-01), so no FE flow sends one.
  - **Kept for one release.** The single `INVENTORY_RESERVE_STOCK` handler
    stays, so an orders-only rollback still works.
    - `check:conventions` now warns `[orphan-handler]` on it.
    - Delete it, and its pattern, once this release is on prod.
  - **Tests.**
    - Inventory: 6 cases in `inventory.service.spec.ts`:
      - one locking read, one UPDATE and one INSERT;
      - a short line reserves nothing;
      - a missing row;
      - a same-key retry;
      - a RELEASED hold;
      - duplicate lines.
    - Orders: the specs moved to the MANY pattern (13 failed first).
    - The serial "release earlier lines" test was replaced by two:
      - one call that names the failed line and releases nothing;
      - a lost reply that releases every line under the key.
    - `npx jest apps/orders apps/inventory`: 11 suites / 213 tests green.
      tsc 0, eslint clean, and `check:conventions` OK apart from the
      orphan-handler warning above.
  - **Runtime (DEV, user 17, seller 23's products 38/39/40/42/43).**
    - **Checkout.** A 5-line COD `POST /api/order` returned 201 in 7.3 s, GHN
      fee included.
      - PG showed 5 RESERVED ledger rows under the order's key, and each
        row's available went down by 1 and reserved up by 1.
      - `PATCH /:id/cancel` returned 200. All 5 rows became RELEASED and the
        stock was byte-identical to before.
    - **Batch vs serial.** Direct TCP to inventory, 5 lines:
      - batch: 1.26 s warm;
      - 5 serial `reserve_stock` calls: 7.33 s.
    - **Shortfall.** `[38×1, 37×999]` replied
      `{isReserved:false, failedProductId:37}`. It wrote no ledger row and
      left product 38's stock unchanged.
    - **Same-key retry.** It replied `isReserved:true` twice and left only 2
      rows. Released afterwards.
    - **Duplicate line.** It replied `failedProductId:38`.
    - DEV stock was confirmed back at baseline afterwards.

- **SWEEP-1002-07 — the nightly chat cleanup no longer depends on the parent
  FK's ON DELETE rule (2026-10-03, `/sweep` fix mode, from the SWEEP-1002
  audit). Release class A: no route, no response, no migration.** Not pushed.
  - **Problem.** `ChatService.cleanupOldMessages` (cron 02:00) ran a single
    `DELETE FROM messages WHERE created_at < now-5d`. The prod baseline
    declares the `parent_message_id` self-FK `NO ACTION` (DEV has
    `SET NULL`), so a single expiring message with any reply failed the
    whole statement with 1451. The catch only logged it, so nothing was
    cleaned on any night that had such a pair.
  - **Fix.** In one transaction, the cron detaches every reply to an
    expiring message (a multi-table `UPDATE … JOIN`, because MySQL 1093
    forbids a subquery on the target), then runs the DELETE through
    `manager.delete(Message, { createdAt: LessThan(cutoff) })`. This is the
    same detach-first rule `deleteMessage` already used. A guarded FK
    migration was rejected: the code fix works under both rule sets, and a
    migration would still leave DEV and prod different.
  - **Tests.** Two new cases in `apps/chat/src/chat.service.spec.ts`: detach
    before delete with the exact cutoff (red first), and the cron never
    throws. Chat suite 8/8 green, tsc 0, eslint clean, `check:conventions`
    OK.
  - **Runtime (DEV MySQL).** A scratch table with a NO ACTION self-FK was
    seeded with old parent + fresh reply, an old orphan, and old parent + old
    reply.
    - The OLD statement failed with `ER_ROW_IS_REFERENCED_2` (1451) and
      cleaned 0 of 5 rows.
    - The NEW pair detached 2 rows and deleted 4; only the fresh reply
      remains, with its parent cleared.
    - The scratch table was dropped afterwards.
    - The new SQL also ran against the real `messages` table inside a
      rolled-back transaction. DEV's FKs were read back as CASCADE / SET NULL.
  - **Docs.** CHAT-E2E-CLEANUP-01 in `known-behaviors.md` gained the cron
    bullet.

- **IDEM-HOLD-CODE-01 — the held-key checkout 409 carries an errorCode
  (2026-10-03, `/sweep` fix mode, FE ask following IDEM-HOLD-01). Release
  class B: one additive envelope field on one existing 409.** Not pushed.
  - **Problem.** `POST /api/order` answers 409 both for "this Idempotency-Key
    is still held, the order may already exist" and for definite rejections
    (stock, voucher). The FE told them apart by regex-matching the message
    `A duplicate order request is already being processed` in
    `isOrderOutcomeUnknown()` — wording is not a contract.
  - **Fix.** New closed-set code `ERROR_CODE.ORDER_REQUEST_IN_PROGRESS`
    (`libs/constant/error-code.constant.ts`). The gateway's held-key branch
    in `OrderService.createOrder` now throws
    `ConflictException({ message, errorCode })`; `HttpExceptionFilter`
    already emits `errorCode` from an object response. The message is
    unchanged, so the FE regex keeps working until it switches. No other 409
    gained a code.
  - **Tests.** The existing double-submit case in
    `apps/gateway/src/order/order.service.spec.ts` now asserts the code
    (red first: TS2339). Order suites: 3 suites / 28 tests green. tsc 0,
    eslint clean, `check:conventions` OK.
  - **Self-test (DEV).** Seeded `idem:order:18:<key>` = `__in_progress__`,
    then `POST /api/order` with that key as testuser_403 → 409,
    `errorCode: "ORDER_REQUEST_IN_PROGRESS"`, message unchanged, key still
    held afterwards (no TCP call made). Key deleted after the test.
  - **Docs.** IDEM-HOLD-01 in `known-behaviors.md` gained the code
    (rebaselined, `verified=local:2026-10-03`); FE handoff written.

- **SWEEP-1002-06 — a WS chat payload without a conversation id no longer
  lands in the first conversation (2026-10-02, `/sweep` fix mode, from the
  SWEEP-1002 audit). Release class A: no route, no migration, and the storefront
  already sends only `conv_` / `msg_` ids.** Not pushed.
  - **Problem.** The `/chat` socket handlers passed `payload.conversationId`
    to TCP unvalidated, because the REST `ParsePublicIdPipe` does not run on
    socket payloads. In the chat service, `lookupConversationId(undefined)` ran
    `findOne({ where: { publicId: undefined } })`. TypeORM drops an undefined
    condition, so it returned conversation row 1, and a member of that
    conversation wrote into it. A numeric id was taken as an internal PK,
    bypassing the PUBID contract (membership was still checked, so this was
    not an escalation). `parentMessageId: null` had the same row-1 shape.
  - **Fix.** Gateway `ChatWsGateway`: `join` and `send_message` now accept
    only an `isPublicId(conv)` conversation id and an optional
    `isPublicId(msg)` parent (`null` = no parent). Anything else is emitted
    as `error` (`Invalid conversation id` / `Invalid parent message id`)
    before any TCP call. Chat service, as defense in depth:
    `lookupConversationId` returns null for a non-string, non-number ref, and
    `sendMessage` treats a null parent as absent and 400s any other non-id
    shape before `findOne`.
  - **Tests.** New `apps/gateway/src/chat/chat.ws-gateway.spec.ts` (10 cases;
    9 red against HEAD) and 3 new cases in `apps/chat/src/chat.service.spec.ts`
    (red first). Chat suites: 3 suites / 20 tests green. tsc 0, eslint clean,
    `check:conventions` OK.
  - **Self-test (DEV, socket.io client, two test accounts).** `join {}`,
    `join` with a numeric id, `send_message` without an id or with a numeric
    id → `Invalid conversation id`. A bad parent → `Invalid parent message
    id`. A valid `conv_` join raised no error. A valid send with
    `parentMessageId: null` reached the other member, who had not joined
    (`parentMessageId: null`), and was then removed with
    `DELETE /api/chat/messages/:id` → 204. Message totals were identical
    before and after in all four of the caller's conversations.
  - **Docs.** CHAT-ROOM-01 gained the WS-id bullet and moved to
    `verified=local:2026-10-02` (the non-joined recipient received the
    message). Both chat anchors were rebaselined.

- **CHAT-E2E-CLEANUP-01 — a sender can delete their own chat message
  (2026-10-02, `/sweep` fix mode, from the FE→BE inbox). Release class B:
  one additive route, no migration.** Not pushed.
  - **Problem.** The storefront's chat e2e suite had no way to remove the
    messages it sends, so every run left rows behind in a real conversation,
    and users had no "delete message" at all.
  - **Fix.** `DELETE /api/chat/messages/:id` (`msg_` public id,
    `ParsePublicIdPipe`) → new TCP `chat.delete_message` →
    `ChatService.deleteMessage`. It loads the row, 404s when it is missing and
    403s when the caller is not the sender, then in one transaction sets
    `parent_message_id = NULL` on the replies and deletes the row. The detach
    is explicit because the self-FK is SET NULL on DEV but NO ACTION in the
    prod baseline. The gateway answers 204 with an empty body; there is no
    socket event and no tombstone. Contract residuals: known-behaviors
    CHAT-E2E-CLEANUP-01.
  - **Files.** `libs/constant/message-pattern.constant.ts`,
    `libs/constant/response-message.constant.ts`,
    `apps/chat/src/chat.{controller,service}.ts`,
    `apps/gateway/src/chat/chat.{controller,service}.ts`.
  - **Test.** New `apps/chat/src/chat.service.spec.ts` (3 tests: detach + delete,
    404, 403 with no write). It was seen red (the method did not exist), then
    green; `npx jest apps/chat apps/gateway/src/chat` gives 2 suites / 7 tests
    passing. tsc and eslint are clean.
  - **Runtime** (DEV, two accounts sharing a conversation):
    - no cookie → 401
    - the other member → 403 "Only the sender can delete this message"
    - `conv_abc` → 400
    - an unknown `msg_` → 404 "Message not found"
    - the sender deleting a replied-to message → 204, empty body
    - the thread lost it, and the reply was kept with `parentMessageId: null`
    - a repeat delete → 404
    - the conversation's `lastMessage` moved off the deleted row
  - **Found on the way, recorded, not fixed.** SWEEP-1002-06: a WS
    `send_message` without `conversationId` lands in the first conversation.
    SWEEP-1002-07: chat FK drift between DEV and prod.

- **SWEEP-1002-04 — the dead `payment_completed` handler in rewards is
  gone (2026-10-02, `/sweep` fix mode). Release class A: no contract change,
  no migration.** Not pushed.
  - **Problem.** `RewardsController.handlePaymentCompleted` was an empty
    `@EventPattern(PAYMENT_COMPLETED_EVENT)` that never acked. It never fired
    because `REWARDS_SERVICE` binds only `order.fanout` and `payment_completed`
    is published to `payment.fanout`. It was a trap: the day someone bound
    rewards to `payment.fanout`, every such message would sit unacked on a
    consumer with no prefetch cap.
  - **Fix.** Deleted the handler. `order_created` is untouched.
  - **Test.** `apps/rewards/src/rewards.controller.spec.ts` › "subscribes to
    order_created only" reads the Nest `PATTERN_METADATA` off every
    controller method and expects exactly `[order_created]`. It was seen red
    (`payment_completed` listed), then green: 4/4 tests pass. tsc and eslint
    are clean.
  - **Runtime** (DEV, rewards running in watch mode and rebuilt at 14:20):
    the `REWARDS_SERVICE` queue showed 1 consumer, 0 messages, 0 unacked,
    state `running`, with only `order.fanout` bindings. No route changed, so
    there was nothing to curl.

- **SWEEP-1002-03 — the checkout stock pre-check runs in parallel
  (2026-10-02, `/sweep` fix mode). Release class A: no contract change, no
  migration.** Not pushed.
  - **Problem.** `placeOrder` (single-seller) and `placeMultiSellerOrder`
    each awaited `INVENTORY_CHECK_STOCK` once per item before reserving, so a
    20-item cart (the DTO max) paid 20 sequential round trips before the
    reserve pass even started. That latency is what makes the SWEEP-1002-01
    late-commit window reachable.
  - **Fix.** The two duplicated loops became one private
    `assertStockAvailable`. It sends every check at once with
    `Promise.all` and `timeout(TCP_TIMEOUT_MS.READ)`, which replaces the
    literal 5000 (same value). It then throws `INSUFFICIENT_STOCK` for the
    first short item IN CART ORDER, so the 400 does not depend on which reply
    lands first, and the message is the same one the serial loop produced.
    The no-op `catchError(() => throwError(...))` was dropped. The reserve
    pass stays sequential, because its compensation walks the items reserved
    so far. The reserve/release literals are untouched.
  - **Tests.** `apps/orders/src/orders.service.spec.ts` › "stock
    reservation", with `Subject`-backed check replies:
    - every single-seller check is sent before any reply arrives;
    - on a multi-seller cart with items 2 and 3 short, answered in reverse,
      the 400 names item 2 and no reserve is sent.
    Both were seen red against a serial helper (1 of 3 checks sent).
    `apps/orders`: 10 suites / 200 tests green. tsc, eslint and
    `check:conventions` are clean.
  - **Self-test** (DEV, buyer user 17, orders restarted on the new code):
    - inventory logged all three checks of a 3-item cart in the same second;
    - multi-seller `[42×1, 33×999, 44×999]` gave 400 "Insufficient stock for
      product 33" (the first short item, not 44), with no reserve call;
    - single-seller `[42×1, 44×999, 38×1]` gave 400 for product 44;
    - a 2-item COD order gave 201 `ord_xbFCQVfvmqG5wXJO` in 9.3s, then was
      canceled (200).
  - **Found on the way → SWEEP-1002-05.** The 3-item COD order 408'd at 10.7s
    and committed late as `ord_lArEVOlbiKd3rrG3`. On DEV each serial reserve
    takes ~1.5s and the GHN fee ~4s. The same-key retry got 409
    `__in_progress__` (SWEEP-1002-01 working as designed), and the order was
    canceled (200).

- **SWEEP-1002-02 — order-scoped indexes on `shipping_history` and
  `order_return_requests` (2026-10-02, `/sweep` fix mode). Release class A:
  no route, field or behaviour change. One index-only migration (prod-owed).**
  Not pushed.
  - **Problem.** `shipping_history` had only its PK, and
    `order_return_requests` only PK + `public_id`, yet every read filters by
    order or user: the GHN-FAIL-NTF-01 dedupe on each `delivery_fail` webhook,
    the buyer timeline, the admin GHN history, `findLatestShippingHistory`
    per admin GHN list row and CSV-export chunk, `requestReturn`'s
    existing-request check and the buyer's `return-requests/mine`. Each was a
    full scan that grows with every webhook.
  - **Fix.** `database/migrations/nodeA/20261002-003-add-shipping-history-and-return-request-indexes.sql`
    (+ manifest entry) adds `idx_shipping_history_order (order_id, created_at)`,
    `idx_order_return_requests_order (order_id)` and
    `idx_order_return_requests_user (user_id)`. Each is guarded by
    INFORMATION_SCHEMA.STATISTICS and uses `ALGORITHM=INPLACE, LOCK=NONE`. The
    entities carry matching `@Index` names, so `synchronize:true` on DEV and the
    migration converge on one index set.
  - **Verification.** No unit test is possible: an index changes no code path
    and the specs mock the repository. Evidence instead, on DEV:
    - EXPLAIN before: all four reads `type=ALL` with filesort.
    - EXPLAIN after: the shipping-history reads use `ref` on
      `idx_shipping_history_order` (the latest-row read as a backward index
      scan, no filesort), and the return-by-order read uses `ref`.
    - `mine` stays `ALL` on DEV only because all 16 DEV rows belong to one
      user; a rare `user_id` uses `ref` on `idx_order_return_requests_user`.
    - A runner re-run and a direct second execution of the SQL file are both
      no-ops.
    - With orders restarted on the new entities: `GET /api/order/:id/history`
      200 (9 events), `return-requests/mine` 200 (total 16), and the admin GHN
      history 200 (14 rows). A return request on an order whose previous
      request was rejected gives 201, then 400 on the second attempt; it was
      rejected again afterwards as cleanup.
    - tsc, eslint and `check:conventions` are clean.
  - **Note.** The user's watch-mode `start:nodeA` recompiled orders on the
    entity edit and its `synchronize:true` created the indexes on DEV before
    the migration ran. They were dropped and re-created by the migration so
    the before/after EXPLAIN is real.
- **SWEEP-1002-01 — a timed-out checkout no longer releases its
  Idempotency-Key (2026-10-02, `/sweep` fix mode). Release class B: a same-key
  retry after a 408/5xx is now a 409 where it used to create a second order.
  No migration.** Not pushed.
  - **Bug.** `OrderService.createOrder` (gateway) deleted
    `idem:order:<userId>:<key>` on ANY error, including the 408 from
    `timeout(TCP_TIMEOUT_MS.WRITE)` and a 502 transport failure. TCP has no
    cancel, so orders could commit after the gateway answered, and the FE retry
    with the same key (`frontend/src/features/cart/idempotency.ts` reuses it
    while the cart is unchanged) placed a duplicate order, reservation and
    payment URL. P0-04 had only tested replay-after-success and concurrency.
  - **Fix.** New private `settleFailedIdempotencyKey`: an `HttpException`
    with status 400..499 except 408 is a definite rejection and releases the
    key, as before. Anything else is an unknown outcome: the key is re-set to
    `__in_progress__` for `IDEMPOTENCY_UNKNOWN_OUTCOME_TTL_SECONDS = 300`, and a
    warn is logged. 300s rather than the 60s the audit suggested, because the
    orders leg can run 2N serial 5s inventory calls (SWEEP-1002-03) past the
    gateway's 10s WRITE timeout. A failed extend falls back to the original 60s
    lock.
  - **Tests.** `apps/gateway/src/order/order.service.spec.ts`: the single
    "releases the lock when the create fails" test became 4: a 4xx releases;
    a `TimeoutError` holds 300s with no del; a 5xx holds even when the extend
    rejects; success caches 86400s. The timeout and 5xx tests were seen red
    against the old catch. `apps/gateway/src/order`: 3 suites / 28 tests
    green. tsc, eslint and `check:conventions` are clean.
  - **Self-test** (DEV, buyer user 17):
    - quantity 999 gave 400 "Insufficient stock", and the same-key retry 400
      again (not 409, so the key was released);
    - a COD order gave 201 `ord_XLKd57VN0spTJetX`, and the same-key retry
      replayed the same id, with Redis TTL 86399 (canceled afterwards, 200);
    - with the orders service stopped, 502 then a same-key 409
      `DUPLICATE_REQUEST_IN_PROGRESS`, Redis `__in_progress__` TTL 299, and the
      gateway warn "Create order outcome unknown … status 502".
  - **Docs.** known-behaviors IDEM-HOLD-01, snapshot backlog annotated, FE
    handoff (treat a 409 after a 408/502 as "check My Orders").

- **RETURN-PHOTO-01 — evidence photos on a return request (2026-10-02,
  `/sweep 3` F14). Release class B: one optional request field and one added
  response field. One additive nodeA migration
  (`nodeA-20261002-002-add-return-request-image-urls`, applied on DEV,
  prod-owed).** Not pushed.
  - **Upload.** New logical Cloudinary folder `trybuy/returns`
    (`LOGICAL_RETURN_FOLDER` / `getReturnUploadFolder()` in
    `libs/common/src/cloudinary/cloudinary.constants.ts`, so the physical folder
    is `trybuy-prod/returns` on prod). Images only: `jpg,png,webp`, 10 MB
    advisory cap (UPLOAD-SIZE-01 still applies). The existing
    `POST /api/upload/signature?folder=trybuy/returns` signs it with the usual
    `<userId>_` public_id prefix.
  - **Request.** `POST /api/order/:id/return-request` takes an optional
    `imageUrls: string[]`: at most 5 (`RETURN_REQUEST_MAX_IMAGES`), unique, each
    an `IsCloudinaryUrl({ folder: "trybuy/returns", media: "image" })`. The
    gateway then runs `assertCloudinaryUrlsOwnedBy`, which gives a 403
    `CANNOT_ATTACH_OTHERS_MEDIA` before any TCP call. Orders stores
    `image_urls` JSON NULL, and an empty or missing list is stored as NULL.
  - **Response.** `exposeReturnRequest` always emits `imageUrls` as an array
    (SHAPE-01: NULL and legacy rows give `[]`). That covers create, `mine`,
    the seller/admin list and approve/reject.
  - **Tests**, all seen red first by reverting the store, the expose and the
    ownership call:
    - `apps/orders/src/orders.return-photo.spec.ts` (3): stored and returned;
      NULL for missing and for empty.
    - `apps/gateway/src/order/order.return-photo.spec.ts` (4): forwarded and
      echoed; a foreign URL gives 403 with no send; null gives `[]` on create
      and on the list read.
    - `apps/gateway/src/order/dto/return-request.dto.spec.ts`: the DTO bounds.
    - `upload.service.spec.ts` (+2): returns-folder signing and delete.
    - orders + gateway/order + upload: 15 suites / 259 tests green. tsc, eslint
      and `check:conventions` are clean.
  - **Self-test** (DEV, a COMPLETED COD order):
    - The signature is 201 with folder `trybuy/returns`, `jpg,png,webp`,
      maxBytes 10485760 and public_id `17_…`.
    - 6 URLs give a 400 ("no more than 5"), a `trybuy/posts` URL a 400, and an
      `18_` leaf a 403.
    - 2 owned URLs give a 201 that echoes both; no field gives a 201 with
      `imageUrls: []`.
    - `return-requests/mine` and the admin list show `array[2]` for the new
      row and `[]` on all 14 legacy rows.
    - Both test requests were rejected by the admin, and the orders are back
      to `completed`.
  - **Docs.** known-behaviors RETURN-PHOTO-01, ops-runtime migration bullet,
    snapshot Prod-owed, FE handoff, release-gate (B).

- **ORDER-TIMELINE-01 — buyer order timeline (2026-10-02, `/sweep 3` F13).
  Release class B: one new read route. One additive nodeA migration
  (`nodeA-20261002-001-add-order-status-history`, applied on DEV, prod-owed).**
  Not pushed.
  - **Design.** A new `order_status_history` table (orders, MySQL) holds one
    row per committed local status change (`from_status`, `to_status`,
    `created_at` datetime(6), index `(order_id, created_at)`). It is kept
    apart from `shipping_history`, which is GHN-only and drives
    lastGhnStatus plus the GHN-FAIL-NTF-01 dedupe. Every status write in
    `orders.service.ts` calls a private best-effort `recordStatusTransition`
    AFTER the write lands: confirm, ready-to-ship, admin advance, the
    `payment_completed` claim, the GHN webhook/sync, GHN cancel,
    payment-init failure cancel, `finalizeCancellation`, return request,
    refund and reject-restore. `updateOrderStatus` now takes the
    `fromStatus`. A failed insert logs a warn and never fails the
    transition; a same-status write records nothing.
  - **Route.** `GET /api/order/:id/history` (`ord_…`), `JwtAuthGuard`. The
    gateway runs `fetchOwnedOrder` first (404 missing, 403 neither owner nor
    admin), then `order.get_timeline` with `TCP_TIMEOUT_MS.READ`. Body
    `{ orderId, status, events[{ kind, status, ghnStatus, at }] }`, kinds
    `placed` (createdAt), `paid` (paidAt), `status` (history rows) and
    `shipping` (successful WEBHOOK/MANUAL_SYNC `shipping_history` rows with a
    ghnStatus; consecutive duplicates collapsed). Stable-sorted oldest first.
    No internal id leaves the service.
  - **No backfill.** Orders before 2026-10-02 show `placed`/`paid`/`shipping`
    only — the past transitions were never stored.
  - **Tests.** `apps/orders/src/orders.timeline.spec.ts` (7, seen red first):
    recording order, insert failure swallowed, same-status skip, confirm
    PENDING→CONFIRMED, 404, the merge/sort/dedupe array, the GHN where-clause
    plus the `[placed]`-only empty case. Four existing service specs gained
    the 15th constructor arg. orders + gateway/order: 10 suites / 208 tests
    green; tsc, eslint and `check:conventions` clean.
  - **Self-test (DEV, local nodeA/nodeB).** A buyer's GHN order → 200 with
    `placed` plus four `shipping` events and no internal ids; another buyer →
    403; unknown `ord_ZZZZZZZZZZZZZZZZ` → 404; anonymous → 401. A fresh COD
    order canceled by the buyer → `[placed pending, status canceled]`, no
    "status history" warn in the orders log.
  - **Docs.** known-behaviors ORDER-TIMELINE-01, ops-runtime migration bullet,
    snapshot Prod-owed, FE handoff, release-gate (B).

- **ACCOUNT-DELETE-01 — self-service account deletion (2026-10-01, `/sweep`
  F12). Release class B: one new route plus a reserved register prefix
  (`deleted_`). No migration.** Not pushed.
  - **Decisions (user).** Authored content is kept and anonymized. Open
    orders do not block the deletion — they are auto-canceled. Deletion is
    immediate and irreversible: password re-entry, no grace period. Own
    calls: only PENDING/CONFIRMED/PROCESSING orders auto-cancel (shipped and
    return orders finish normally), an admin cannot self-delete (403),
    accounting keeps every order row (Decree 13/2023/ND-CP).
  - **Spec.** `ai-docs/specs/ACCOUNT-DELETE-01/` (`planner`), status=done.
  - **Route.** `DELETE /api/user/me` `{ currentPassword }`, `JwtAuthGuard`,
    5/60s. The gateway runs seven TCP legs in order, each with
    `TCP_TIMEOUT_MS.WRITE`, and stops at the first failure:
    1. `user.verify_account_deletion` — 404 / 400 already deleted / 401
       `INVALID_CURRENT_PASSWORD` / 403 admin, no write.
    2. `order.cancel_open_orders_for_user` — buyer OR seller, sequential
       `finalizeCancellation`.
    3. `CART_CLEAR`.
    4. `product.purge_user_data` — live listings → inactive, wishlist rows
       deleted, search cache busted.
    5. `social_purge_user_data` — follow edges in both directions.
    6. `notification.purge_user_data`.
    7. `user.delete_account` — the irreversible scrub, which runs LAST:
       username `deleted_<publicId>`, email `deleted+<publicId>@deleted.invalid`,
       name/avatar null, random password, inactive, addresses deleted, reset
       code deleted, `validAfter` bumped, old avatar destroyed best-effort.

    On success the gateway clears the auth cookie.
  - **Reserved prefix.** Found in the change-impact review: a live account
    could register `deleted_…` and render as "Deleted user". `RegisterUserDto`
    now rejects that prefix case-insensitively (400). One probe account
    created before the fix is kept in `test-accounts.md`.
  - **Tests.** Six new spec files covering 16 tests (user, orders, product,
    social, notification, gateway), plus 4 reserved-prefix cases in
    `user.dto.spec.ts` (seen red, 3 failures, before the DTO change). Full
    suite: 73 suites / 753 tests at the end of F12, before the 4 reserved-prefix
    cases; tsc, eslint and `check:conventions` clean.
  - **Self-test (DEV)** on a throwaway account holding a PENDING COD order:
    - a wrong password → 401 `INVALID_CURRENT_PASSWORD`, nothing touched;
    - the first real attempt canceled the order, then answered 503
      "Reservation compensation failed". The release had committed after
      orders' hardcoded 5s timeout: the DEV Aiven round trip is 270ms–1s and
      the release makes ~8 trips. The reservation row was confirmed
      `released` — nothing leaked;
    - the retry → 200 `canceledOrderCount: 0` with the cookie cleared;
    - afterwards: the old token and the old credentials are both 401, the
      profile reads `deleted_usr_…` / null / inactive, and the order is still
      readable as CANCELED with its address snapshot;
    - re-registering the same username and email → 201;
    - admin → 403 (session intact), empty body → 400, `deleted_` register
      → 400.

    An earlier attempt hit an inventory process that had hung on DEV; it was
    restarted.
  - **Residuals** → known-behaviors ACCOUNT-DELETE-01: the deletion is not
    atomic (a mid-way failure leaves canceled orders on a live account; the
    retry finishes), there is no auto-refund for a canceled paid order,
    chat/follow to a deleted user stays possible, and shop vouchers are not
    deactivated.
  - **Not done, deliberately.** The 47 `kb-hint --stale` warnings, which
    accumulated across F8–F12 edits to the large service files, were NOT
    bulk-rebaselined. Each needs a re-read, drip-fed.
  - **FE handoff** → `../.agent-local/frontend-handoff.md`, top of Open.

- **WISHLIST-ALERT-01 — in-app wishlist alerts for back-in-stock and price drop
  (2026-10-01, `/sweep` F11). Release class B: two new notification types and
  one additive nullable field. One migration
  (`nodeA-20261001-001-add-notification-product-public-id`), applied on DEV,
  owed on prod. No email (MAIL-BOUNCE-01).**
  - **Spec.** Written directly in `ai-docs/specs/WISHLIST-ALERT-01/`
    (requirements, design, tasks, tests); no planner. The design work was
    small once it was clear inventory needed no change: product already
    receives every stock change through the STOCK-SYNC-01 mirror, so detection
    lives where both stock and price already are.
  - **Product.**
    - `updateStockQuantity` claims a restock with one conditional
      `UPDATE … WHERE stock_quantity <= 0`, which is race-safe across stock
      events. It falls back to the plain update when nothing matched.
    - `updateProduct` fires a price-drop alert after commit, as a `void` call.
    - The shared `notifyWishlisters`:
      - Skips a product with active SKUs, an inactive product, or an
        approval-blocked one.
      - Takes the newest 1000 wishlisters, minus the seller.
      - Claims a per-product Redis cooldown (6h / 24h), fail-closed and only
        once the fanout channel is live.
      - Publishes `product.wishlist_alert` on `PRODUCT_EXCHANGE`.
      - Never throws.
  - **Notification.**
    - New `@EventPattern` consumer with a payload guard: a malformed payload
      dead-letters, a DB error requeues.
    - `saveWishlistAlerts` writes one row per distinct user in one save, then
      pushes each over the WS.
    - The new column `notifications.product_public_id` is exposed as
      `productId` and never under its own name.
    - The gateway `NotificationItem`/`NotificationPayload` types gained
      `productId`.
  - **Bug caught by the self-test, not the unit tests.** The first price-drop
    event carried `productId: "44"`, because `updated.id` is a BIGINT that
    mysql2 hydrates as a string. The consumer guard rejected it into the DLQ.
    The fix passes the already-numeric route id. The spec mock now returns
    `id: "9"`, so the test went red on the string before going green.
  - **Test.** 14 new tests:
    - product (10): 0→>0 publishes minus the seller; no publish when already
      in stock, when going to 0, for a SKU product, for an
      inactive/blocked product, for a seller-only wishlist, inside the
      cooldown, or on a Redis error (fails closed, stock write still
      resolves); a price drop publishes with the numeric id; a raise or
      no-change does not.
    - notification (4): batch save plus push; `productId` is exposed and
      `productPublicId` is not; the price-drop text; a DB error propagates.
    - Mutations were seen red: the restock call removed, and the
      `productPublicId` delete removed.
    - Scoped jest: 4 suites / 48 tests green.
    - tsc 0, eslint clean, check:conventions OK.
  - **Self-test (DEV).**
    - Setup: product 44 with a buyer wishlist.
    - Back in stock: stock 0 → 105 gave `GET /api/notifications` a top row
      `wishlist_back_in_stock` with `productId: "prod_ffc7fd3181d211f1"`; a
      second cycle within 6h added nothing.
    - Price drop: PATCH price 35 → 30 gave a `wishlist_price_drop` row; 30 → 28
      inside 24h and the raise back to 39 added nothing.
    - Older rows read `productId: null`.
    - Cleanup: the product was restored and the wishlist entry removed.
  - **Residuals** → known-behaviors WISHLIST-ALERT-01. The cooldown is per
    product, so a late wishlister misses the window. Price drops come only via
    PATCH. A NULL stock is not a restock.

- **REVIEW-VERIFIED-01 — seller self-review block + `isVerifiedPurchase` on
  product reviews (2026-10-01, `/sweep` F10). Release class B: one new 403 on
  a path that used to 201, rendered by the FE's generic message branch, plus an
  additive nullable field. No migration.**
  - **Roadmap premise was half stale.** The roadmap said `createReview` only
    checked that the product exists. In fact the gateway already called
    `order.verify_product_purchased` before creating the review, answering 404
    `Product not found in any completed order` to a non-buyer, and the
    storefront already maps that 404 to "order not yet completed". That gate
    was kept as is. Moving it to 403 would have broken the FE mapping for no
    gain, and that move is what made the roadmap call this class C.
  - **Real hole: a seller could review their own listing.** A seller can place
    and complete an order on their own product; DEV has 62 orders with
    `user_id = seller_id`. The product service `createReview` now throws 403
    `You cannot review your own product` (`PRODUCT_MESSAGE.CANNOT_REVIEW_OWN_PRODUCT`)
    when `product.userId` is the reviewer. A seller with no completed purchase
    still gets the 404 first, because the gateway asks orders first.
  - **`isVerifiedPurchase`.**
    - Computed at read time; not stored.
    - `GET /api/products/:id/reviews` batches the page's distinct userIds into
      one new TCP call, `order.find_verified_purchasers`: one `IN` query for
      COMPLETED orders holding the product, the same rule as the create gate.
      A later refund or return therefore flips it to `false`.
    - The orders leg is optional: if it fails or times out, the field is
      `null` and a warn is logged. An empty page skips the call.
    - The create response always carries `true`, since it has just passed the
      gate.
  - **Test.** 7 new tests:
    - orders `findVerifiedPurchasers` (2): an empty input short-circuits; the
      query is scoped and the ids are numbers.
    - product `createReview` self-review block (2).
    - gateway `isVerifiedPurchase` (3): true/false marking, null when orders is
      down, an empty page skips orders.
    All seen red against `HEAD` versions of the three implementation files,
    then green. 3 suites / 157 tests pass; tsc, eslint and check:conventions
    clean.
  - **Self-test (local, 2026-10-01).**
    - Buyer `canceltest1779978329` (user 17, COMPLETED order on product 42):
      POST review → 201 `isVerifiedPurchase:true`; a second POST → 409.
    - Seller `techstore_demo` (user 23): admin advanced their self-purchase
      order `ord_516acccc816611f1` (COD) shipped → delivering → completed,
      then POST on their own product 42 → 403 `You cannot review your own
      product`.
    - `testadmin` (no purchase) → 404 `Product not found in any completed
      order`.
    - GET reviews for products 42 and 43 → 200, each row
      `isVerifiedPurchase:true`.
    - The test review (id 13) was deleted afterwards (204). Order 119 stays
      COMPLETED on DEV.
  - **Docs.**
    - known-behaviors: new REVIEW-VERIFIED-01.
    - FE handoff in `frontend-handoff.md`.

- **SESSION-REVOKE-01 — JWT session revocation + log out all devices
  (2026-10-01, `/sweep` F9). Release class B: one new route, no body or status
  change on an existing one; a role change now logs the target out through the
  existing dead-session 401.**
  - **Gap.** No JWT could be revoked. Tokens live up to 7d, logout only cleared
    the cookie, and a password change or a role change left every existing
    session alive (CHG-PW-01, ROLE-ADMIN-01).
  - **Design.** We used a Redis-only per-user `validAfter` (epoch seconds) at
    `auth:session:valid-after:<userId>`, TTL 30d (`libs/constant/session.constant.ts`).
    This was chosen over the roadmap's `users.token_version`. It needs no
    migration, keeps the JWT payload unchanged, and prod Redis is
    `appendonly yes`. The cost is that it fails open on a Redis outage.
    `SessionRevocationService` (gateway, `@Global()`
    `SessionRevocationModule`) rejects `iat < validAfter`, strictly. A
    missing `iat` counts as 0. A Redis error or a read slower than 500 ms lets
    the token through with a warn log.
  - **Where it is checked.** `JwtAuthGuard` answers 401 `UNAUTHENTICATED`.
    `OptionalJwtAuthGuard` treats the token as anonymous. Both WebSocket
    gateways disconnect after the connect handshake, through an async
    `disconnectIfRevoked`.
  - **Who bumps it.**
    - The user service: after a successful change-password, a reset-password,
      and a role change where the role is actually different. These writes are
      best-effort, logged and swallowed.
    - The new `POST /api/user/logout-all` (gateway, rate-limited 5/min). A
      Redis failure there is a 503.
  - **Landmine handled.** change-password would have logged the caller out.
    The gateway now re-signs the caller's token with the same claims, a fresh
    `iat` and the same `exp`, then sets it as the cookie. maxAge is the
    remaining lifetime, capped at 7d for a remember-me token and 5h otherwise.
  - **Test.** 22 new tests:
    - `session-revocation.service.spec.ts` (8)
    - `jwt-auth.guard.spec.ts` (4)
    - `user-session-reissue.service.spec.ts` (4)
    - `apps/user/src/user-session-revoke.service.spec.ts` (6)
    The guard and the user-service legs were seen red with the check or write
    removed. Gateway + user suites: 31 suites / 278 tests green, tsc and eslint
    clean.
  - **Self-test (local, 2026-10-01, `chgpw_test`, `roleprobe0915`,
    `testadmin`).**
    - change-password from session B: session A 401, B's re-issued cookie 200,
      B's pre-change token 401.
    - logout-all: 201, cookie cleared, the old token replayed gives 401.
    - Optional-auth route with a revoked cookie: 200 anonymous.
    - Role change: promotion makes the target's cookie 401 while the admin
      stays 200, and re-login carries `tokenRole:"shop"`. Demotion makes the
      `shop` cookie 401 on `/api/user/me`. A same-role PATCH keeps
      the target at 200.
    - `/notifications` and `/chat` with a revoked token: connect, then
      `io server disconnect`.
    - Accounts restored afterwards (password, role `user`).
  - **Docs.**
    - known-behaviors: new SESSION-REVOKE-01; CHG-PW-01 and ROLE-ADMIN-01
      rewritten; EMAIL-REAUTH-01 reworded.
    - api.md: logout, logout-all and role rows.
    - FE handoff in `frontend-handoff.md`.

- **RMQ-DLQ-01 — dead-letter queue + admin peek/replay (2026-10-01, `/sweep`
  F8). Release class A: a new admin-only route, no storefront contract
  touched.**
  - **Gap.** Every consumer's `nack(ctx, false, false)` dropped the message for
    good, since no queue had a dead-letter exchange. A poison message left no
    trace but a log line.
  - **Fix.** Queue arguments were not an option: re-declaring an existing
    durable queue with `x-dead-letter-*` args is a `PRECONDITION_FAILED` at
    boot. So on startup `DeadLetterService` (gateway, `apps/gateway/src/dead-letter/`)
    asserts `trybuy.dead_letter` (new `QUEUES.DEAD_LETTER`) and PUTs two
    policies through the management API. It fails open. Admin routes:
    `GET /api/admin/dead-letters` (peek) and
    `POST /api/admin/dead-letters/replay` (republish to the rejecting queue via
    the default exchange, publisher-confirmed, then ack).
  - **Fanout finding.** Every exchange is a FANOUT, so each queue receives every
    event on it. Stock `ServerRMQ` rejects the ones it has no handler for with
    requeue=false. Under the new policy each order would have dead-lettered
    2–3 routine messages and buried real failures. So we added
    `AckUnhandledServerRMQ` (`libs/common/src/rmq/`), returned as a
    `CustomStrategy` from `RmqService.getOptionsTopic`. It acks those events
    instead, dropping them just as before. All 10 fanout consumer queues use it
    without any caller change.
  - **Two bugs caught by the self-test, not the first unit tests.**
    - One poison message was replayed 5 times by `count: 5`: the consumer
      re-rejected it to the DLQ tail within the same call. Replay is now
      bounded by the depth at call time.
    - `count: 1` grew the DLQ 3 → 4. `connection.close()` overtook the last
      ack still buffered on the confirm channel, so the broker requeued an
      original that had already been republished. Replay now closes the channel
      first.
  - **Test.** `dead-letter.service.spec.ts` has 8 tests: poison-loop bound,
    channel-before-connection order, orphan skip, 503, peek, policy shape, and
    two fail-open cases. `ack-unhandled-server-rmq.spec.ts` has 3. Each new
    spec was seen red with the fix reverted.
  - **Self-test (local, 2026-10-01, `testadmin` plus a non-admin).**
    - Policy on all 12 queues. Peek 200 and non-destructive; non-admin 403,
      no cookie 401, `limit=0` 400. Replay conserved the DLQ depth.
    - After restarting every service on the new lib: an unknown pattern on
      `order.fanout` was acked by INVENTORY/PAYMENTS/REWARDS with the DLQ at 0.
    - A `inventory.stock_changed` for a missing product dead-lettered with
      `sourceQueue: inventory_events_queue`. Replaying it gave `replayed: 1`,
      and it came back once with `replayCount: 1`.
    - DLQ purged afterwards.
  - **Docs.** ops-runtime §RabbitMQ dead-letter queue, known-behaviors
    RMQ-DLQ-01, and `RABBITMQ_MANAGEMENT_*` in `local/nodeA/.env.example`.
    Prod-owed: the RabbitMQ user needs the `policymaker` tag.

- **LIST-SEARCH-01 — server-side search on paginated lists (2026-09-30,
  `/sweep LIST-SEARCH-01`, from `backend-handoff.md` Open). Release class B:
  additive optional query params; a call without them answers exactly as
  before.**
  - **Gap.** Seven paginated lists had no search param, so the FE could only
    filter the page it had loaded. Two social routes,
    `GET /social/users/:id/feed` and `GET /social/posts/user/:userId`, silently
    ignored `?search=`, so the FE hid the box.
  - **Fix.** Added a new shared util, `libs/common/src/utils/like-term.util.ts`
    (`escapeLikeTerm`, `toContainsLikePattern`). It trims the term, returns
    `null` for a blank one, and escapes `\ % _`. An optional `q` (trimmed,
    `@MaxLength(100)`) was added to seven gateway query DTOs and threaded into
    the owning service. Each `q` ANDs with the existing filters, and the total
    counts the same filtered set:
    - Orders: `getOrdersBySeller` matches `publicId` OR `shippingAddress`. Both
      return-request lists match `rr.public_id` OR the parent order's
      `public_id` via a subquery. `listVouchers` matches `code`.
    - User: `getUsersPaginated` matches username / email / name, with no
      `isActive` filter.
    - Product: risk list and wishlist match `product.name`.
    - Social: `listReportedPosts` matches `post.content` in both the page and
      the total query. Feed and user-posts now pass `search` through with the
      unescaped SEARCH-01 semantics of `GET /social/posts`.
  - **Scope.** Only columns the owning service stores are searched. Buyer
    username on seller orders, seller on risk, and author on reports would need
    a cross-service lookup before pagination, so they are declined. The
    residuals are in known-behaviors LIST-SEARCH-01.
  - **Test.** Added `like-term.util.spec.ts` and `social.search.spec.ts`, and
    extended the orders, user and product-risk specs. Stubbing the util red'd
    7 tests; the 5 suites now pass (142).
  - **Self-test (local, 2026-09-30).** Accounts: `testadmin`, `techstore_demo`,
    `canceltest1779978329`. Every route passed the same checks:
    - Blank `q` returns the baseline total.
    - A 101-character `q` returns 400.
    - A no-match `q` returns `total 0, totalPages 1`.
    - A real term narrows the list and every row matches.
    - `limit=1` paging reports the searched total.

    Narrowing per route:

    | Route | Baseline → filtered |
    |---|---|
    | `order/seller` | 49 → 8, by code and by address |
    | `admin/vouchers` | 34 → 2 |
    | `return-requests` | 9 → 1 by `rr_`, 9 → 5 by `ord_` |
    | feed | 9 → 1 |
    | posts/user | 7 → 1 |

    Seeding and escaping:
    - Reports and wishlist were checked on seeded rows (a report, then
      dismissed; a wishlist add, then deleted).
    - `q=%` returned 0 on vouchers and reports.
    - Inactive-user inclusion was not runtime-checked (no inactive row locally)
      and is unit-covered.
  - **FE handoff.** `frontend-handoff.md` → LIST-SEARCH-01.

- **ADMIN-ORDERS-RBAC-01 — a seller could read every seller's orders
  (2026-09-28, `/sweep ADMIN-ORDERS-RBAC-01`). Release class A by the
  pragmatic test: no FE flow calls the affected routes as `shop`.**
  - **Hole.** Role `shop` held `order read:any` in
    `apps/user/src/rbac/grants.ts`. Two routes are gated on that grant alone:
    `GET /api/order/admin/orders` (every seller's orders with `buyer` and
    `shippingAddress`) and `GET /api/order/admin/vouchers` (every platform and
    shop voucher). Both answered 200 to a shop.
  - **Fix.** Narrowed the shop grant to `order read:own` (one line) rather than
    adding `@Roles("admin")` per route: the grant was the root cause, and every
    future route gated on `order read:any` would have reopened it. Nothing
    checks `order read:own`, and seller routes enforce ownership in the service,
    so the narrowing changes nothing else. The analytics revenue check
    (`hasPermission(..., "order", "read:any")`) only runs behind
    `shipping read:any`, which a shop does not hold.
  - **FE check.** The storefront calls both routes only from
    `ProtectedRoute requiredRole="admin"` pages (`AdminPage`,
    `AdminVouchersPage`); the seller voucher console uses `vouchers/mine`.
    `web-flow-GHN/src` calls neither. No handoff entry.
  - **Test.** `role-auth.guard.spec.ts`: `@CheckPermission('order','read:any')`
    allows admin, rejects shop/user/logistics_operator. The shop case was red
    before the fix.
  - **Self-test (local, 2026-09-28).** `techstore_demo` (shop):
    `admin/orders` 403, `admin/vouchers` 403; `seller`, `vouchers/mine`,
    `seller/analytics` and `export/jobs` still 200. `testadmin`:
    `admin/orders` 200 (total 172, `buyer` present), `admin/vouchers` 200
    (total 34).
  - **Role change needs no re-login.** The guard reads the grant table at
    request time; the JWT only carries the role name.

- **VOUCHER-SHOP-01 phase 2 — voucher stacking across a multi-shop checkout
  (2026-09-28, `/sweep` batch item 5 of 5). Release class B (optional
  `voucherCodes` field, new nullable response fields, a 400 lifted; migration
  `nodeA-20260928-002` must run before the code).**
  - **Contract.** `voucherCodes?: string[]` on `POST /api/order` and
    `POST /api/order/voucher/validate`, alongside the legacy single
    `voucherCode` / `code` (merged, de-duplicated). The gateway's
    `SINGLE_SELLER_ONLY` voucher block is gone. Validate adds
    `vouchers[]` (`code, scope, sellerId, discountType, discountAmount`);
    its top-level `discountAmount` is now the checkout total. Orders gain
    `checkoutId` and `platformVoucherCode`.
  - **Decided with the user:** one redemption + one Redis quota slot per code
    per CHECKOUT (not per sub-order); voucher codes stay globally unique.
  - **Pricing.** `resolveCheckoutVouchers`: at most one shop voucher per seller
    and one platform voucher; shop vouchers priced on their seller's slice, then
    the platform voucher on the post-shop-voucher remainder, split pro rata by
    largest remainder (`apps/orders/src/voucher/apportion-discount.ts`). The
    single-seller path and `previewVoucher` run the same resolver, so list,
    preview and apply cannot drift (the phase-1 invariant).
  - **Cancel.** `releaseVoucherRedemption` locks the checkout's sub-orders and
    moves the platform redemption to a live sibling; only the last cancel
    returns it and its quota slot.
  - **Migration** `nodeA-20260928-002-add-order-checkout-voucher-columns`
    (`orders.checkout_id` + index, `orders.platform_voucher_code`), applied to
    DEV, prod-owed. Invoice and seller CSV show stacked codes as `SHOP + PLAT`.
  - **Bug caught by the self-test:** the multi-shop GHN fee leg ran after the
    quota claim with no release, so a GHN-refused address leaked one Redis slot
    per attempt on a capped platform voucher. Fixed (release + rethrow) and
    pinned by a unit test, red before the fix.
  - **Tests.** `apportion-discount.spec.ts` and
    `checkout-vouchers.spec.ts` (11: stacking rejections, pricing order,
    split, one redemption per code on the lowest-id order, heir move on cancel,
    last-cancel release, GHN-refusal release).
  - **Self-test (local, 2026-09-28).** A two-shop basket (250 000 + 99 000) with
    a 20k shop code and a 10%/max 50k capped platform code: validate 201 →
    shop 20 000 + platform 32 900; COD create 201 → two orders sharing one
    `checkoutId` (43 000 and 9 900 discount), each voucher `usedCount` 1,
    quota 100 → 99. Cancel the anchor order → platform row moved to the
    sibling, shop row deleted, quota 99. Cancel the sibling → both counters 0,
    quota 100. Legacy `code` on a multi-shop basket 201; empty 400; unknown 404.
    Seller CSV shows `VSP2SHOP + VSP2PLAT`. Test vouchers deactivated.
  - Residuals → `known-behaviors.md` VOUCHER-SHOP-01 and VOUCHER-CANCEL-01.
    FE handoff written.

- **SOCIAL-LIKE-NTF-01 — liking a post notifies the owner, aggregated per post
  (2026-09-28, `/sweep` batch item 4 of 5). Release class B (a new notification
  type; no existing field changes).**
  - **Emit.** `SocialService.likePost` publishes `social.post_liked`
    (`EVENT.POST_LIKED_EVENT`, `{postId, postOwnerId, likerId}`) on the existing
    `social.fanout` exchange after the like commits. Best-effort: a failed owner
    lookup or a dead broker is a warn and the like still answers 201. Self-likes
    publish nothing. No new queue binding — notification already consumes the
    social fanout.
  - **Aggregate.** `NotificationService.upsertLikeNotification` folds the like
    into the owner's newest unread `like` row for the post (compare-and-swap on
    `message`, 3 attempts, then throw → nack + requeue) or opens one. Decided with
    the user: one unread row per (owner, post), reset once read, no migration —
    the count is encoded in the message (`"Someone liked your post"` /
    `"<N> people liked your post"`) and `actorId` is the latest liker, so the FE
    renders "An và 4 người khác đã thích bài viết của bạn". A fold bumps
    `createdAt` and pushes the SAME notification id over WS.
    `saveNotification`'s WS push was extracted into `pushNotification` so the
    fold reuses it.
  - **Tests.** `apps/notification/src/notification.like.spec.ts` (7: open, fold
    + CAS criteria + push, latest-liker no-op, CAS retry, read-in-between, give
    up after 3, message round-trip) — red with the service method removed.
    `apps/social/src/social.like.spec.ts` (4: payload/exchange/routing key,
    self-like, lookup failure, no channel) — red with the emit call removed.
  - **Self-test (local, 2026-09-28).** Shop account posts; self-like → no
    notification (total unchanged); admin like → `like` row "Someone liked your
    post" with actor testadmin; second user like → SAME id, "2 people liked your
    post", actor switched, createdAt bumped, total unchanged; that user's
    unlike + re-like → unchanged; mark read + admin re-like → new row at count
    1, the read row keeps "2 people". Test post deleted.
  - Residuals (count overshoot, same-instant double row, push id reuse) →
    `known-behaviors.md` SOCIAL-LIKE-NTF-01. FE handoff written.

- **CAPTCHA-01 — Cloudflare Turnstile on register and forgot-password
  (2026-09-28, `/sweep` batch item 3 of 5). Release class B (optional request
  field; nothing is rejected until an env flip).**
  - **Guard.** `apps/gateway/src/common/guards/captcha.guard.ts`
    (`CaptchaGuard`) sits on `POST /api/user/register` and
    `POST /api/user/forgot-password` via `@UseGuards`, after the global
    rate-limit and JWT guards and before validation. It therefore reads
    `captchaToken` off the raw body, and it verifies the token with one
    `fetch` POST to Turnstile siteverify (3s timeout, `remoteip` =
    `request.ip`).
  - **Three env postures**, read per request:
    - `TURNSTILE_SECRET_KEY` unset → off.
    - Secret set, `CAPTCHA_ENFORCE` not `true` → shadow: verify and log,
      never reject.
    - Secret set and `CAPTCHA_ENFORCE=true` → a missing, blank, oversized
      (> 2048 chars) or refused token is a 400 carrying the new closed-set
      `errorCode: CAPTCHA_REQUIRED`.
  - **Fails open in every posture:** a siteverify network error, a non-2xx
    answer, or an error code that blames our side
    (`missing-input-secret` / `invalid-input-secret` / `internal-error`). The
    per-IP rate limit stays in front.
  - **The field never leaves the gateway.** `RegisterUserDto` and
    `ForgotPasswordDto` gained an optional `captchaToken` (`@IsString
    @MaxLength(2048)`), and `stripCaptchaToken()` removes it before the TCP
    send to the user service.
  - Login is deliberately NOT covered (see `planned-work` history: captcha on
    login hurts every returning user).
  - **Tests.** `captcha.guard.spec.ts` has 11 tests, seen red (module missing)
    then green. They cover: off, not enforced, blank token, pass (URL and form
    fields asserted), refused+enforced, shadow, fetch throws, 503,
    invalid-input-secret, oversized token, and the strip.
  - **Self-test on the local gateway with real Cloudflare siteverify calls,
    using Cloudflare's public test secrets:**
    - Off: register with a token → 409 (duplicate user, so the token reached
      nothing); forgot-password with a token → 201.
    - Enforce with the always-pass secret: no token → 400 `CAPTCHA_REQUIRED` on
      both routes; a dummy token → reaches the user service (409).
    - Enforce with the always-fail secret: token → 400 `CAPTCHA_REQUIRED`.
    - Shadow with the always-fail secret: bad token → 409, no token → 409.
    - A non-string token → 400 validation message.
    - `local/nodeA/.env` was restored byte-identical afterwards.
  - **Not tested:** the FE side, because there is no widget yet.
  - **Prod is off** until the user creates the Turnstile site and keys.
    Rollout order is in `ops-runtime.md` §Captcha. Residuals are in
    `known-behaviors.md` → CAPTCHA-01.

- **EXPORT-CSV-01 T4 + T5 — admin export and async export jobs (2026-09-28,
  `/sweep` batch item 1–2 of 5). Release class B (additive routes; one owed
  nodeA migration).**
  - **T4 — `GET /api/order/admin/export?from&to[&status][&sellerId=usr_…]`.**
    - Same file, same 90-day / 5.000-row caps as the seller route, across all
      sellers or one.
    - `sellerId` (public `usr_` id) and `sellerUsername` are appended at the
      END, so the seller layout stays a prefix.
    - `csv.util.ts` gained `toCsvHeader` / `toCsvRows` so the document can be
      rendered in 2.000-row chunks.
    - `OrdersService` exposes `assertOrderExportWithinCaps` and
      `renderOrderExportCsv`, which the sync routes and the job worker share.
  - **Deviation from the plan: `@Roles("admin")`, not
    `@CheckPermission("order","read:any")`.** The self-test showed role `shop`
    got 200 on the planned gate, because shop holds that grant. The same hole
    already exists on `GET /api/order/admin/orders`; it is recorded as 🔴
    ADMIN-ORDERS-RBAC-01 in the snapshot and was deliberately NOT fixed here
    (it could break an FE caller, which makes it class C).
  - **T5 — async jobs.**
    - `POST /api/order/{seller|admin}/export/jobs` → 202 with an `exp_…` job.
    - `GET /api/order/export/jobs[/:id]` → poll.
    - `GET …/:id/download` → the CSV.
    - Caps: 366 days / 50.000 item rows, checked on create and again when the
      job runs. At most 3 active jobs per user (429). The file is kept 24 h and
      the row 30 days.
    - Storage is a MEDIUMBLOB in the new `export_jobs` table (user decision:
      the DB over Cloudinary/S3, free tier). Migration
      `nodeA-20260928-001-add-export-jobs` is owed to prod.
    - The worker (`OrderExportJobService`) runs every 30 s, and each create
      triggers a run straight away:
      - Jobs are claimed with a conditional UPDATE, so multiple instances are
        safe.
      - A job still `running` after 15 min is failed as interrupted.
      - 4xx reasons are stored verbatim; anything else is stored as a generic
        message.
      - Ownership is scoped by `requestedBy`, so a foreign job id is a 404.
      - The file crosses TCP as base64.
    - New public-id prefix `exp`, 4 TCP patterns (`order.export_job_*`) and 8
      `ORDER_MESSAGE` entries.
  - **Tests:** `order-export-job.service.spec.ts`, 14 tests.
    - Covers the create caps, the 429, claim/skip, the error-message split,
      the single-pass guard, ownership, the 409/410 state machine, the base64
      round trip, and purge never deleting a running job.
    - Seen red by dropping `requestedBy` from the ownership lookup. Scoped
      export and gateway order suites: 69/69.
  - **Self-test (local, shop + admin test accounts):**
    - seller job 202 → done (54 rows) → download 200. The header is
      byte-identical to the sync export, BOM present, and the filename is
      `trybuy-orders-2025-10-01-2026-09-28.csv`.
    - admin job → 183 rows, ending in `sellerId,sellerUsername`.
    - A job read by another user → 404, on both GET and download.
    - shop on the admin jobs route → 403.
    - `ord_…` as the job id → 400.
    - A 424-day window → 400 naming the figure.
    - An unknown body field → 400. No auth → 401.
    - An immediate download → 409 "pending". The 6th sequential create → 429.
    - Residual found and documented rather than fixed: 4 PARALLEL creates all
      pass the active cap (it is count-then-insert). A 10-job burst drained to
      `done` with no stuck row.
  - Residuals: `known-behaviors.md` → EXPORT-CSV-01, now covering T4 and T5
    (`verified=local:2026-09-28`, rebaselined). Migration ledger:
    `ops-runtime.md`. FE handoff: `../.agent-local/frontend-handoff.md`.

- **AGENT-CTX-02 — agent tooling adopted from the FE prompt set (2026-09-28).
  Release class A (docs, agent definitions, test-only code; nothing FE-visible).**
  - **Origin.** `../.agent-local/be-learn-from-fe-prompt.md` proposed T1–T6.
    T1–T4 and T6 were adapted to this repo; **T5 was skipped**.
  - **T4 — review report format.** `code-reviewer` scales to the size of the
    diff. Every finding must cite its `Rule:` (an AGENTS.md section, a
    context heading, an eslint id, a known-behaviors id, or `defect`). The
    report opens with a ✅/⚠️/❌ banner with counts and ends with a PASS or
    BLOCKED verdict. `/review` and the Codex review skill mirror this.
  - **T6 — debug Fix Format.** `/debug` and the Codex debug skill end with a
    fixed SUMMARY…RESIDUAL block (REPRO names the role, never a password). The
    block goes into the CHANGELOG, or into `ai-docs/specs/<KEY>/bugs/` when a
    spec exists.
  - **T2 — CLAUDE.md deduplicated.** CLAUDE.md now @-imports `AGENTS.md` and
    points to it instead of repeating it: 3934 → 1105 words.
    - Blocks that only existed in CLAUDE.md were moved first:
      - the prod-hostname procedure → `git-workflow.md`
      - the test-account format → `AGENT-WORKFLOW.md` §3
      - the READ/WRITE timeout semantics → AGENTS.md
      - the research and AI-feature keywords → §1
    - `conventions.md`:
      - the literal `timeout(10000)` became `TCP_TIMEOUT_MS`
      - the duplicated General Rules section was dropped
    - The same stale `timeout(10000)` rule was swept out of the Codex
      review/debug/perf-audit skills, `.codex/agents/code-reviewer.toml`,
      `/debug`, and the `architecture`, `backend` and `performance` context
      files. The Codex sweep skill's migration step now matches `/sweep`
      (manifest path; prod is `synchronize:false` for every service).
    - `.codex/agents/code-reviewer.toml` was still a frontend-era copy
      (`api/index.ts`, shadcn, Tailwind, React Query rules). Its instructions
      now mirror `.claude/agents/code-reviewer.md` verbatim, including the T4
      report format.
    - Always-loaded context went from 9609 to about 7681 words. The ~6000
      target was not met: what remains is the generated snapshot index and the
      conventions code examples, which are content, not duplication.
    - `.codex/rules` was not touched, because it holds execpolicy only.
  - **T1 — specs, with a narrow threshold.** New `ai-docs/specs/`, containing
    a README and `_templates/` for requirements, design, tasks, tests and
    bug-fix.
    - A spec is required only above the planner threshold: more than 2
      services, or a migration.
    - `design.md` carries a `<!-- spec: … status= -->` anchor and an
      existing-behaviour inventory.
    - The `planner` (Claude and Codex) now writes the spec, then prints a
      one-screen summary. The Codex planner is read-only, so it returns the
      file contents for the parent to write.
    - Updated to match:
      - `/feature` step 3
      - the feature skill, which also lost its stale `timeout(10000)` and
        frontend-repo lines
      - `AGENT-WORKFLOW.md` §6
  - **T3 — test factories + test-guard.** `test/utils/` gains four factories:
    `createTcpClientMock`, `createRmqContextMock`, `createRepositoryMock<T>`
    and `createConfigMock`. They are imported through the new `@app/testing`
    alias.
    - Config changes:
      - the alias was added to tsconfig `paths` and the jest
        `moduleNameMapper`
      - `<rootDir>/test/` was added to jest `roots`
      - `tsconfig.build.json` already excludes `test/`
    - New agent `.claude/agents/test-guard.md`: red → green one test at a
      time, `[TC-n]` in test names, scoped `npx jest <path>` only, and no
      edits to app code.
    - Wired into `/feature`, the feature skill, `/sweep` step 6, the Codex
      sweep skill, CLAUDE.md Agents and §6.
    - T3.3 (mutation testing) was skipped.
  - **Evidence.**
    - `tsc --noEmit` exit 0; `lint:check` exit 0.
    - `check:conventions` OK. The 11 `--stale` warnings were already there;
      no app code was touched.
    - `npx jest`: 51 suites / 601 tests green.
    - `test/utils/test-utils.spec.ts` has 6 tests. Breaking the
      `findOne` default made it fail (1 failed), and restoring it made it pass.
    - Prod-hostname scan of all changed files: 0 hits.

- **EMAIL-REAUTH-01 + register password floor (2026-09-26). Release class C
  (held in `release-gate.md`); the register half alone is B.**
  - **Origin.** A security review against a "vibe-coded site" checklist. Most
    items were already closed (PUBID ownership checks, no mass-assignable role,
    no email in public embeds, parameterized queries). Two weak points were
    fixed; captcha was deferred as CAPTCHA-01 in `planned-work.md`.
  - **Register:** `RegisterUserDto.password` gets `@MinLength(6)`, the same floor
    as reset and change-password. Login is left unconstrained so older short
    passwords still sign in.
  - **Email change** (`apps/user/src/user.service.ts` `updateUser`):
    - A changed `email` needs `currentPassword`: missing is a 400, wrong is a
      401 + `INVALID_CURRENT_PASSWORD`.
    - The password check now runs before the 409 taken-email probe.
    - `currentPassword` is destructured off before `Object.assign`.
    - `PATCH /api/user/:id` gets `@RateLimit(10/60s)` so it is not a
      password-guessing oracle.
    - Full contract in known-behaviors → EMAIL-REAUTH-01.
  - **Evidence.**
    - 8 new unit tests (4 user service, 4 gateway DTO); 44 user tests green.
    - `check:conventions` exit 0.
    - Local curl as `canceltest1779978329`:
      - Register with a 5-character password: 400.
      - Unchanged email with no password: 200.
      - Changed email with no password: 400.
      - Wrong password: 401 + errorCode.
      - Right password: 200, email changed and then restored.
      - Taken email with the right password: 409.
      - The 11th call in 60s: 429.

- **AUD-0925-04 — `GET /api/user/featured-sellers` is cached 60s per limit
  (2026-09-25). Release class A: response shape unchanged.**
  - **Problem.** RAIL-RANK-01 had the gateway call the orders service's 30-day
    `TOP_SELLING_SELLERS` `GROUP BY` and then the user service on every request
    for the seller rail. Only `/api/products/trending` had the 60s cache, but
    the KB summary said both did.
  - **Fix** (`apps/gateway/src/user/user.service.ts`, `user.module.ts`):
    - Follows the trending pattern: `gw:user:featured-sellers:<limit>`, TTL 60s,
      via `CachedService` (`CachedModule` now imported into `UserModule`; it
      reuses the same singleton, so no new Redis client).
    - Best-effort both ways: a Redis get error or a non-array entry reads as a
      miss, and a failed set is only logged.
    - The cached value is the exposed boundary shape (`usr_…` id, `soldCount`).
    - A degraded answer (orders ranking down, so backfill) is cached, as it is
      for trending.
    - A user-service failure throws before the write, so an error is never
      cached.
  - **Evidence.** DEV with a live gateway and docker Redis:
    - Cold call gives a 200 in 0.50s, writes the key, and Redis `TTL` reads 55.
    - A sentinel planted under the key is served verbatim in 0.22s, so the
      orders and user legs are skipped.
    - `limit=3` writes its own key.
    - With no cookie, the call gets a 401 (the guard runs before the cache).
    - Jest: `user-featured-sellers.service.spec.ts` has 5 new cache tests (hit,
      per-limit write in the boundary shape, no-cache-on-error, Redis down
      both ways, corrupt entry). Full suite 50/50 suites and 587/587 tests.
      tsc, eslint and `check:conventions` are green.
  - **Docs.** The RAIL-RANK-01 "Caching" paragraph now covers both rails, and
    `files=` gained the gateway user service. RAIL-RANK-01 and ROLE-ADMIN-01
    were rebaselined after re-reading each one against the code.

- **AUD-0925-03 — cart line quantity is an integer in 1..999 (2026-09-25).
  Release class B: the current storefront only sends integers ≤ 99.**
  - **Problem.** `POST /api/cart` and `PATCH /api/cart/items/:id` took
    `@IsNumber() @Min(1|0)` with no `@IsInt`/`@Max`, and repeated adds summed
    with no ceiling: `1e10` or enough adds reached MySQL out-of-range, giving
    a 500 (SHAPE-01 rule 3), and `1.5` was silently stored as 2.
  - **Fix.** `MAX_CART_LINE_QUANTITY = 999` (`libs/constant/cart.constant.ts`).
    Both gateway DTOs are `@IsInt() @Max(999)`. Orders `incrementLine` rejects
    a summed line over 999 with a 400 `A cart line cannot hold more than 999
    units` (`ORDER_MESSAGE.CART_LINE_QUANTITY_EXCEEDED`). The `ER_DUP_ENTRY`
    fallback now re-reads the winning line and goes through the same check,
    instead of incrementing by key.
  - **Evidence.** DEV:
    - `POST` rejects `1.5`, `1000` and `1e10` with a 400.
    - Adding 998, then 2, gives a 400 with the ceiling message; the line stays
      at 998.
    - Adding 1 then gives a 201 with the line at 999.
    - `PATCH` rejects `1000` and `1.5` with a 400. `PATCH 5` gives a 200.

    Jest cart suite 13/13 (3 new, 1 rewritten); tsc and eslint green.
  - **Residual.** The ceiling check reads, then increments. Two racing adds can
    each pass, so a line can overshoot 999 by at most one request's quantity
    (≤ 999). That is still far below INT max, which is the 500 the check
    prevents. A line already over 999 can still be PATCHed down. Out of scope:
    `CreateOrderDto.quantity` is still `@IsInt() @Min(1)` with no `@Max`.

- **AUD-0925-02 → CART-UNIQ-01 — one cart per user, one line per item,
  enforced by the DB (2026-09-25). Release class A: response shape unchanged.**
  - **Problem.** `carts` / `cart_items` had only primary keys and `addItem`
    was find-then-insert with no lock: a double-tapped first add seated two
    carts (items "vanished" between reads), a concurrent add of the same item
    seated two lines, and every cart access full-scanned `carts`.
  - **Migration** `nodeA-20260925-001-add-cart-unique-constraints`: merges
    duplicate carts (oldest wins, items moved) and duplicate lines (oldest wins,
    quantity summed and clamped to INT max), then adds `uq_carts_user_id` and
    the functional `uq_cart_items_cart_product_sku`
    `(cart_id, product_id, (COALESCE(sku_id,0)))`. A generated column (the
    audit's suggestion) was rejected — TypeORM dev sync re-diffs generated
    columns. The functional index is declared `synchronize: false` in the
    entity so dev sync leaves it alone.
  - **Code** (`apps/orders/src/cart.service.ts`): `findOrCreateCart` re-reads
    the winner on `ER_DUP_ENTRY`; `addQuantityToLine` uses an atomic
    `increment` for an existing line and as the fallback when the line insert
    loses the race. `skuId || null` so a `0` (which the gateway already treats
    as "no SKU") cannot collide with the SKU-less key and lose the add.
  - **Evidence.** Merge exercised on scratch copies (3 carts → 1, lines summed,
    clamp hit, re-run no-op, all 4 duplicate inserts rejected). DEV: indexes
    survived a dev-sync reboot; sequential adds 2+3 → one line of 5; 8 parallel
    adds to an empty cart → 8×201, one cart, one line of 8; `skuId: 0` + no-SKU
    add → one `skuId: null` line of 3. Jest cart suite 10/10 (5 new), tsc,
    eslint, `check:conventions` green.
  - **Residuals** (CART-UNIQ-01): remove-last-item racing an add can still lose
    the add (pre-existing cascade); merged lines are not clamped to stock.

- **LOCAL-INV-01 — Postgres pool no longer wedges when a handshake stalls
  (2026-09-25). Release class A: no contract change.**
  - **Problem (FE backend-handoff).** On local dev, inventory (TCP 3002)
    accepted connections but never replied. `with-inventory/all` returned 500,
    and `low-stock` and `shop/stats` returned 408 `Timeout has occurred`. It
    worked right after a restart, then hung permanently.
  - **Root cause, environment.** Cloudflare WARP is on (MTU 1300). The path to
    the Aiven PG host is lossy: DF pings take ~1.5s or time out. TCP connect and
    the `SSLRequest` succeed, but the TLS handshake hung in 4 of 6 probes.
  - **Root cause, code.** pg-pool counts a client against `max` as soon as it
    starts connecting. With no `connectionTimeoutMillis`, a stalled connect
    holds its slot forever, and every queued acquire waits forever. Idle
    eviction after 10s forces new handshakes, so the 5 local slots
    (`PG_POOL_SIZE=5`) fill with stuck handshakes within minutes. This is not a
    transaction leak: a stuck handshake never reaches the server as a session.
    `pg_stat_activity` between soak rounds showed 0 app sessions and no
    `idle in transaction` (only `pg_cron`; `max_connections` = 20).
  - **Fix.** Changed `libs/database/src/postgres-database.module.ts` (used by
    inventory, payments and rewards). `extra` now adds
    `connectionTimeoutMillis: 10000`, `keepAlive: true` and
    `keepAliveInitialDelayMillis: 10000`.
    - `max` is unchanged, so the Aiven connection budget (SCALE-02) is
      unchanged.
    - `idleTimeoutMillis` deliberately stays at pg-pool's default 10s. A longer
      window would keep up to `max` sessions open per service between bursts,
      which is a SCALE-02 budget change this fix does not need.
  - **Evidence.**
    - A deterministic repro (a stalling fake server, `max=5`, 7 acquires):
      before the fix, 5 slots were held and 7 callers were still waiting at 8s;
      after it, 0 slots were held and all 7 were rejected with a connect
      timeout.
    - A 9-round soak on the live stack, 75s apart so each round forces fresh
      handshakes, with WARP still on. The three reported routes returned 200
      in r1–r3 and r5. They returned 500/408/408 at ~5.3–5.9s in r4 and in
      r6–r9, which is about five minutes straight. The code fix does NOT make
      a lossy path usable. What it changes is recovery. The r6–r9 failures
      came from an inventory process (started 13:22:01Z) that was never
      restarted, and at 13:30Z that same process answered all three routes
      with 200 (2.6–4.0s). Before the fix, only a restart recovered it.
      A TLS probe at 13:29Z completed 6 of 6 handshakes.
    - tsc, `lint:check`, `check:conventions` and jest (50 suites / 574 tests)
      all pass.
  - **Impact.** A pool acquire now fails after 10s instead of hanging. The
    gateway has already timed out at 5/10s by then. An RMQ consumer nacks per
    its policy. The acquire fails before BEGIN, so no transaction is left
    half-open. On startup, TypeORM now retries a stalled first connect instead
    of hanging. Prod was not measured. The environment fix (a WARP split tunnel
    for `*.aivencloud.com`) is in `ops-runtime.md` §Production runtime.

- **XSS-DESC-01 — product `description` is sanitized on write (2026-09-25).
  Release class B: the current FE keeps working, and hostile markup no longer
  survives.**
  - **Problem (FE backend-handoff, 🔴).** `description` HTML was stored as sent
    and rendered raw by `ProductDetail.tsx` (`dangerouslySetInnerHTML`). That
    let any seller plant a stored XSS for every buyer, e.g.
    `<img src=x onerror=fetch(...document.cookie)>`.
  - **Fix.** Added `sanitizeRichTextHtml` in
    `libs/common/src/utils/rich-text-html.util.ts`. It is dependency-free
    because `npm install` is denied.
    - It parses the HTML and rebuilds it, keeping only the tiptap editor's tag
      and attribute allow-list.
    - It decodes entities and normalizes URLs before checking the scheme.
    - Links always get `rel="noopener noreferrer nofollow"`, and `img[src]`
      must be http(s).
    - It is idempotent.
    - Plain text with no `<` is returned as sent, so `R&D` stays searchable.
      A value without `<` cannot hold markup. This was added after the
      regression review.
    - Product search also matches `description` against the keyword's
      entity-escaped form (`escapeRichTextSearchTerm` in `@app/common`), so
      `R&D` finds editor-written `R&amp;D`. The extra `OR` is added only when the
      keyword holds `&`, `<` or `>`. Verified on DEV: `R&D Pro` and
      `size < 10 & R&D` both hit a description stored escaped. Class B: the
      result set is a superset of before.
    - It is applied in `createProduct` and `applyProductUpdate`, which are the
      only writers of the column. `null` still clears and `undefined` still
      leaves the column untouched.
  - **Who can write it.** Only `shop` (create:own) and `admin`, per
    `apps/user/src/rbac/grants.ts`. Promotion to shop is admin-only.
  - **Legacy data.** Checked DEV (22 descriptions) and prod's active catalog (20
    descriptions): 0 suspicious and 0 would change, so no backfill was needed.
  - **Tests.**
    - `rich-text-html.util.spec.ts` (54): editor passthrough, script vectors
      and URL-obfuscation vectors, attribute breakout, structure repair,
      idempotency, a linear-time guard, and interop with the UP-03 Cloudinary
      extractor.
    - `product.service.spec.ts`: create and update sanitize; null clears;
      absent is untouched.
  - **Self-test (DEV, shop account).** Each call returned the expected status
    with the stored value sanitized:
    - POST with a hostile description → 201.
    - GET → the same sanitized value.
    - PATCH with a hostile description → 200.
    - PATCH `null` → 200 with `null`.
  - **Residuals.** Recorded in known-behaviors XSS-DESC-01:
    - Legacy rows are cleaned only on their next edit.
    - Output can grow toward the 64 KB `TEXT` limit.
    - An all-hostile description is stored as `""`.

- **RAIL-RANK-01 — "Seller nổi bật" and "Đang hot" now rank by real units sold
  (2026-09-25). Release class B — one additive field and one new public route.**
  - **Problem (FE backend-handoff).** `GET /api/user/featured-sellers` returned
    the newest shops, ranked by nothing, and the storefront "Đang hot" rail sorted
    the product list by `viewCount`. Nothing ever writes `viewCount`, so it is 0
    everywhere, and with no tie-breaker the order was arbitrary.
  - **Signal.** The orders service ranks by `SUM(quantity)` over a rolling
    30-day window of orders in `CONFIRMED`..`COMPLETED`, through two new TCP
    patterns, `order.top_selling_sellers` and `order.top_selling_products`.
  - **Sellers.** The gateway forwards `rankedSellerIds` to the user service,
    which keeps the ids that are still active SHOP accounts in rank order and
    backfills with the newest shops. The response gains `soldCount`.
  - **Products.** New route `GET /api/products/trending?limit=1..20`
    (`@Public()`).
    - It returns ranked products that are active and in stock, with stock summed
      across SKU rows. When the ranking runs short it backfills by `ratingCount`
      (`soldCount: 0` on backfilled items).
    - Each item has the `with-inventory/multiple` shape plus `soldCount`.
    - The result is cached for 60s.
  - **Failure handling.** The orders and inventory legs fail open. Only a
    product-service failure fails the trending request.
  - **Drive-by.** The product list sort gets a `productId DESC` tie-breaker.
  - **Files.**
    - `libs/constant/message-pattern.constant.ts`
    - `apps/orders/src/orders.{service,controller,types}.ts`
    - `apps/user/src/user.{service,controller}.ts`
    - `apps/gateway/src/user/{user.module,user.service,user.types}.ts`
    - `apps/gateway/src/product/{product.service,product.controller,product.types,dto/product.dto,dto/index}.ts`
    - `apps/product/src/product.service.ts`
  - **Tests.**
    - New: `product-trending.service.spec.ts` (6) and
      `user-featured-sellers.service.spec.ts` (2).
    - Updated: `product.service.spec.ts` (the query-builder mock now has
      `addOrderBy`) and `user-role-staleness.service.spec.ts` (constructor
      argument).
  - **Self-test (local, `testuser_403`).**
    - `featured-sellers` → 200: `test1` with `soldCount` 1, ahead of the newer
      `techstore_demo` with `soldCount` 0.
    - `trending?limit=5` → 200 with 5 items: JBL Flip 6 with sold 1, then 4
      backfilled items. All are active and in stock.
    - `limit=0` and `limit=21` → 400.
    - Items match `with-inventory/multiple` byte for byte, apart from
      `soldCount`.
  - **Recorded.**
    - Residuals: `known-behaviors.md` → RAIL-RANK-01.
    - Handoffs: `frontend-handoff.md` entry written; `backend-handoff.md` entry
      moved to Done.

- **SWEEP-0923 — the sweep found no code to fix and fixed the documentation
  instead: four stale claims in the two files agents actually trust, including a
  migration ledger that said prod was missing a column it has had since
  2026-09-16 (2026-09-23). Release class A — no source file touched.**
  - **Why there was no code item.** Both work sources were read and came up
    empty of ready work. `../.agent-local/backend-handoff.md` §Open holds three
    notes and no requests; `../.agent-local/release-gate.md` §Holding is empty.
    The snapshot's one concrete code item — 3 `orphan-handler` warnings for
    `INVENTORY_FIND_ALL` / `INVENTORY_FIND_BY_SKU` / `INVENTORY_REMOVE` — was
    **already done**: the handlers are absent from
    `apps/inventory/src/inventory.controller.ts` and `check:conventions` reports
    0 warnings. Everything else in the backlog is explicitly gated on a product
    decision, a requester, or infrastructure that free-tier-only rules out.
  - **Audit found zero new defects** across five mechanical classes:
    `@EventPattern` handlers missing ack/nack (0), `.send()` missing
    `.pipe(timeout())` (0 real — the 2 hits were an HTTP `res.send()` in
    `metrics.controller.ts` and a doc comment in `resilient-client-tcp.ts`),
    array query fields missing `@Transform` (0 — all three in
    `get-products-query.dto.ts` are wrapped), unbounded `repository.find()` (the
    `getPostPublicIdsByIds` / `getCommentPublicIdsByIds` /
    `getOrderPublicIdsByIds` spot-checks are all `In(ids)` with an empty-input
    early return), and `@MessagePattern` handlers returning void (0). Baseline
    green: `tsc --noEmit` 0, `lint:check` 0, `check:conventions` 0 warnings,
    58 anchors OK, 55 tracked entries none stale.
  - **The actual defect: four documented claims had drifted from reality.** Each
    was measured before being rewritten, not assumed.
    1. **`ops-runtime.md` migration ledger said
       `nodeA-20260911-001-add-expected-delivery-time-to-orders` was "NOT YET
       APPLIED TO PROD"** — it has been applied since 2026-09-16. This was the
       dangerous one: the ledger is the authority on prod's schema, and it was
       understating it. Corrected, with the generalisable reason it was missed —
       the migration landed in the 14:07Z deploy that then failed, and
       `if: failure()` rolls back the CODE, never the SCHEMA, so **a rolled-back
       deploy can leave prod's schema advanced past its code**.
    2. **snapshot "Waiting on the frontend push only"** — the frontend went out
       2026-09-16; `release-gate.md` has SEARCH-01 (+ROLE-ADMIN-01) under
       **Released** with both sides on prod and 3 green runtime probes. Section
       deleted.
    3. **snapshot claimed 3 live `orphan-handler` warnings** — 0. Deleted.
    4. **snapshot said `GET /api/order/seller/export` was "live locally, class
       B, not yet pushed"** — `git show 80ca461:apps/gateway/src/order/order.controller.ts`
       has `@Get("seller/export")` at line 610 and the ledger records the deploy
       on 2026-09-21. Corrected to PUSHED.
  - **What was verified as still accurate and deliberately left alone:**
    CTX-PROV-02's "43 of 58 anchors `unrecorded` (9 prod, 6 local)" — the
    measured tally matches exactly.
  - **Two recurring ops facts moved out of the snapshot into `ops-runtime.md`
    §CI/CD**, where they belong and where a deploy task will actually look for
    them: DEPLOY-PG-01's failure mode (a down Aiven instance aborts the migrate
    step under `set -e`, `if: failure()` reverts the sha, and nothing re-fires
    `workflow_run` — `gh workflow run Deploy --ref main` is the recovery), and
    "a green push is NOT a release" (verify with a runtime probe against prod,
    never `git ls-remote`). The latter now also records the probe window: the
    EC2 runs ~08:00–18:00 VN, so outside it curl returns `000`, which is the box
    being off and is **not evidence either way**.
  - **Net effect on the file every session pays for:** `snapshot.md` 2570 → 2244
    words (−13%), and the three entries that would have sent a future session to
    re-fix finished work are gone.
  - **Not verified on prod this session:** the EC2 was off (01:58 VN). No claim
    above rests on a probe run tonight — the SEARCH-01 release rests on the three
    probes the ledger recorded on 2026-09-16, and the export route on the pushed
    tree plus the ledger's deploy record.

- **REPO-PRES-01 — the repository was made readable by a stranger: public docs,
  a measurement script, MIT licence, and the dead code that would have been the
  first thing a reviewer tripped over (2026-09-21). Release class A — no runtime
  behaviour, no contract, no schema touched.**
  - **Why.** The repo is going on a CV. Everything in it was written for two
    agents and a maintainer who already knew the system; a reviewer opening it
    cold got a 24-line README and 383 lines of agent instructions at the root.
  - **Created:** `README.md` (rewritten — architecture diagram, the six
    engineering decisions and *why* each one, getting started, testing,
    deployment, how AI is used, structure), `docs/ARCHITECTURE.md` (context
    diagram, service boundaries, transport-choice table, checkout sequence,
    payment/webhook flow, both ERDs, consistency strategy, caching, deployment
    topology), `docs/DEMO.md` (bilingual — three flows plus five things worth
    clicking), `docs/VIDEO-SCRIPT.md`, `docs/METRICS.md`, `docs/AGENT-WORKFLOW.md`,
    `docs/img/README.md`, `scripts/metrics.sh`, `LICENSE` (MIT).
  - **`AGENTS.md`: 383 → 141 lines.** The context-loading protocol, the
    two-stage `known-behaviors.md` mechanics, the self-test and change-impact
    protocols, handoff routing and the release gate all moved verbatim into
    `docs/AGENT-WORKFLOW.md`; the root file keeps the contract and points there.
    Nothing was dropped. `.claude/CLAUDE.md` is untouched — it is the Claude-side
    twin and rewriting it would have broken the hook wiring for no gain.
  - **Every number in the docs is now derived, not hand-counted.**
    `scripts/metrics.sh` (POSIX sh + grep/find only — no `jq`, which the Windows
    box lacks; jest JSON is parsed with node) recomputes the lot in one run:
    10 services, 4 libs, 155 HTTP routes, 153 `@MessagePattern`, 22
    `@EventPattern`, 34 entities, 8 migrations, 47 spec files, 58 kb anchors,
    500/500 tests passing, 37,878 LOC across 325 files. A stale README is now a
    `git diff` away from being obvious.
  - **The throughput section carries a warning banner on purpose.** The 798
    req/s figure is real and reproducible but was measured on a 12-core dev box
    running the load generator, all 13 processes and Docker at once. It is
    labelled "not production capacity" and an EC2 re-measurement is owed, rather
    than letting a CV quote a dev-box number as a deployment number.
  - **Dead code removed:** the three orphan inventory TCP handlers
    (`INVENTORY_FIND_ALL`, `FIND_BY_SKU`, `REMOVE` — reachable but with no
    caller, printed as a warning by `check:conventions` every run) and
    `apps/social/src/entity/` (two entity files nothing imported, declaring
    `@Entity("conversations")` / `@Entity("messages")` — the same tables
    `apps/chat` already owns). INV-CONTRACT-01 was updated and RETURN-STOCK-01
    rebaselined; `INVENTORY_RESTOCK_RETURNED` was verified still wired, which is
    what keeps that entry true.
  - **Secret scan.** A real personal inbox was found in three tracked doc
    locations and redacted to `<maintainer-inbox>`. `git grep` for the
    production hostname and its registrable domain returns nothing. 20 genuinely
    missing keys were added to `.env.example`; the 22 my first regex flagged as
    unused turned out to be read through access patterns it could not see, so
    nothing was removed — a reminder that "grep found no usage" is a hypothesis.
  - **Left to the author, deliberately:** the three `docs/img/` screenshots (the
    README table is commented out until they exist), the demo-account passwords
    in `docs/DEMO.md` (dedicated demo accounts must be created — the internal
    `test-accounts.md` credentials must never enter the repo), and the video
    link.

- **TZ-STORE-01 — storage zone pinned to UTC on the one connection that was not,
  after measuring that 21 of 23 candidate columns never went through the driver
  (2026-09-20). Release class A — nothing FE-visible, no data migrated.**
  - **Why this came up.** EXPORT-TZ-01 fixed the *presentation* half (render and
    snap in VN time regardless of process zone). The user then asked for the
    storage half: "lấy giờ theo chuẩn chung rồi khi có lệnh export csv mới đổi
    giờ theo location" — store one standard, convert at export. The presentation
    half was already shipped; what was genuinely unpinned was the connection.
  - **One-line diff:** `timezone: "Z"` in `libs/database/src/database.module.ts`.
    That module backs **product and user**; orders, chat, notification and social
    declare their own `TypeOrmModule.forRoot` and already set it. Prod runs UTC,
    so no stored wall-clock changes there — it only stops the value depending on
    the ambient `TZ`. The read side is the half that actually bit: a dev box
    parsed the (correct, UTC) stored `2026-06-23 18:54:13` back as the instant
    `11:54:13Z`, 7 hours early, while prod parsed it correctly. Dev and prod now
    agree, which is also why nothing FE-visible changes on prod.
  - **The scope was 10x smaller than the first estimate, and measuring is what
    caught it.** A `-7h` sweep over 23 datetime columns in 11 product/user tables
    was drafted and dry-run. It would have **corrupted 21 of them**: those are
    `DEFAULT CURRENT_TIMESTAMP(6)` / `ON UPDATE CURRENT_TIMESTAMP(6)`, filled by
    the MySQL server (`NOW() == UTC_TIMESTAMP()`, `@@time_zone = SYSTEM`), so
    they are already UTC and the driver never touches them. Proof was a
    cross-database pairing: `products.created_at` vs `inventory_v2.created_at`
    for the same product-create flow agree to **0.00h**, not 7h. The sweep was
    rewritten down to the two columns that really are written from a JS `Date` —
    `products.risk_scored_at` (28 dev rows) and `risk_next_retry_at` (0 rows) —
    and left unapplied, since it is dev-only risk-scoring metadata.
  - **Node B deliberately unchanged.** All six postgres `timestamp` columns are
    `DEFAULT now()` with the Aiven session TZ at `GMT` (already UTC), and nothing
    in inventory/payments/rewards writes a JS `Date` into one — the only date
    comparison in the stale-reservation sweep is `orders.created_at LessThan(...)`
    in Node A, which is pinned. TypeORM has no postgres `timezone` option;
    `setTypeParser(1114, …)` would pin parsing but not serialization and break
    dev; `timestamptz` cannot be one env-agnostic migration because prod rows
    hold UTC and dev rows hold the writer's zone. Recorded in known-behaviors
    rather than "fixed".
  - **Validation:** `tsc --noEmit` 0, eslint 0, `check:conventions` OK (3
    pre-existing orphan-handler warnings), **47 suites / 500 tests pass**.
    `known-behaviors.md` EXPORT-TZ-01 extended with the storage section and
    rebaselined; its `files=` now includes `database.module.ts`.

- **EXPORT-TZ-01 — order timestamps and every day window are now Vietnam time,
  fixed in code rather than in `TZ` (2026-09-20). Release class B — the current
  FE keeps working; prod data simply becomes correct. Reported by the FE agent
  in `backend-handoff.md`.**
  - **The report, and the part of it that was wrong.** FE found that
    `GET /api/order/seller/export` wrote `orderDate`/`paidAt` with no offset via
    local-time getters, and that `resolveAnalyticsRange` snapped `from`/`to` with
    `setHours()`. Their diagnosis of the mechanism was right. Their statement of
    the direction was not: it is orders placed **before 07:00 VN** that shift
    back a day and fall out of the window, not orders after 17:00 VN.
  - **Why it was invisible.** `orders.created_at` / `paid_at` are MySQL
    `DATETIME` (no zone) and `database.module.ts` sets no mysql2 `timezone`
    option, so the driver serializes and parses in the **process** zone. Those
    two conversions cancel — a `Date` from TypeORM is the correct *instant* on
    any box — so nothing leaks the server zone except local-time formatting.
    Dev is UTC+7 and prod EC2 is UTC, and the FE had only ever downloaded the
    file through a local dev gateway.
  - **Rejected the suggested fix.** FE proposed setting `TZ=Asia/Ho_Chi_Minh`
    on the orders service. That is data-corrupting: every existing prod row was
    written by a UTC process, so re-reading the same stored wall-clock as VN
    moves all history 7 hours. The fix therefore lives where values are
    *presented*, never where they are stored — and is correct in any process zone, which is strictly stronger
    than matching prod's.
  - **New `libs/common/src/utils/timezone.util.ts`** — `formatVnTimestamp`,
    `toVnCalendarDay`, `startOfVnDay` / `endOfVnDay`, `startOfVnDayBefore`,
    `vnWallClockShiftMinutes`. Fixed-offset arithmetic, legitimate because
    Vietnam has had no DST since 1975 and far cheaper than `Intl` at the
    5.000-row export cap.
  - **Three call sites carried the defect; a grep for local-time getters across
    `apps/` and `libs/` now returns nothing but a comment.**
    1. `formatExportTimestamp` printed the server clock.
    2. `resolveAnalyticsRange` ran VN 07:00 on the first day → VN 06:59 the day
       AFTER the last, **dropping** orders placed between midnight and 07:00 on
       the first day and inventing rows from the day after. Shared by seller and
       admin analytics and by the export, so all three were wrong together.
    3. **ZaloPay `generateTransId` — the most severe, and not in the report.**
       `app_trans_id` must begin with today's date in GMT+7 or ZaloPay refuses
       the transaction outright, so on a UTC box every payment attempted between
       VN midnight and 07:00 sent yesterday's prefix. Found by the change-impact
       grep, not by the self-test.
  - **Revenue buckets shift inside SQL** (`o.createdAt + INTERVAL <n> MINUTE`,
    `<n>` a locally computed integer — 420 on prod, 0 on dev). Fixing the bounds
    without the bucket would have produced a chart point dated the day BEFORE the
    requested window. `CONVERT_TZ` is unusable: it returns NULL unless the
    server's timezone tables are loaded, which Aiven does not guarantee.
  - **CSV headers are now `orderDate (GMT+7)` / `paidAt (GMT+7)`.** The zone
    goes in the header, not the cell — a trailing `+07:00` stops Excel
    recognising the value as a date. Safe to rename because the route has never
    been on prod, and `escapeCell` leaves spaces/parens/`+` mid-string alone.
  - **Tests, which is what the report actually asked for** ("không có assertion
    nào về múi giờ"). 15 new tests across three suites — `timezone.util.spec.ts`,
    four TZ cases added to `seller-orders.export.spec.ts` (including the exact
    VN window bounds passed to the query), and a new `zalopay.helper.spec.ts`.
    The export fixtures' bare `new Date("2026-08-01T10:00:00")` were replaced
    with explicit offsets: parsed in the runner's zone, they were the reason a
    fully-tested export proved nothing about prod. **Suites run green under
    UTC+7, UTC, UTC-4 and UTC+9**; verified against the old code that they do
    discriminate (old formatter yields `03:00:00` under UTC where the test
    demands `10:00:00`).
  - Full suite 46/496 green, tsc + eslint + `check:conventions` clean.
  - **Self-test (local, services up, `test1`/shop + `testadmin`/admin):** export
    200 with `(GMT+7)` headers; `ord_h1rQ8uPBaIP9RMer` stored at
    `2026-08-03T16:36:45.345Z` renders `2026-08-03 23:36:45`, matching the order
    detail exactly; single-day window returns exactly that VN day; seller and
    admin analytics 200 with bounds `2026-07-31T17:00:00.000Z` →
    `2026-08-31T16:59:59.999Z`; `interval=month` and the no-bounds default both
    correct. **The prod-zone half is unobservable at runtime here** — on a UTC+7
    box old and new code produce identical bounds — which is exactly why the
    zone matrix lives in the test suite.
  - Residuals and the standing "do not fix this with `TZ`" warning:
    `known-behaviors.md` → EXPORT-TZ-01.

- **EXPORT-CSV-01 audit — the export is complete; two real gaps closed
  (2026-09-19). Release class A — a Swagger example and tests; no runtime
  behaviour, no contract, no migration.**
  - **Verdict on "is the CSV feature enough": T1–T3 are genuinely done.** The
    route ordering is correct (`@Get("seller/export")` sits ABOVE
    `@Get("seller/:id")`, so `:id` cannot swallow `export` and 400 it through
    `ParsePublicIdPipe`), `idx_order_items_seller_id` exists, the empty-window
    shipping-history lookup is guarded against `IN ()`, the FE has integrated and
    verified it full-stack, and the entry is already in **Done** in
    `frontend-handoff.md`. T4 (platform-wide admin export) and T5 (async job for
    windows past the caps) stay deliberately unbuilt — still no requester.
  - **Gap 1 — the Swagger example 400s on its own endpoint.** `from 2026-06-01` /
    `to 2026-08-30` is a **91-day** window against an inclusive 90-day cap, so a
    "Try it out" in `/doc` returned 400 on the very pair that documents the
    route. Moved `to` to `2026-08-29` (exactly 90 inclusive days).
  - **Gap 2 — nothing failed a build if the export's own invariants broke.**
    `csv.util.spec.ts` pins the RENDERING (BOM, RFC-4180 quoting, injection
    guards, `="…"` literals) and pins it well; the layer above it was untested.
    An edit that "filled down" the blank order-level cells — the single most
    likely well-meaning change to this file, since blank cells look like a bug —
    passed tsc, eslint, every test and `check:conventions`, and shipped a file
    where `SUM(orderTotal)` silently multiplies by the item count.
  - **New: `apps/orders/src/export/seller-orders.export.spec.ts`, 11 tests.**
    The first-row-only rule for all four order-level money columns (with
    `lineTotal` summable on EVERY row, which is the other half of the rule); the
    reconciliation equation `SUM(lineTotal) + shippingFee - discountAmount =
    orderTotal`; a real `0` discount distinguished from a blank; the
    `shippingAddress` split with the `="0901234567"` phone guard and the street
    excluded; the pre-PUBID numeric-id fallback; `item.sellerId` as the filter
    (not the order's seller); both caps (>90 days 400s BEFORE any query work,
    exactly-90 passes, oversize rejects with `/7421/` and never reaches
    `getMany`); the header-only empty window; and `ghnStatus` off the latest
    `shipping_history` row with its bigint-string coercion.
  - **The tests were proved load-bearing, not assumed.** Mutating
    `isFirstRowOfOrder` to a constant `true` in `orders.service.ts` turned the
    suite red (1 failed / 10 passed); the file was then restored from backup and
    the diffstat confirmed back at its original 138 insertions.
  - The fixtures type `total` and `price` as `string | number` on purpose: they
    are DECIMAL columns the entity types `number` while TypeORM hands back
    strings (conventions.md, common TCP bug #3) — which is exactly why the export
    wraps both in `Number()`. Fixtures that modelled the entity type instead of
    the runtime truth would have tested a case that never happens.
  - Clean run: tsc 0, eslint 0, `check-conventions: OK (350 files, 6 invariants,
    3 pre-existing inventory orphan-handler warnings)`, kb-hint `--check` 57
    anchors OK, **45 suites / 479 tests pass** (up from 44 / 468).

- **CONV-CHECK-02 — three new `check-conventions.mjs` invariants, plus the 17
  literal-bound pattern decorators they exposed (2026-09-17). Release class A —
  tooling plus a value-identical refactor; nothing FE-visible, no migration.**
  - **The audit changed the deliverable.** The snapshot mandated "AUDIT FIRST",
    and it earned its keep twice. The first cut matched `.send(CONST` /
    `.emit(CONST` on one line and reported **19 violations, all 19 false** — real
    call sites wrap (`.send<T>(\n  CONST,`) and real producers go through helpers
    (`publishOrderReturnEvent(EVENT.X, id)`). Rewritten as REFERENCE-based
    detection (a constant counts as used if it appears anywhere outside a pattern
    decorator, the constant-definition files, and specs), the true counts for the
    two proposed rules were **0 and 0** — free to hard-fail, but protecting
    nothing yet. What the audit *did* surface was unlisted and worse: **17
    `@MessagePattern` decorators bound to raw string literals** (all 15 inventory
    handlers + `get_orders_by_user` + `get_payment_url`). A literal is invisible
    to invariant 2, which can only compare the two sides when both name the same
    constant — so those 17 routes had silently opted out of the one guard that
    catches a shape mismatch.
  - **The swap is safe by assertion, not by eyeball.** All 17 constants were
    machine-checked equal to the literals they replaced ("ALL 17 VALUES IDENTICAL
    — wire format unchanged"), which is what makes this class A rather than a
    contract change.
  - **New invariant 4 `pattern-constant` (error)** — a pattern decorator must
    bind a constant, never a literal. Scans ALL files, not just `*.controller.ts`:
    a handler is only *conventionally* in a controller, and a rule that trusts the
    filename has a blind spot the day someone puts one elsewhere.
  - **New invariant 5 `event-writer-symmetry` (error, both directions)** — a
    published EVENT with no `@EventPattern` is dropped silently (no error, no
    nack, no dead-letter — exactly conventions.md bug #8); a consumer with no
    publisher can never fire.
  - **New invariant 6 `message-pattern-handler`** — sent-with-no-handler is an
    **error** (runtime "no matching handler" → gateway 502); the reverse, an
    orphan handler, is a **warning**, because it is dead code, not an outage.
  - **A warnings channel that never fails the run**, same reasoning as kb-hint
    `--stale`: a rule whose hits are usually benign must not turn CI red, or
    people learn to skip the gate.
  - **Pattern maps are DISCOVERED, not guessed from the name.** Matching
    `[A-Z_]*_PATTERNS?\.[A-Z_]+` on sight would also claim anything that merely
    reads like one — `PUBLIC_ID_PATTERN` (a regex in `apps/gateway/src/upload`)
    escapes only because `.test` is lowercase. The object name now has to be
    declared as `export const *_MESSAGE_PATTERN(S) = {` in `libs/constant` to
    count, and finding **zero** such maps is itself a reported violation so the
    check can never silently degrade into a green run that proves nothing.
  - **Proved it can fail, twice.** Reverting one decorator to a literal fires
    `pattern-constant` + `message-pattern-handler` (exit 1); renaming an
    `@EventPattern` to a never-published event fires both directions of
    `event-writer-symmetry` (exit 1). Both files restored.
  - **Rule (c), Create/Update DTO drift, was DECLINED** — see snapshot for why
    (`UpdateVoucherDto` must not become a `PartialType`; the redeclaration is
    what encodes VOUCHER-NULL-01's deliberate asymmetry).
  - Clean run: `check-conventions: OK (350 files, 6 invariants checked, 3
    warning(s))`. tsc 0, eslint 0, 44 suites / 468 tests pass. Runtime self-test
    exercised 7 of the swapped patterns live across all three services —
    `get_orders_by_user` (200, real rows), `get_payment_url` (200, `orderUrl`
    key per PAYURL-01; its catch rethrows, so the 200 is a real handler answer
    and not a masked failure), `inventory.get_by_product_ids` (populated
    `availableStock`, not the BATCH-FAIL-01 `inventory: null` degrade),
    `find_by_product_id`, `get_low_stock`, `check_stock`, and one write —
    `inventory.update` via a product PATCH (101 → 121 → restored to 101).
    RETURN-STOCK-01 was re-read against the code and rebaselined.

- **EXPORT-CSV-01 T1–T3 — seller order export to CSV is live
  (`GET /api/order/seller/export`, 2026-09-16). Release class B — additive, new
  endpoint, the shipped FE is unaffected. No migration.**
  - **T1 — `libs/common/src/utils/csv.util.ts` (+19 unit tests).** `toCsv(rows,
    columns)` with a `CsvColumn<TRow>` list. Handles the four things a
    hand-rolled `join(",")` always gets wrong: a leading UTF-8 BOM (without it
    Excel VN renders `Ão thun`), CRLF endings, RFC-4180 quoting, and a `'`
    prefix on formula-injection leaders (`=`, `+`, `@`, TAB, CR) because
    `productName` is seller-supplied. Two deliberate carve-outs: a plain
    negative number is **not** guarded, so `-500` still SUMs in Excel; and a
    `literal: true` column emits `="…"` (used for `buyerPhone` and
    `trackingCode`) by **stripping** `"`/`,`/newline rather than escaping them —
    quoting a literal cell silently disables the literal, which is the whole
    point of the column.
  - **T2 — orders leg.** `ORDER_MESSAGE_PATTERN.EXPORT_SELLER_ORDERS_CSV`,
    a `@MessagePattern` handler returning a `Buffer`, and
    `exportSellerOrdersCsv()` + `buildSellerExportQuery()` in
    `orders.service.ts`. The query filters on **`item.sellerId`** with an
    `innerJoinAndSelect` on the order — it deliberately does NOT reuse
    `getOrdersBySeller()`, which pulls *every* item of any order containing one
    of the seller's products and would make `lineTotal` sum to someone else's
    revenue. Column layout lives in `apps/orders/src/export/seller-orders.export.ts`
    so the service holds the query and the caps while the file holds the shape
    sellers build pivot tables on.
  - **Two caps, both 400 before any work is done:** 90 days
    (`EXPORT_RANGE_TOO_WIDE`) and 5.000 item rows (`EXPORT_TOO_MANY_ROWS`, a
    `getCount()` gate naming the real count). The file is buffered whole (~1.2 MB
    at the cap), never streamed: once `res.write()` fires the response is
    committed, so a failure mid-file can no longer become a 4xx and the client
    receives a truncated file that looks valid.
  - **T3 — gateway.** `ExportSellerOrdersQueryDto` (`from`/`to` required
    `@IsDateString()`, optional `status` in `ORDER_STATUS_VALUES`), a
    `TCP_TIMEOUT_MS.WRITE` call with `retryOnTransportError()` +
    `MicroserviceErrorHandler`, and `@Res()` + `res.end(buffer)` with
    `text/csv; charset=utf-8`. The route sits **above `@Get("seller/:id")`** —
    declared after it, `:id` swallows `export` and `ParsePublicIdPipe` answers
    400.
  - **Verified end to end** against local nodeA+nodeB with `techstore_demo` from
    `test-accounts.md`: happy path 200 → a file whose BOM bytes are `ef bb bf`,
    54 data rows for the account's 51 orders / 54 items, no ragged row, VN
    diacritics intact, `buyerPhone`/`trackingCode` emitted as `="…"`. Also
    covered: the status filter, three DTO-validation 400s, 401 unauthenticated,
    an authenticated non-seller (header-only file, not an error — matching the
    sibling seller routes, which are `JwtAuthGuard`-only and self-scoped by
    `req.user.id`), and three sibling-route regression checks.
  - **The row cap was proven to count ITEMS, not orders** by temporarily setting
    `EXPORT_MAX_ROWS = 10`: the 400 named **54**, the item count, not 51. The
    90-day boundary is not off-by-one either — exactly 90 → 200, 91 → 400 naming
    91.
  - **Change-Impact Review caught one real defect:** `@IsDateString()` also
    accepts a full ISO timestamp, so `from=2026-08-01T00:00:00.000Z` produced
    `filename="trybuy-orders-2026-08-01T00:00:00.000Z-….csv"` — colons make that
    unsaveable on Windows. Fixed by slicing both bounds to the calendar day.
  - Gates: `tsc --noEmit` clean, eslint clean on all 12 touched files,
    `check-conventions: OK (350 files, 3 invariants)`, `kb-hint --check: 57
    anchors OK`, full suite **44 suites / 468 tests passed**. Residuals recorded
    as `known-behaviors.md` → EXPORT-CSV-01; T4 (admin export) and T5 (async job)
    remain deliberately unbuilt in `planned-work.md`.
  - **2026-09-17 follow-up — `discountAmount` + `voucherCode` (17 → 19 columns,
    still class B, still unpushed).** Audit of a real FE-produced export
    (`2026-08-19 → 2026-09-17`, 9 orders) found the file structurally perfect but
    **arithmetically unreconcilable**: one order read `lineTotal 39` next to
    `orderTotal 0`, another `39` next to `34`. Cross-checked against live
    `GET /api/order/seller` — the export copies `order.total` faithfully; the
    gap was a voucher the file did not expose (`CONC3530696` −39,
    `STALE580745` −5). A seller reading that concludes the app computes money
    wrong, which is the exact complaint the first-row-only rule exists to
    prevent. Both columns are order-level and follow the same first-row-only
    rule, and sit **between `shippingFee` and `orderTotal`** so the money columns
    read left to right as `SUM(lineTotal) + shippingFee - discountAmount =
    orderTotal`. Placement over append was chosen deliberately — the file has
    never been released, so there is no pivot table to preserve.
    `discountAmount` writes a real `0` when there is no voucher (`?? 0`): a blank
    on a first row would be indistinguishable from the deliberate blank of a
    continuation row. `voucherCode` passes the null through — empty on a first
    row means "no code". No query change: `buildSellerExportQuery` already
    `innerJoinAndSelect`s the order without a `.select()` trim, so both columns
    were already hydrated.
  - **Re-verified:** `tsc --noEmit` clean, eslint clean, 44 suites / 468 tests.
    Two live exports — the user's own window (200, `text/csv`, 19-column header,
    all 9 orders `delta=0`, placement issues none) and `2026-06-26 → 2026-07-03`
    (11 rows / 8 orders, **3 multi-item**) to exercise the first-row rule the
    user's 1-item-per-order file never reached: every continuation row blank in
    all four order-level columns, 0 unbalanced orders. Also disproved two false
    alarms in that file — one `productId` under two names (`order_items`
    snapshots `productName` at order time; the product was renamed mid-E2E) and a
    universally blank `paidAt` (COD stamps it at delivery, ORD-GUARD-01).

- **DEPLOY-0915 / DEPLOY-PG-01 — SEARCH-01 + ROLE-ADMIN-01 + AUTHOR-NAME-01 +
  NAME-TRIM-01 are LIVE ON PROD at `87fc2f8` (2026-09-16 14:39Z). Release class
  B; the `frontend` half of the gate is now unblocked.**
  - **The first push produced no release, and nothing in git said so.** CI went
    green on `87fc2f8` at 14:05Z, the push landed, and `git ls-remote origin
    main` duly reported the new head — while prod kept serving `d8b7f4e`. The
    Deploy job had failed: `deploy.yml` runs `db:migrate:nodeA` +
    `db:migrate:nodeB` on the EC2 *before* `pm2 startOrRestart`, under
    `set -euo pipefail`, so when the nodeB leg died with `getaddrinfo ENOTFOUND`
    on the prod Aiven PostgreSQL host the whole run aborted and the
    `if: failure()` step reset the box to the previous sha. **The FE's unblock
    test for this gate — "head ≠ `d8b7f4e` and the head carries both routes" —
    passed on a prod that had neither route.** It was replaced in
    `release-gate.md` and `backend-handoff.md` with three runtime probes against
    prod. Treat a git head as evidence of a push and nothing more.
  - **Node B had been down independently of the push**, and needed no deploy to
    come back: pm2 held inventory ↺21 / payments ↺22 / rewards ↺21 in *waiting
    restart* against ↺1 for every Node A service, and they recovered on their own
    the moment the host resolved again. Measured across the fix:
    `GET /api/products/with-inventory/all` 500 → 200 with real `availableStock`
    rows, i.e. the inventory leg genuinely reconnected rather than degrading to
    `inventory: null` (BATCH-FAIL-01). Node A reads were 200 throughout, which is
    what isolated the outage to Node B in the first place.
  - **Recovery needed a manual dispatch.** `workflow_run` only fires behind a new
    CI run, so a rolled-back deploy leaves prod stale with nothing to re-trigger
    it; `gh workflow run Deploy --ref main` (the `workflow_dispatch` the workflow
    already documents for "a box that was stopped when its deploy fired, a
    rollback, an env change") is the recovery step. The 14:39Z run: nodeA
    `pending-check=8` with nothing left to apply, nodeB `pending-check=0` — the
    leg that killed the first run — build, all 10 processes `online`,
    `gateway is live (attempt 3)`.
  - **Verified on prod, not on localhost** (accounts `user1`, `admin1`,
    `e2eprod0806` from `test-accounts.md`):
    - SEARCH-01 — `?search=` on `GET /api/social/posts` went 400 *"property
      search should not exist"* → **200**, and it really filters: `tai nghe` → 1,
      `TAI NGHE` → 1 (case-insensitive), `khongtontai` → 0, and **`trau` matches
      the stored `trâu`**, confirming the accent-insensitivity comes from the
      MySQL collation. `GET /api/user/search?q=user` went 400 *"Invalid id"* →
      **200** returning `{id: usr_…, username, name, avatar}`; blank `q` is
      **400** as designed, and `GET /api/user/:id` still resolves, so the route
      order that used to let `@Get(":id")` swallow `search` holds.
    - ROLE-ADMIN-01 — full drift cycle, end to end. Baseline `role=user /
      tokenRole=user / isRoleStale=false`; admin `PATCH /api/user/:id/role
      {"role":"shop"}` → **200**; the *same untouched cookie* then reported
      `role=shop / tokenRole=user / **isRoleStale=true**`, and `POST
      /api/products` on it was still **403** — proving `tokenRole`, not `role`,
      is what predicts the guard. A re-login cleared it to `shop/shop/false`.
      The route is admin-only: a non-admin PATCH is **403**, not 404, so the
      route exists and the guard is what refuses. **The test account was reverted
      to `user`** and the revert confirmed by a fresh login.
    - AUTHOR-NAME-01 — the post `author` embed carries the `name` key
      (`null` here, which is the contract).
    - NAME-TRIM-01 — `PATCH /api/user/:id {"name":"   "}` → **400**;
      `POST /api/user/register {"username":"   "}` → **400**, so the register
      hole closed with it.
  - **CTX-PROV-02 drip-feed:** those four entries were exercised, so their
    anchors moved from `verified=unrecorded:2026-09-15` to `prod:2026-09-16`.
    The tally in both agent entry points is now 9 prod / 4 local / 43 unrecorded.

- **CTX-SEM-01 — the kb index is now matched by MEANING, not by keyword
  (2026-09-16). Docs/tooling only, release class A.**
  The problem was measured, not assumed. Ten realistic prompts in this project's
  actual register — mixed Vietnamese/English, often undiacritized — were run
  through the stage-0 hook: **1 of 10** surfaced the entry the task was really
  about. `giỏ hàng trả về null thay vì mảng rỗng` matched nothing, though
  SHAPE-01 exists precisely to answer it. That is not a tuning problem. A hook
  is `grep`; it cannot understand a paraphrase, and no key list ever written by
  hand will cover every way a person can phrase a thing in two languages.
  - **The fix moves semantics to the matcher that already has them.** The model
    reads `snapshot.md` every session anyway, so the "Known Issues — index only"
    section stopped being a bare list of 56 ids and became 56
    `- <ID> — <one-line summary>` lines under ten domain headings. A summary in
    context is something the model can match against a Vietnamese prompt about
    an empty cart without anyone having predicted that prompt. Cost, measured
    before deciding: the section went 782 → 1252 words, the file 1718 → 2188
    (+470/session, ~600 tokens). That is a real charge against snapshot.md's own
    "keep it LEAN" rule, paid deliberately — a stage-1 miss costs a re-derivation
    of a decided behaviour, which is worth far more than 600 tokens.
  - **The index is GENERATED, so it cannot drift.** `kb-hint.mjs --index --write`
    renders it from the `summary=` anchors; `--check` compares the render to the
    file byte-for-byte and fails on any difference. Verified by hand-editing one
    rendered line and confirming `--check` exits 1, then confirming
    `--index --write` restores the file byte-identically. Grouping comes from a
    new required `group=` anchor field (one of ten slugs, unknown value fails
    `--check`) rather than a map hidden in the script — same reason the anchors
    are colocated with the entries: the metadata is visible to whoever edits the
    entry.
  - **Two cheap lexical repairs on the hook itself.** (1) Matching folds
    Vietnamese diacritics on both sides (NFD strip + `đ`→`d`), so a key written
    `tồn kho` fires on `ton kho`. (2) Vietnamese keys were added to 32 anchors.
    The specific hole this closed: GHN-FAIL-NTF-01's key set was *entirely*
    multi-word phrases, and a multi-word key only matches as a contiguous
    phrase — so a prompt containing both "delivery_fail" and "notification"
    separately matched none of them. Re-measured on the same ten prompts:
    **10/10**, with **0** hits across seven deliberately off-topic prompts
    (unit test, refactor, migration, build error, architecture question, commit,
    index tuning), so recall did not come out of precision.
  - **Residual.** The hook is still lexical and always will be; stage 1 is the
    semantic layer. New entries therefore owe a *standalone* `summary=` — it is
    what every future session reads — and Vietnamese keys, both now documented
    in the mirrored "four things, all enforced" block in `AGENTS.md` and
    `.claude/CLAUDE.md`.

- **CTX-PROV-01 — every kb entry now declares its provenance and its owning
  files, and staleness is detected mechanically (2026-09-16). Docs/tooling only,
  release class A.**
  CTX-ANCHOR-01 made the right entry *reachable*. It did nothing about the two
  ways a reachable entry still misleads: an agent cannot tell a behaviour that
  was confirmed on prod from one that was reasoned about and never run, and an
  entry keeps asserting a contract long after the code under it moved. A stale
  entry is worse than a missing one — a missing entry gets re-derived from the
  code, a stale one gets trusted.
  - **Delivered — provenance (`verified=`).** All 56 anchors carry
    `verified=prod:<date>` / `local:<date>` / `unrecorded[:<date>]`, validated by
    `--check`. The honest count is **5 prod, 4 local, 47 unrecorded**: only nine
    entries actually state where they were checked (PAYURL-01, GHN-ADDR-01,
    GHN-MSG-01, RESET-TTL-01, MAIL-BOUNCE-01 on prod; P0-03, QUERY-ARRAY-01,
    SHAPE-01, ORD-CRON-01 locally). The other 47 fall back to the date in their
    own heading. Labelling them `local` would have been a fabrication and would
    have destroyed the only thing the field is for. Two judgement calls:
    MAIL-BOUNCE-01 counts as prod (the entry measures a real prod latency),
    ORD-CRON-01 as local (it says "live on prod since the 2026-08-15 deploy" but
    also "orders on DEV; prod count unknown" — the observation was on dev).
  - **Delivered — staleness (`files=` + `sha=`).** 53 of 56 entries name the
    file(s) that own the behaviour; `sha=` is a 12-hex digest over the sorted
    `path:blob` pairs, so the anchor stays one readable line and the script names
    the file that moved when it trips. Hashes come from `git hash-object` on the
    **working tree**, so an uncommitted edit trips the check before the push, not
    after. Three entries are deliberately untracked because they have no honest
    owner: PAYRET-LEGACY-01 (historical rows, not code), SHAPE-01 (a
    cross-cutting rule enforced in `conventions.md`), VOUCHER-SHOP-01 (residuals
    spread across the whole voucher surface).
  - **Delivered — tooling.** `kb-hint.mjs` gains `--stale` (report) and
    `--rebaseline [id...]` (re-stamp after re-reading). `check:conventions` runs
    `--check` (hard fail) then `--stale` (**warn only, always exit 0**). Warn-only
    is the design, not a shortcut: an owning file holds a hundred unrelated
    lines, so most changes do not invalidate the entry, and a gate that cries
    wolf gets bypassed. Both branches were verified end-to-end — a modified
    `health.service.ts` and a renamed one each flagged READY-01 (the rename
    reported distinctly as `MISSING`), and the file was restored clean.
  - **Delivered — staleness reaches the agent, not just CI.** `check:conventions`
    only warns when someone runs it; the agent that most needs the warning is the
    one about to trust the entry. So stage 0 carries it too: the hook hashes
    **only the anchors that matched the prompt** (≤6 entries, ~12 paths, 3s
    timeout, any failure degrades to "nothing is stale" rather than costing the
    user their prompt) and marks a drifted hit `- <ID> [STALE] — <summary>`,
    followed by three lines telling the agent to read the code first and treat
    the entry as a claim to check. Measured cost: 95ms no match, 117ms one hit,
    121ms six hits — ~25ms, against a 10s hook timeout. Verified end-to-end by
    modifying `health.service.ts` and confirming `READY-01 [STALE]` in the
    injected block, then restoring the file.
  - **Residual.** A file like `apps/orders/src/orders.service.ts` owns six
    entries, so touching it warns on all six — expected, and the reason for
    warn-only. `--rebaseline` is an honour-system assertion that you re-read the
    entry; running it to silence the warning defeats the mechanism. `verified=`
    records where a behaviour was *observed*, never how confident anyone is.

- **CTX-ANCHOR-01 — per-entry anchors + a prompt-matching hook made stage 1
  automatic (2026-09-16). Docs/tooling only, release class A.**
  CTX-ROUTE-01 made `known-behaviors.md` reachable, but reaching it still
  depended on the agent reading a 51-term keyword row and matching it by hand
  against a prose index. That is exactly the step an agent skips when it is in
  a hurry. Two concrete defects were left behind: six of the 56 entries had **no
  id at all** in their heading (`paymentUrl` asymmetry, legacy return URLs,
  optimistic locking, array query params, free-text GHN address, product PATCH
  `null`), so the "grep the id" instruction had nothing to grep — and
  `PATCH /api/products/:id` heads two different entries, so grepping the prose
  returns both.
  - **Delivered.**
    - The six id-less entries were named: PAYURL-01, PAYRET-LEGACY-01,
      PATCH-LOCK-01, QUERY-ARRAY-01, GHN-ADDR-01 (the id already existed in the
      body text — only the heading lacked it), PATCH-NULL-01. All six added to
      the `snapshot.md` index. No code references any id, so renaming was free.
    - All 56 entries carry a machine-readable anchor directly under the heading:
      `<!-- kb: id=X; aka=Y,Z; keys=a,b,c; summary=one sentence -->`. Colocated
      on purpose — a sidecar index drifts, and whoever edits the entry sees the
      anchor. `aka` carries sub-ids (SOCIAL-502-ROLLOUT → SOCIAL-502,
      BATCH-STATUS-01 → BATCH-FAIL-01, RET-NUM-01 → ORDER-SHAPE-01,
      GHN-WARD-01 → GHN-MSG-01) so grepping a sub-id finds the parent.
    - `.claude/hooks/kb-hint.mjs` runs as a `UserPromptSubmit` hook: it scores
      the prompt against every anchor (id hit = 10, multi-word key = 3, bare
      word = 1 on a word boundary) and injects the top 6 as ids + one-line
      summaries only — never entry bodies, so stage 2 stays the agent's call.
      A prompt that matches nothing injects nothing.
    - The same file has a `--check` mode wired into `npm run check:conventions`:
      it fails if a heading has no anchor, an anchor has no id/keys/summary, an
      id is duplicated, an anchor does not match its own heading, or an id is
      missing from the `snapshot.md` index. It found all six missing index
      entries on first run — the mechanism now enforces itself instead of
      relying on an agent remembering three steps.
  - **Residual.** Matching is lexical, so a prompt phrased entirely in
    Vietnamese with no English technical term still matches nothing; keys carry
    the English terms that actually appear in prompts. Codex does not run
    Claude Code hooks, so `AGENTS.md` tells it to do stage 1 by hand.

- **CTX-ROUTE-01 — `known-behaviors.md` was effectively unreachable; routing
  fixed and made two-stage (2026-09-16). Docs/tooling only, release class A.**
  The auto-context table routed to `known-behaviors.md` on six keywords
  (`known issue, residual behavior, 409 version, skuList, paymentUrl,
  compensation`) while its 56 entries cover GHN, vouchers, mail, reset, search,
  roles, crons, chat, uploads and more. None of those words were triggers, so
  ~15k words of decided behaviour almost never loaded and an agent would
  re-derive — or contradict — a shipped decision. Worse, `ETA` routed to
  `planned-work.md`, which contains no ETA content at all (only a stale
  self-reference in its own keyword line), instead of GHN-ETA-01.
  - **Delivered.** Trigger row widened to 51 domain terms, biased toward recall;
    `ETA` moved off `planned-work.md`. Because a broad row would otherwise pull
    15k words into a task that merely says "inventory", the row is now paired
    with an explicit **two-stage** rule: stage 1 matches the task against the
    "Known Issues — index only" section of `snapshot.md` (already auto-loaded,
    free); stage 2 opens `known-behaviors.md` and greps only the matching id.
    Mirrored into **both** entry points — `.claude/CLAUDE.md` and `AGENTS.md`.
  - **The index had to be repaired for stage 1 to work.** A script check found
    only 36 of 50 entry ids present in the snapshot index — the documented
    mechanism would have silently missed 28% of entries. Added the 14 absent
    ids (BUG-A/B/D, GHN-CREATE-01, SOCIAL-AUTHOR-01, SOCIAL-502,
    RETURN-STOCK-01, NOTIF-LIFECYCLE-01, INV-CONTRACT-01, ORDER-SHAPE-01,
    OVERFETCH-01, MEDIA-ORPHAN-01, UPLOAD-SIZE-01, CHAT-ROOM-01), including a
    new **Social / chat / media** line the index never had. `snapshot.md` grew
    1327 → 1547 words; that is the price of an index that does not lie.
  - **Verified mechanically**, not by eye: a throwaway node script asserts every
    `## ` heading matches ≥1 trigger keyword and every id appears in the
    snapshot. Final state 56/56 keyword coverage, 50/50 ids indexed.
  - **Debt.** Six entries carry no id at all (`paymentUrl` asymmetry, legacy
    payment return URLs, concurrent product PATCH, array query params, GHN
    free-text address, the six `null`-cleared columns). They are reachable by
    prose in stage 1 but cannot be grepped by id in stage 2. Assign ids when one
    is next touched.
  - **Context.** Came out of evaluating whether to adopt `Graphify-Labs/graphify`
    (code→knowledge-graph skill). Declined — NestJS decorator dispatch is the
    weakest case for an AST call graph, its PreToolUse hooks fight this repo's
    own auto-context routing, and the recommended "commit `graphify-out/`"
    workflow collides with the never-commit-prod-DNS rule. What was worth
    stealing was the *idea* of provenance-tagged, incrementally-validated
    context — of which this is step 1.

- **ROLE-ADMIN-01 (follow-up) — `GET /api/user/me` now tells the client which
  role its TOKEN carries (2026-09-16). No migration, no new endpoint, release
  class B.**
  Shipping `PATCH /api/user/:id/role` left one window the FE could not close by
  itself, and the FE opened a `backend-handoff.md` entry with the measurement:
  `ProtectedRoute`/`useRole` gate on `GET /api/user/me`, whose `role` comes from
  the **DB** and is therefore fresh the instant an admin changes it — while every
  guard keeps enforcing the role baked into the still-live **JWT**. A user
  promoted to `shop` who has not logged in again was let into `/sell`, shown the
  full seller UI, allowed to fill the form, and only then hit a 403 on submit.
  The FE could not detect it: the cookie is httpOnly, so nothing the client can
  read reflects the token's role.
  - **Delivered.** `GET /api/user/me` gained two additive fields:
    `tokenRole: string` (the role in the presented JWT — what guards enforce)
    and `isRoleStale: boolean` (`role.name !== tokenRole`). The controller
    forwards `req.user.role`, which `JwtAuthGuard` already decodes off the
    token, so the comparison costs **no extra query and no extra TCP call** —
    the existing `GET_ME` round trip is untouched. ~25 lines in
    `apps/gateway/src/user/{user.controller.ts,user.service.ts}`.
  - **Why a signal and not session revocation.** The FE offered both; the signal
    is class B (old clients ignore the keys and behave exactly as today) while
    real revocation is class C and needs a token blacklist/version that does not
    exist — the same gap CHG-PW-01 documents. Building one for this was not
    worth it; if it is ever wanted, it fixes both items at once and is new work.
  - **Verified at runtime on all four directions** (throwaway `roleprobe0915`,
    restored to `user` afterwards): fresh token ⇒ `isRoleStale:false`; promotion
    on the SAME cookie ⇒ `role.name:"shop"` + `tokenRole:"user"` +
    `isRoleStale:true`, and `POST /api/products` on that cookie still **403** —
    proving `tokenRole` predicts the guard where `role.name` does not; re-login
    ⇒ `tokenRole:"shop"` + `isRoleStale:false`; demotion on the live `shop`
    cookie ⇒ `isRoleStale:true`, the over-privileged direction that matters for
    security. Plus 5 unit tests in `user-role-staleness.service.spec.ts`
    covering the branches curl cannot reach (absent/unreadable DB role reports
    `false`, never `true` — an unexpected shape must not log a user out).
    Suite: 43 files / 449 tests green (was 42/444).
  - **Residual, recorded in `known-behaviors.md` → ROLE-ADMIN-01:** nothing is
    revoked. A client that ignores the fields is as stale as before, and the
    login response deliberately does NOT carry the pair (the token is minted in
    that same call, so drift is impossible there).

- **NAME-TRIM-01 — a whitespace-only name/username is rejected instead of
  stored (2026-09-15). No migration, no new endpoint, release class B.**
  FE reported that `PATCH /api/user/:id` accepted `{ name: "   " }` with a
  `200` and handed it straight back on the next `GET /user/me`:
  `@MinLength(1)` measures the raw string, and `"   "` is length 3. The account
  then had a stored display name that rendered as nothing in every label in the
  app.
  - **Delivered.** `@Transform(({value}) => value.trim())` on
    `UpdateUserGatewayDto.name` in `apps/gateway/src/user/dto/user.dto.ts`. The
    transform runs in `plainToInstance`, i.e. **before** validation, so the
    length check sees the trimmed value: `"   "` collapses to `""` and is a
    `400`, while a padded-but-real `" Quang "` is persisted as `"Quang"`.
    Matches the inline idiom already used by `SearchUsersQueryDto` 20 lines up
    in the same file (3 such copies already existed; no shared helper in
    `libs/`, so no new abstraction was introduced for a 4th).
  - **The change-impact review found a second, worse hole that nobody had
    reported — and it is the real value of this task.** The gateway's
    `RegisterUserDto.username` carried only `@IsString()`, so
    `POST /api/user/register` with `username: "   "` returned **`201` and
    created the account** (proven at runtime, not inferred:
    `usr_p4wMRyPlPJkXY17b`). `username` is the label the entire app falls back
    to when the display name is null — the thing ENRICH-BATCH-01 and
    AUTHOR-NAME-01 both describe as "the label that cannot come back blank".
    That guarantee held only for `NULL`, never for whitespace. Unlike the
    reported bug, **the FE could not mitigate this one**, because the fallback
    itself was the blank value. Same fix, plus `@IsNotEmpty()`; trimming also
    stops `" john "` from being a row that is UNIQUE against `john` yet renders
    identically to it.
  - **Why the microservice DTOs were deliberately not touched.**
    `apps/user/src/dto/{update-user,register-user}.dto.ts` carry the same
    decorators, but that service's `ValidationPipe` is commented out
    (`apps/user/src/main.ts:25`), so those decorators never execute. The
    gateway DTO is the only gate that actually runs; "fixing" the microservice
    copy would have been dead code that reads like protection.
  - **Scope held deliberately.** `password` is NOT trimmed — spaces can be part
    of a real secret and trimming one silently changes the credential. `email`
    needed nothing (`@IsEmail()` already rejects a padded address). `null`
    remains the documented way to clear the display name (nullable column,
    SHAPE-01 rule 3) — only blank *strings* became a 400. Login still does not
    trim, so the pre-fix probe account stays reachable.
  - **Verified at runtime on the live stack, both directions.**
    `{"name":"   "}` → `400` (was `200`) · `{"name":"\t\n  "}` → `400` ·
    padded `"  Quang Trường  "` → `200` stored `"Quang Trường"` with the
    multibyte bytes intact (`c6b0 e1bb9d`) · `{"name":null}` → `200`, still
    clears · register `"   "` → `400` (was `201`). One trap worth recording:
    the first padded test *looked* like an encoding bug (`"Quang Tru?ng"`,
    hex `3f`) — it was Git Bash mangling the `-d` argument, disproven by
    re-sending the same payload as UTF-8 bytes from a file. Not a backend
    defect.
  - **Pinned by 14 new cases** in `apps/gateway/src/user/dto/user.dto.spec.ts`
    (following the existing `update-product.dto.spec.ts` pattern), covering
    blank/padded/clean/null/non-string for both DTOs. Full suite **42 suites /
    444 tests** green; `tsc --noEmit`, eslint and `check:conventions`
    (348 files / 3 invariants) clean.
  - **Release class B, with the reasoning stated rather than assumed.** The
    rulebook calls "200 → 4xx" class C, but the tie-breaker is whether a user
    sees something wrong between the two deploys. For `name`: no — FE already
    shipped `z.string().trim().min(1)` on the only screen that writes it
    (verified in `frontend/src/features/user/profileForm.ts`), so the shipped
    FE cannot produce the rejected input. For `username`: the FE register
    schema is `z.string().min(1)` **without** `.trim()`, so it *can* send
    `"   "` — but the response changes from "silently broken account" to a
    validation error on input that was never valid. No legitimate flow breaks.
    FE was asked to mirror `.trim()` so the error shows inline instead of
    costing a round-trip.
  - **Residual behaviour:** `known-behaviors.md` → NAME-TRIM-01. The
    AUTHOR-NAME-01 bullet asserting that the PATCH "accepts and persists"
    `"   "` was corrected there — it is now false. The read-side normalization
    in `fetchAuthorMap` stays, because it is what covers rows written before
    this fix.
  - **Known gap, left open honestly:** the probe account could not be deleted —
    there is no delete-user endpoint and no MySQL credentials on this machine
    (`api/.env` does not exist; the running services hold their own env). It
    was neutralised by giving it a renderable `name` and is documented in
    `../.agent-local/test-accounts.md`. It is dev-DB only; the probe was never
    run against prod.

- **ROLE-ADMIN-01 — an admin can change a user's role over HTTP (2026-09-15).
  New endpoint, no migration, release class B.** Until now `users.role_id` had
  exactly one write path: `register`, which hardcodes `user`. Every shop and
  admin account on dev and prod was made with a hand-written `UPDATE` against
  Aiven MySQL — a seller onboarding step that could not be done from any UI.
  - **Delivered.** `PATCH /api/user/:id/role`, `@Roles("admin")`, body
    `{ role: "user" | "shop" | "admin" | "logistics_operator" |
    "shipping_manager" }`, returns the updated user in the usual
    `exposeUser` shape (`role: { id, name }`, no password). New TCP pattern
    `user.update_role` → `UserService.updateUserRole`.
  - **Two layers of validation on purpose.** The gateway DTO `@IsIn` keys off
    `ASSIGNABLE_USER_ROLES` (`apps/gateway/src/user/user.types.ts`), typed
    against the existing `UserRole["rol_name"]` union so an invented name fails
    to compile; the user service then still requires the `roles` row to exist
    with `rol_status = 'active'`. The enum is the spelling check, the table is
    the source of truth.
  - **An admin cannot change its own role** (400). A one-admin platform that
    demotes itself is locked out with no API to get back. Changing *another*
    admin is allowed.
  - **The catch, documented in `known-behaviors.md` → ROLE-ADMIN-01:** the JWT
    is stateless and carries `role` + `grants` from login, so the change only
    lands on the target's NEXT login. Proven, not assumed — a demoted account's
    live cookie still answered 200 on `GET /api/products/shop/stats`. The FE
    must force a re-login after a role change.
  - **Self-tested against the running stack** (9 legs): promote user→shop 200;
    the promoted account then logged in and got a real `shop` JWT that passed
    the `shop`-gated `GET /api/products/shop/stats`; `shipping_manager` 200
    (proves all five seeded roles resolve, not just `shop`); demote back 200;
    unknown role 400 listing the five; `role: null` 400; self-change 400;
    non-admin caller 403; anonymous 401; unknown `usr_...` 404. Dev data was
    left as found — the test account is back on `user`.

- **AUTHOR-NAME-01 — the social author embed now carries the display name
  (2026-09-15). One field, one construction site, no migration, release class
  B.** Picked by `/sweep AUTHOR-NAME-01` from `backend-handoff.md` §Open: the
  post/comment/reply `author` embed was `{ id, username, avatar }`, so the feed
  printed `username` even for an account with a display name set — while
  `GET /api/user/:id` returned that same user's `name` happily. The FE had
  already typed `name` and already rendered `author.name ?? author.username`;
  it had **no** mitigation, because the only client-side fix would have been an
  N+1 `/user/:id` per author on the homepage.
  - **Delivered.** `name: string | null` added to the `author` embed. The whole
    change is one line in `fetchAuthorMap`
    (`apps/gateway/src/social/social.service.ts:68`) plus the `UserInfo` /
    `UserInfoTcp` types — that helper is the single construction site for the
    embed, so all 10 call sites (post list, user posts, single post, paginated
    comments, reply tree, created comment, created reply, followers, following,
    feed, admin reports incl. the `reporter` hydration) gained the field at once.
  - **No user-service change was needed** — `getUsersByIds` already selected
    `name`; the gateway was the only thing dropping it. The FE's question about
    `apps/user/src/user.controller.ts:50` is answered: nothing to do there.
  - **Blank display names are normalized to `null`.** `UpdateUserGatewayDto.name`
    has `@MinLength(1)` and no trim, so `PATCH /api/user/:id` with `"   "` is
    accepted and persisted — verified against the running stack, not reasoned
    about. The FE falls back with `??`, which does not fire on `""`, so an
    unnormalized blank would have rendered an empty author label. This is the
    only non-obvious line in the diff and it is pinned by a test.
  - **The key collides with `product.user.name`, which carries the USERNAME**
    (ENRICH-BATCH-01). Both meanings are now written down in the `UserInfo`
    doc comment and in `known-behaviors.md` → AUTHOR-NAME-01, so nobody
    "aligns" the two embeds later. The notification `actor` embed
    (OVERFETCH-01) deliberately keeps no `name`.
  - **Verified at runtime** on every leg, not just the one the FE reported:
    `GET /api/social/posts` (15/15 posts, `"API Test User"` vs `null` both
    present), a created comment, a created reply incl. its embedded `parent`,
    the nested reply tree, the single post, user posts, followers, following,
    the following-feed, and admin reports (`post.author` + each `reports[].reporter`).
    The blank-name path was exercised end-to-end by PATCHing `"   "` onto a test
    account, confirming the embed answered `null`, then restoring the column.
    `tsc --noEmit`, eslint, `check:conventions` (348 files, 3 invariants) and the
    full unit suite (41 suites / **430** tests, +1 for the blank-name case) green.
  - **Change-impact review:** `UserInfo` has exactly one construction site, so no
    second code path can emit an embed missing the key; nothing caches the author
    embed (the social Redis usage is like-counts and liked-flags only), so no
    stale shape can be served; every other `username:` literal in the gateway
    belongs to a different, untouched embed type.
  - FE contract recorded in `../.agent-local/frontend-handoff.md` (storefront).

- **SEARCH-01 — the header search box can finally find posts and sellers
  server-side (2026-09-15). One new optional query param, one new endpoint, no
  migration, release class B.** Picked by `/sweep SEARCH-01` from
  `backend-handoff.md` §Open: the FE placeholder promised *"sản phẩm, bài viết,
  seller"* but only products were really searchable. The FE was pulling the 50
  newest posts + the top 20 featured sellers and filtering them client-side, so
  anything older than 50 feed rows or outside the top-20 pool was unfindable.
  - **Delivered.** `GET /api/social/posts?search=<q>` — an optional
    `MaxLength(100)`, trimmed filter on `content`, keeping the existing
    `PaginatedResponse<Post>` shape and the `author` embed (verified: the embed
    survives the filter and still labels with `username`).
    `GET /api/user/search?q=<q>&limit=5` — new, `JwtAuthGuard` + `@RateLimit(60/60s)`,
    matches `username` OR the display `name` on active accounts, returns
    `{ id, username, name, avatar }[]` with `usr_...` public ids.
  - **Accent-insensitivity cost zero application code.** Probing the live Aiven
    schema showed `posts.content`, `users.username` and `users.name` are all
    `utf8mb4_0900_ai_ci`, so `LIKE '%ban phim%'` already matches `bàn phím` —
    the same property the product search has always leaned on. A normalized
    shadow column or a `CONVERT(... USING ascii)` expression would have been a
    migration and an index-killer for a match the DB already does. The
    dependency (and what breaks it) is now written down as SEARCH-01 in
    `known-behaviors.md`.
  - **Class B, deliberately.** A blank `?search=` normalizes to `null` at the
    gateway, so the pre-existing FE call to the post feed is byte-identical in
    behaviour; the user route is brand new. Nothing to hold at the release gate.
  - **Route ordering is the landmine.** `@Get("search")` sits above `@Get(":id")`
    in the user controller with a comment saying why — below it, `search` parses
    as a public id and 400s.
  - **Verified at runtime**, both endpoints: accent round-trip in both
    directions (`ban phim` ⇄ `bàn phím`, `quang` → `Quảng` after a UTF-8-safe
    display-name PATCH that was rolled back afterwards), zero-match → `[]` /
    `total: 0` rather than an error, `%` wildcard → all rows not a 500, blank
    `search` → full feed, blank `q` → 400, `limit=21` → 400, unauthenticated →
    401. `tsc --noEmit`, eslint, `check:conventions` (348 files, 3 invariants)
    and the full unit suite (41 suites / 429 tests) all green.
  - FE contract recorded in `../.agent-local/frontend-handoff.md` (storefront),
    including the four client-side workarounds it can now delete.

- **GHN-FAIL-NTF-02 — a cancelled order no longer tells its buyer the carrier
  will redeliver (2026-09-14). One guard in `orders`, no contract change, no
  migration, release class A.** Found by `/sweep` with both work sources empty:
  `snapshot.md` §Active Tasks had nothing mid-implementation and
  `backend-handoff.md` §Open had no actionable item, so the sweep audited the
  least-reviewed surface instead — the 7 commits that are committed but still
  unpushed. The bug was in GHN-FAIL-NTF-01, shipped three days earlier and not
  yet on prod.
  - **The defect.** `notifyFirstDeliveryFailure` was called from the
    `!mappedStatus` branch of `applyGhnStatus`, which `return`s **above** both
    the CANCELED/COMPLETED terminal guard and the `statusRank` staleness check.
    Every *mapped* status is protected by one of those two; the new notification
    was protected by neither, so it was the single code path in the method that
    would act on a finished order.
  - **Reachable, and by a route this repo already documents.** The buyer-cancel
    path gives up after two failed GHN cancels, leaving a canceled order with a
    live waybill (a standing known behaviour). The shipper then attempts a real
    delivery, it fails, GHN sends a real `delivery_fail` — and the buyer got
    *"đơn vị vận chuyển sẽ giao lại trong thời gian tới"* about an order they had
    already cancelled. Dedupe could not save it: the ledger only suppresses a
    *repeat* attempt.
  - **Fix**: `NO_REDELIVERY_STATUSES` = CANCELED / COMPLETED / REFUNDED, checked
    before the ledger read. REFUNDED was added on review — it is terminal in the
    same way and reachable by the same stale-waybill route, and unlike the mapped
    path it had no `statusRank` protection to fall back on. RETURN_REQUESTED is
    deliberately left notifiable: `requestReturn` accepts DELIVERING, so the goods
    can still be on the truck and a redelivery is still the truth. A test pins
    that exclusion so it is not "tidied" into the set later.
  - **Silence is the only effect** — the caller still writes the
    `shipping_history` row, so the GHN console timeline keeps every attempt.
  - **Verified in both directions, at runtime, against real rows** — not just by
    unit test. Canceled order `ord_H5qkNUfVa7RKa8xQ` (waybill `L8DFEN`, **zero**
    prior `delivery_fail` rows, so the old code *would* have notified):
    `demo-status delivery_fail` → `201`, notification count for its buyer stayed
    **2**, history row written. Live order `ord_516ac8d6816611f1` (processing):
    same call → notification count **2 → 3**, proving the happy path is intact.
    Re-run on a second fresh canceled order (`ord_516a8081816611f1`, buyer 21)
    after the REFUNDED widening: still zero notifications for that buyer, history
    row present.
  - **Regression tests proven to fail without the fix** (guard stubbed to
    `if (false)` → both cases red, restored → green). 4 new tests: CANCELED /
    COMPLETED / REFUNDED stay silent but still record, RETURN_REQUESTED still
    notifies. Suite **41 files / 429 tests** (was 427), `tsc --noEmit` clean,
    eslint clean, `check:conventions` OK.
  - **Ships inside the same unpushed batch as GHN-FAIL-NTF-01**, so the narrowed
    rule is the only one that ever reaches prod — no FE-visible change, no
    release-gate hold.

- **E2E-SCAFFOLD-01 — deleted 14 dead test files, and caught a red CI that the
  unpushed ENRICH-BATCH-01 commit would have shipped (2026-09-11). No runtime
  code touched, no migration, release class A.** Picked up from `snapshot.md`
  §"Worth a decision": the 7 `apps/*/test/app.e2e-spec.ts` files were identical
  `nest generate app` boilerplate asserting `GET / → "Hello World!"`.
  - **Confirmed dead three ways before deleting**, rather than trusting the note:
    `grep -rn "Hello World" apps/ libs/` matches **only the 7 scaffolds** — no
    service anywhere implements that route, so every one of them would fail the
    moment it ran; the root jest `testRegex` is `.*\.spec\.ts$`, which requires a
    literal dot and therefore never matches `-spec.ts`; and there is **no
    `test:e2e` script** in `package.json` and no CI step that would use one
    (`ci.yml:151` runs plain `npm test`). The 7 `jest-e2e.json` files beside them
    were byte-identical (same md5) and referenced by nothing, so they went too —
    14 files, −245 lines. Only 7 of the 10 services even had the directory, which
    is itself the tell that these were scaffolding nobody ever revisited.
  - **Deleted rather than made real.** A genuine TCP e2e needs live
    Redis/RabbitMQ/Aiven in CI, which collides with the free-tier-only
    constraint; the honest state is 41 unit suites and no e2e, not a suite that
    claims coverage it never executes. The remaining gap is recorded in
    `snapshot.md` so deleting these does not erase the question.
  - **The find that mattered was incidental.** Running the full suite over the
    working tree turned up `product-ownership.service.spec.ts:130` still
    asserting `name: "Seller 20"` — the *old* `users.name` value. ENRICH-BATCH-01
    (commit `778a3b8`, unpushed at the time) corrected `product.service.spec.ts` but
    missed this sibling spec, whose mock deliberately sets `username: "seller20"`
    *and* `name: "Seller 20"` so the two are distinguishable. The single-product
    assertion at `:91` had already been updated; only the batch one was stale.
    **`npm test` on `main` would have gone red on push.** Fixed to `"seller20"`,
    which makes the test assert the batch/detail parity that ENRICH-BATCH-01 is
    actually about.
  - **Left deliberately:** `supertest` and `@types/supertest` are now unreferenced
    devDependencies. Removing them is lockfile churn for no CI benefit — the
    dependency step is `npm audit`, not an unused-dependency check — and they
    would be needed again by any future HTTP-level e2e.
  - **Verified:** `tsc --noEmit` 0 · `lint:check` 0 · `check:conventions` OK
    (348 files, 3 invariants) · `npx jest` **41 suites / 425 tests green** (was
    40 passed / 1 failed before the spec fix) · `npm run build` all 10 services.
    No endpoint changed, so there was nothing to self-test over HTTP.

- **ENRICH-BATCH-01 — the list/batch product read named a seller `null` that the
  per-id read named correctly (2026-09-11). One source line. No migration,
  release class B.** Reported by the FE from prod: for the *same* product and
  the *same* seller, `GET /api/products/:id` answered
  `user: { id: "usr_xU2Q7pGhhFpduGWz", name: "shop1", … }` while
  `POST /api/products/with-inventory/multiple` answered `name: null`. The id
  resolved on both paths, so it was never a lookup failure.
  - **Root cause is one word.** The gateway has two seller-enrichment paths.
    `enrichProductWithUserInfo` (single product) built its embed from
    `user.username`; `enrichProductsWithUserInfo` (list/batch) built its user map
    from `user.name`. `GET_USERS_BY_IDS` selects **both** columns, so the wrong
    one was silently available and nothing ever failed loudly —
    `apps/user/src/entity/user.entity.ts` has `username!: string` (NOT NULL,
    unique) but `name!: string | null`, and `name` is simply unset on any account
    that never filled in a display name. Fix: `name: user.username` in
    `apps/gateway/src/product/product.service.ts`. `username` is also what every
    other user embed in the gateway exposes (social, notification), so the two
    product paths now agree with each other *and* with the house convention.
  - **The batch endpoint was the smallest of four affected routes.** The FE could
    only measure the one it calls, but that single line feeds all three call
    sites of `enrichProductsWithUserInfo`: `GET /api/products` (+ shop lists) via
    `fetchProductsPage`, `GET /api/products/with-inventory/all`, the batch
    endpoint, and the wishlist envelope. Measured on the dev DB: **13 of 17 users
    have `name IS NULL`** — ~76% of sellers were being labelled `null` on every
    list read.
  - **It also violated the gateway's own declared type.** `product.types.ts`
    declares the embed as `user?: { id: string; name: string; avatar?: string }` —
    `name` non-nullable. Nothing needed re-typing; runtime now matches the
    contract that was already written down.
  - **The existing unit test encoded the bug** — it asserted `name: "Shop A"`,
    i.e. the value of `user.name`, so it would have stayed green forever.
    Corrected to `"shopa"` (the mock's `username`) and joined by a regression
    test for the case that actually broke on prod: a seller with `name: null`
    and `username: "shop1"` must come back named `"shop1"`.
  - **Verified with a before/after reproduction, not just a passing call.** The
    first curls were non-discriminating (the sampled sellers could have had
    `name === username`), so the DB was queried directly to prove
    `name IS NULL` for `test1` / `testadmin`, and the one line was temporarily
    reverted to reproduce `name: null` on the live gateway before restoring it.
    Post-fix: batch vs detail agree on every field of the seller embed for three
    products (one per seller); `with-inventory/all?limit=100` → 27 rows, no row
    with `user.name === null`; authed wishlist → 200 with real names (test state
    restored, DELETE → 204). `tsc --noEmit` clean, eslint clean, 18/18 jest
    tests in `product.service.spec.ts`.
  - **Left alone on purpose:** `GET /api/user/featured-sellers` spreads the whole
    user row through `exposeUser`, so it returns `username` **and** a possibly
    `null` `name`. That is not the same defect — no field there is declared
    non-null and the non-null label is present in the same object — so it stays
    untouched rather than becoming a drive-by change.
- **GHN-FAIL-NTF-01 — a failed delivery attempt now tells the buyer, exactly
  once (2026-09-11). No migration, no contract change to an existing shape,
  release class B.** Left open by GHN-FAIL-01 (2026-08-16): `delivery_fail`
  moved no local status and notified nobody, so a buyer whose parcel was missed
  learned about it only if they opened the order and read the GHN badge — and
  the one thing they can act on (wrong address, nobody home, unreachable phone)
  is time-boxed to GHN's retries before the return family cancels the order.
  - **Scope stayed at one status.** Of the ten
    `GHN_STATUSES_WITHOUT_LOCAL_STATUS`, only `delivery_fail` is actionable by
    the buyer. The in-transit legs are GHN-internal noise;
    `exception`/`damage`/`lost` need a human decision first — telling a buyer
    their parcel is lost before anyone has decided the remedy is worse than
    silence. Pinned as `GHN_DELIVERY_FAIL_STATUS` in
    `libs/constant/shipping.constant.ts` next to the set it is a member of.
  - **The hard part was idempotency, and the fix needed no new storage.**
    `applyGhnStatus` returns `changed:false` for this status, so unlike every
    other order notification there is no transition to hang dedupe on, while GHN
    retries ~3×, webhooks redeliver, and three entry points (webhook / manual
    sync / demo-status) all funnel through the same function. Emitting naively
    would have produced 3–5 identical lines per order. `shipping_history` is
    already written on that path, so it doubles as the ledger: one
    `exist({orderId, ghnStatus:'delivery_fail'})` **before** the caller writes
    its own row means "no row yet" == "first attempt". No Redis, no column, no
    migration. Rows written before this shipped count too, so an order that
    already missed an attempt is never notified retroactively.
  - **Its own event, not `order.status_changed`.**
    `EVENT.ORDER_DELIVERY_ATTEMPT_FAILED_EVENT` (`order.delivery_attempt_failed`)
    on the existing `order.fanout` exchange — fanout, so no binding change, and
    inventory/payments/rewards discard it for want of a matching
    `@EventPattern`. Reusing `order.status_changed` would have meant a payload
    whose `status`/`previousStatus` mean `OrderStatus` carrying something that
    is not a status.
  - **Buyer only, in-app only, no email, and no CTA** — the one point the design
    had left to a decision. `EMAILED_STATUSES` is milestones; mailing a
    retryable event generates "is my order broken?" tickets, and a seller cannot
    act on a missed attempt. No CTA because a buyer cannot self-serve an address
    fix once the waybill exists (`update_receiver` is admin/`shipping_manager`),
    so a button would dead-end or dump load on the shop. The notification
    carries the order's public id, so the FE deep-links exactly as it does for
    every other order notification. Wording reads as not-final by design:
    *"Đơn hàng #… giao chưa thành công, đơn vị vận chuyển sẽ giao lại trong thời
    gian tới"* — never a bare "thất bại".
  - **Verified on dev, all three legs.** Demo-status `delivery_fail` on an order
    with clean history → `201` and exactly one `order_delivery_attempt_failed`
    notification; the same call repeated → still exactly one; the real webhook
    (`POST /api/ghn/webhook`, header token) on a second order → notified, and
    its repeat → silent; an order carrying an August `delivery_fail` row →
    silent, proving pre-existing rows count. 424 unit tests pass, including four
    new ones (first attempt publishes with the right payload and query, a repeat
    publishes nothing, a rejecting ledger read neither throws nor publishes, and
    the status still does not move).
  - **The test-mock trap worth remembering:** the existing `delivery_fail` spec
    would have kept passing for the wrong reason — the `shippingHistoryRepository`
    mocks had no `exist`, so the new guard threw a TypeError straight into its
    own best-effort catch. Both mocks now stub it.
  - Residuals: `known-behaviors.md` → GHN-FAIL-NTF-01 (notably: two genuinely
    concurrent redeliveries can still double-notify — closing that needs the
    unique constraint this design avoided). FE entry written to
    `frontend-handoff.md` (storefront; the GHN console reads the timeline, which
    is unchanged).

- **GHN-ETA-01 — the delivery ETA GHN quotes is now stored on the order and
  returned on every read (2026-09-11). One additive migration, release class
  B.** The estimate existed all along and was thrown away: `POST
  /api/order/shipping-fee` showed it once at checkout, then
  `createShippingOrder` read `order_code` out of the create response and dropped
  the `expected_delivery_time` sitting beside it. A buyer reopening the order
  saw no date anywhere.
  - **Migration** `nodeA-20260911-001-add-expected-delivery-time-to-orders`:
    `orders.expected_delivery_time` DATETIME NULL, guarded by
    INFORMATION_SCHEMA, no backfill. Backfilling would mean one GHN call per
    historical order for a value nothing reads. **Not yet applied to prod** —
    tracked in `snapshot.md` Prod-owed and the ops-runtime ledger.
  - **Write path**: `createShippingOrder` now returns `GhnCreatedOrder
    {orderCode, expectedDeliveryTime}` instead of a bare string, and all four
    waybill call sites (COD create, multi-seller checkout,
    `handlePaymentCompleted`, `readyToShip`) route through one new private
    helper `createAndPersistWaybill`, which writes both values in the same
    `update` and mutates the in-memory order so a later `save` cannot clobber
    them. The pair had been written by hand at each site; centralizing it is
    what stops the ETA being forgotten at the fifth.
  - **Refresh path**: `syncAdminGhnOrder` refreshes from the detail it already
    fetched — free, no extra GHN call. The webhook deliberately does not
    refresh; its payload has no ETA and fetching one per status event would put
    a GHN call on every callback.
  - **The bug that only runtime found.** The first cut read
    `detail.expectedDeliveryTime` and was a silent no-op on every sync: GHN's
    two endpoints name the same value differently — `/shipping-order/create`
    answers `expected_delivery_time`, `/shipping-order/detail` leaves that field
    `null` and puts the identical timestamp in `leadtime`. tsc, eslint and the
    unit tests were all green over it, because both keys exist on the type.
    Fixed to `detail.expectedDeliveryTime ?? detail.leadtime` and pinned by a
    unit test.
  - **Edges closed**: GHN's "no ETA" is the zero date `0001-01-01T00:00:00Z`,
    below MySQL's DATETIME floor — normalized to `null` (as is anything
    unparseable or pre-2000) so a decorative field can never fail a waybill
    write. A refresh never blanks a stored value, and is wrapped in try/catch so
    it cannot fail the status sync it rode in on.
  - **Read path**: no gateway mapping change was needed — `exposeOrder` spreads
    the order and strips only `publicId`/`reservationKey`, so declaring
    `expectedDeliveryTime?: string | null` on `OrderResponse` was enough for
    `POST /api/order`, `GET /:publicId` and `GET /user/:userPublicId`. Nullable
    from its first release, per SHAPE-01 §2. The backend returns an **absolute
    timestamp**, never a duration — a computed "3 days" goes stale the moment it
    is serialized.
  - **Verified on dev**: `POST /api/order` (COD) → `201` with
    `ghnOrderCode: "L8WAXC"` + `expectedDeliveryTime:
    "2026-09-13T16:59:59.000Z"`; the field present on both single and list
    reads; a manual sync moved a pre-existing order from `null` to
    `"2026-09-09T16:59:59.000Z"` with its status untouched, and a repeat sync
    was a clean no-op (proving the read-back/compare leg). 113 unit tests pass,
    including two new ones for the leadtime fallback and the never-blank rule.
  - Residuals: `known-behaviors.md` → GHN-ETA-01. FE entry written to
    `frontend-handoff.md` (storefront; the GHN console already receives the live
    detail so it needs nothing).

- **MAIL-BOUNCE-01 — reset mail to fixture addresses stopped flooding the
  sender's inbox (2026-09-11). No migration, no contract change, release class
  A.** Reported as "sao có nhiều mail gửi forget password thế", with a
  screenshot showing a reset code sent to `chgpw_test@trybuy.com` followed by a
  Gmail "Quá trình gửi không hoàn tất — sẽ thử lại sau 45 giờ" bounce.
  - **The backend was not sending duplicates, and it was worth proving that
    before changing anything.** `forgotPassword` claims
    `user:pwreset:cooldown:<userId>` with `SET NX EX 60` before it generates a
    code, `CachedService.setNx` returns `"OK"`-or-false with no fail-open
    branch, the gateway's TCP leg has `timeout(WRITE)` and **no** `retry`
    operator, and `@RateLimit({ limit: 5, ttl: 60 })` sits in front. Ceiling:
    one mail per account per minute.
  - **The real multiplier was outside the process.** A relay does not reject an
    undeliverable recipient at `RCPT TO` — Gmail answers `250`, queues, fails
    asynchronously, and mails a bounce notice back to `SMTP_USER`, retrying for
    ~45h. `SMTP_USER` is the project owner's own Gmail, and most of
    `test-accounts.md` uses the `@trybuy.com` fixture domain, which has no
    mailbox. One dev reset request ⇒ a stream of delivery-failure mail.
  - **Fix**: `MailerService.sendMail()` now drops the message before opening the
    socket when the recipient's domain is on
    `DEFAULT_UNDELIVERABLE_MAIL_DOMAINS` (`trybuy.com` + the RFC 2606/6761
    reserved names), logging the body exactly like the existing no-SMTP
    fallback and returning `false`. It never throws, and both callers
    (`user.forgotPassword`, `notification.emailUser`) already ignored the
    return value inside a try/catch — so no status code, anywhere, moved.
    `MAIL_UNDELIVERABLE_DOMAINS` overrides the list (replaces, not extends);
    `""` disables the guard.
  - **Verified**: 9 new cases in `libs/common/src/mailer/mailer.service.spec.ts`
    (fixture domain, reserved domain, dot-suffix, mixed case, deliverable
    domain, no-`@` string, guard-off, override) — SMTP left unconfigured so no
    test opens a socket, and the branch is identified by the warn message
    because both branches return `false`. Full suite 418/418, `tsc --noEmit`
    clean, `check:conventions` 354 files OK, build clean. End-to-end on local:
    `POST /api/user/forgot-password` with `chgpw_test@trybuy.com` → the
    unchanged generic `201`, with the mail dropped.
  - Residual behaviour + the "REPLACES, not extends" trap: `known-behaviors.md`
    → MAIL-BOUNCE-01.

- **LINT-GATE-01 — the four housekeeping items that were quietly rotting the
  lint gate, all four fixed (2026-09-10). No migration, no FE-visible change,
  release class A.** Asked as "cần sửa gì không" → four items, all reaffirmed
  with "làm cả 4 đi". Each one was a check that *looked* green and was not.
  - **1. `/ready` could not fail.** It reported `rabbitmq: not_checked`, so
    readiness stayed green with the broker down — a probe that always says OK is
    not a probe. `health.service.ts` now runs a real AMQP connect, cached for
    `rabbitProbeTtlMs = 10_000` so a k8s/nginx poll cannot hammer the broker.
    Three landmines handled: the probe chains `closeQuietly` onto the **original**
    connect promise (chaining onto the cached one leaks a socket per waiter);
    `closeQuietly` attaches an `'error'` no-op **before** `close()` (amqplib emits
    on a half-dead connection and an unhandled `'error'` takes the process down);
    and `buildRabbitMqUrl()` returns `null` unless HOST/PORT/USER/PASS are all
    set, so a machine that genuinely has no broker reports `not_configured`
    rather than flapping. RabbitMQ is `required: false` — the gateway serves
    reads without it — so a broker outage now shows up in the body without
    turning `/ready` into a 503 and pulling the box out of rotation. The
    `not_checked` member is gone from the `HealthStatus` union, so the state
    cannot come back by accident. Verified: `rabbitmq: {required: false, status: "ok"}`.
  - **2. `npx eslint .` failed with 19 parsing errors.** Anyone running the bare
    command got what looked like a broken checkout: `dist/**` was being
    type-checked against the tsconfig that produced it, and the plain-JS tooling
    (`ecosystem.config.js`, the postman generators, `scripts/*.mjs`) is
    deliberately outside every tsconfig so the type-aware rules could not resolve
    it. Fixed in `eslint.config.mjs`: an `ignores` block for generated output, a
    `disableTypeChecked` block for `**/*.{js,mjs}` (they are real source and
    worth the syntactic rules — `no-console` off, they are CLI tools), and
    `sourceType: "commonjs"` for `ecosystem.config.js`, which pm2 `require()`s.
  - **3. Three dead DTOs deleted** —
    `apps/gateway/src/inventory/dto/stock-operations.dto.ts`, zero importers.
  - **4. The 142 `explicit-function-return-type` + 7 `no-unsafe-argument`
    warnings are gone, and both rules are now `error`.** This is the item worth
    reading about, below.
  - **How 142 sites were swept without hand-editing 44 files.** A throwaway
    codemod over the TypeScript compiler API: for each site eslint reports, ask
    `checker.getReturnTypeOfSignature` what tsc already infers and write that
    down. Two things made it actually work. First, eslint anchors the rule
    somewhere between the first non-decorator modifier and the method name, and
    `ts.getTokenPosOfNode` lands on neither for a decorated method — matching a
    *set* of candidate lines instead of guessing one took it from 14 to 75
    resolvable sites. Second, the checker prints cross-file types as
    `import("C:/…/product.entity").Product`; a resolver that turns those back
    into a module specifier (`@app/common` for aliased libs, a bare package name
    under `node_modules/`, a relative path otherwise — and `null`, i.e. leave it
    alone, for anything that would need a banned `../../../` import) and merges
    the name into the file's existing import block took it to 139. The codemod
    **refuses to guess**: >120 chars of type text, or one identifier it cannot
    resolve, and it reports the site instead of mangling it. 3 of 142 needed
    hands.
  - **What the sweep flushed out — the reason this was worth doing.** Writing a
    return type down forces you to look at it:
    - The 6 `apps/*/src/filters/rpc-exception.filter.ts` overrides infer Nest's
      own `Observable<any>` — a `no-explicit-any` **error** the moment it is
      written explicitly. Now `Observable<unknown>` (method bivariance keeps the
      override legal).
    - `orders.service.previewVoucher` and `orders.controller.handleValidateVoucher`
      were about to get the same 5-field inline shape twice, which is how two
      copies of a contract start drifting. Extracted as `VoucherPreview` in
      `apps/orders/src/orders.types.ts`.
    - `product.service.enrichInventoryData` was the one genuinely interesting
      inference (an intersection adding `totalStock` / `isLowStock` /
      `stockStatus` / `lastUpdated`); written by hand and then checked against a
      live response field-for-field rather than trusted.
  - **Both rules promoted to `error`**, and `conventions.md`'s table row rewritten
    accordingly — a warn with a 142-item backlog is a rule nobody has to fix,
    which is how it became a 142-item backlog. `no-unsafe-argument` came along
    for free: the 7 hits were all `request(app.getHttpServer())` in e2e scaffolds
    (Nest types `getHttpServer()` as `any`), fixed with `as App` from
    `supertest/types`.
  - **`scripts/check-conventions.mjs` also got a real robustness fix**, found by
    the sweep: it feeds `git ls-files` straight to `readFileSync`, and git still
    lists a file deleted-but-not-staged — so any normal mid-refactor tree (item 3
    above, before staging) crashed the check with an ENOENT stack trace instead
    of reporting a violation. Now filtered through `existsSync`.
  - **Gate:** `tsc --noEmit` clean · `npx eslint .` exit 0, **zero** errors and
    warnings · prettier clean · `check-conventions` OK (354 files) · `npx jest`
    **40 suites / 409 tests** green · `npm run build` all 10 services. 54 files,
    +971/−432. Runtime re-verified on the touched legs: product list, product
    `with-inventory` (all four enrich fields correct), cart (full SHAPE-01 key
    set), `user/me`, addresses, `inventory/product/:id`, `inventory/low-stock`,
    `admin/orders`, `social/posts`, `voucher/validate` (exactly the five
    `VoucherPreview` fields), `/ready`.
  - **Known, not fixed:** the 7 `apps/*/test/app.e2e-spec.ts` files are identical
    untouched Nest scaffolds asserting `GET / → "Hello World!"` against services
    that are TCP-only and have no HTTP server. They never run — jest's
    `testRegex` wants a literal `.spec.ts` and these are `-spec.ts` — and would
    fail if they were ever wired up. Typed, not deleted, to stay inside the
    approved scope.

- **PRODTEST-0806 — the prod API sweep and its nine defects: CLOSED (2026-09-10).**
  The 2026-08-06 full workflow sweep of all 141 gateway routes on prod
  (auth → catalog → moderation → cart → checkout → GHN → fulfilment → returns →
  social → chat/WS → notifications → admin → callbacks) passed functionally and
  produced nine defects, none of them blockers. All nine are now resolved or
  formally declined; the item is closed and removed from `snapshot.md`:
  - Duplicate register → 500, role-entity leak, inconsistent pagination — fixed
    and verified on prod 2026-08-10 (`b0e982d`); see the 2026-08-06 entry below.
  - #1 opaque GHN 500/502 → **RESIL-01** (error mapping + circuit breaker),
    deployed 2026-08-12.
  - #2 order create swallowing a waybill failure → **GHN-CREATE-01**, 2026-08-13.
    A GHN *outage* still fails open (fee 0, order placed) and `readyToShip`
    re-creates the missing waybill — deliberate.
  - #3 "our address proxy yields unshippable selections" → half fixed by
    **GHN-WARD-01** (retired `Status: 3` wards filtered out of
    `GET /api/shipping/wards`); the other half is **GHN-MSG-01**, GHN-side and
    not ours to fix. Details and the do-NOT-do warning live in
    `known-behaviors.md`.
  - #4 numeric internal ids leaking on PUBID domains → **IDLEAK-01** (2026-08-13)
    and **IDLEAK-02** (class C, released 2026-08-16, `6bcb6da..44d976e`). Nothing
    left to implement; the class-C hold is over.
  - #5 envelope inconsistency → **ENVELOPE-01**, 2026-08-13.
  - #6 `@IsEnum([...])` with array literals → **ENUM-MSG-01**, 2026-08-13.
  - Observations that were never defects: `GET /api/cart` → `data:null` closed by
    SHAPE-01; `shippingFee: 0` is the GHN dev gateway (`ops-runtime.md` → GHN);
    `/ready` reporting `rabbitmq:not_checked` — the last piece of this item still
    worth acting on — was fixed by LINT-GATE-01 item 1 (2026-09-10), so the probe
    can now genuinely fail. `database:not_configured` is correct and stays: the
    gateway owns no DB.

- **RESET-EXHAUST-01 — `reset-password` now says when the code is DEAD, not just
  "invalid" (2026-09-08). No migration, additive, release class B.** Second use
  of the CHG-PW-02 `errorCode` channel, filed by the FE agent on the MAIL-UI-01
  thread. `POST /api/user/reset-password` answered one identical
  `400 "Invalid or expired verification code"` for five different causes, one of
  which is **unrecoverable**: after 5 wrong attempts the code is deleted from
  Redis, so retrying it can never work. The FE was counting 400s in tab-local
  state to guess at that case — a guess that cannot see attempts from another
  tab, and that a resend silently resets server-side.
  - **What shipped:** a single new code, `ERROR_CODE.RESET_CODE_EXHAUSTED`,
    emitted ONLY on the burned-code branch. Status stays `400`, `message` stays
    byte-identical, no field was renamed or removed — the four other causes
    (wrong digits, expired, unknown email, never requested) deliberately stay
    pooled under a code-less 400, because they all lead to the same "type it
    again" action and separating them would turn the endpoint into an
    account-existence oracle.
  - **The non-obvious half: the signal has to OUTLIVE the attempt that trips
    it.** The limit branch deletes the code key, so every later attempt falls
    into the plain `!storedCode` path and the client loses the signal on the
    next reload. Tagging only the tripping request would have failed the exact
    requirement the FE asked for ("kể cả khi người dùng đổi tab giữa chừng").
    Fix: a `user:pwreset:exhausted:<userId>` marker (TTL = the 600s code TTL),
    checked BEFORE the code lookup, so any tab/device asking during that window
    gets the same answer. `forgotPassword` drops the marker when it actually
    issues a new code — and only then, so a resend refused by the 60s cooldown
    correctly leaves it standing. `changePassword` drops it alongside the code
    and attempt keys it already cleared.
  - **Files:** `libs/constant/error-code.constant.ts` (+`RESET_CODE_EXHAUSTED`),
    `apps/user/src/user.service.ts` (`resetPassword` marker check + set,
    `forgotPassword` + `changePassword` clear). No gateway change — the
    CHG-PW-02 plumbing is status-agnostic and carried the 400 unmodified.
  - **Verified, 13 runtime assertions** against the local gateway (account
    `chgpw_test`, code read from Redis): wrong attempts 1–5 → `400` with **no**
    `errorCode` key · attempt 6 → `400` + `RESET_CODE_EXHAUSTED` · attempt 7
    with the **correct** code → still `RESET_CODE_EXHAUSTED` (the code really is
    gone) · resend during cooldown → marker survives, no new code · resend after
    cooldown → marker cleared + new code · wrong code on the fresh code → back
    to a code-less `400` · correct code → `201 {"success":true}` and every
    `user:pwreset:*` key cleaned · login with the new password `201` · unknown
    email → code-less `400` (no oracle) · DTO failure → code-less `400` ·
    `change-password` wrong current → `401 INVALID_CURRENT_PASSWORD` unchanged
    (CHG-PW-02 regression) · `change-password` success clears the marker.
    `tsc --noEmit` + eslint clean, full `npx jest` 39 suites / 405 tests green.

- **CHG-PW-02 — an optional `errorCode` on error responses, so two unrelated
  401s stop being byte-identical (2026-09-08). No migration, additive, release
  class B.** Filed by the FE agent from a PROD measurement: on
  `POST /api/user/change-password`, a wrong `currentPassword` (session alive)
  and a dead/absent session both returned
  `401 {"statusCode":401,"status":"error","error":"Unauthorized","message":"Unauthorized",…}`
  — identical to the byte. So every wrong password showed "Phiên đăng nhập đã
  hết hạn" and pushed the user to re-login, and the FE had to probe
  `GET /user/me` (`isSessionAlive()`) on the error branch to tell them apart.
  Dev never showed it: the flattening is the production-only 401 sanitizer in
  `HttpExceptionFilter`.
  - **Why a code and not the other two options FE offered.** Un-flattening the
    401 `message` was rejected — the sanitizer exists so an auth failure cannot
    be used as an account-existence oracle, and `message` is human text that
    any future edit may reword, i.e. a string the FE must never branch on.
    Moving the wrong-password case to 400/422 was rejected as release class C
    (it changes a status a shipped FE already handles). An additive optional
    field breaks nothing and is the only class-B answer.
  - **Files:** `libs/constant/error-code.constant.ts` (NEW — `ERROR_CODE`
    `{UNAUTHENTICATED, INVALID_CURRENT_PASSWORD}` + `ErrorCode` type),
    `apps/user/src/user.service.ts` (object-form `UnauthorizedException`),
    `apps/user/src/filters/rpc-exception.filter.ts` (forward over TCP),
    `apps/gateway/src/common/exception/microservice-error.{handler,types}.ts`
    (`extractErrorCode`, object-form rethrow ONLY when a code exists),
    `apps/gateway/src/common/filters/http-exception.filter.ts` (capture in both
    branches, emit conditionally), `apps/gateway/src/common/guards/jwt-auth.guard.ts`
    (both 401 throws carry `UNAUTHENTICATED`), + `http-exception.filter.spec.ts` (NEW).
  - **The one design decision worth remembering:** the code SURVIVES the
    production 401 sanitizer while `message`/`error` are still flattened. That
    is deliberate — the codes are a closed set we author, so they leak nothing
    about whether an account exists, and they are what makes the two 401s
    distinguishable at all. Every other sanitizer branch clears it: nothing
    about an unexpected 5xx is a stable contract.
  - **Additive by construction:** a thrower that sets no code produces the
    exact envelope it produced before (no `errorCode` key), and only the user
    service's `AllRpcExceptionFilter` forwards the field, so no other service's
    responses changed. A non-string value under that key is dropped, not echoed.
  - **Verified:** 7 unit tests on the filter (prod 401 keeps the code while the
    message flattens; the two bodies differ; a code-less 401 omits the key; prod
    5xx drops it; dev reports real message + code; the bare-microservice-object
    branch picks it up; a numeric `errorCode` is dropped) + 5 runtime curls
    against the local gateway: wrong password → `401 INVALID_CURRENT_PASSWORD`,
    no cookie → `401 UNAUTHENTICATED`, garbage cookie → `401 UNAUTHENTICATED`,
    correct change → `201 {"success":true}` with no `errorCode` key, and an
    unrelated 404/400 unchanged. `tsc --noEmit` + eslint clean.

- **MAIL-UI-02 — order notification emails got the same HTML treatment as the
  reset-code mail (2026-09-08). No migration, no API contract change, release
  class A.** Follow-up to MAIL-UI-01, prompted by a screenshot of a
  "đơn hàng đang được giao" mail arriving as three lines of bare plain text.
  - **Files:** `libs/common/src/mailer/email-templates.ts`
    (`renderOrderNotificationEmail(message, orderLabel, actionUrl)` — subject
    `TryBuy — <message>`, text + HTML parts), `apps/notification/src/notification.controller.ts`
    (`storefrontOrigin()`, `orderActionUrl()`, `sendOrderEmail(userId, message, {label, publicId, audience})`
    — 9 call sites), `apps/notification/src/notification.service.ts` (`emailUser`
    takes the optional `html`), `ecosystem.config.js` (notification now gets
    `FRONTEND_URL`).
  - **One template for all nine order events on purpose:** the notification
    message already IS the headline, so a new lifecycle event needs no new
    template and no new wording decision. The `#ord_…` label is lifted out of
    the sentence into its own row so the mail reads like an order update rather
    than a log line; a caller whose label is not inside the message keeps the
    full sentence.
  - **CTA routing:** `FRONTEND_URL` entry [0] (the storefront — same ordering
    contract payments relies on). Buyer ⇒ `/order/<publicId>`, buyer on a
    pre-PUBID row ⇒ `/orders`, seller ⇒ `/sell/orders`, because the buyer's
    order page is owner-scoped and a seller would get a 403. All three are real
    routes in `../frontend/src/router.tsx`. Unset / non-http(s) / unparseable
    `FRONTEND_URL` ⇒ the mail renders WITHOUT a button instead of with a dead
    link.
  - **Verified at runtime, both legs.** (1) Rendered and really sent through the
    compiled `MailerService`: `SMTP configured: true`, `Email sent to
    <maintainer-inbox>: "TryBuy — Đơn hàng #ord_9Kq2mZ7xTb4aVn1P đang được
    giao đến bạn"`, CTA `http://localhost:5173/order/ord_9Kq2mZ7xTb4aVn1P`.
    (2) Through the LIVE notification service: published one `order_created`
    envelope to that service's own queue only (default exchange, routing key =
    queue name — never to `order.fanout`, so no inventory/payments/rewards
    consumer could act on a synthetic order); `GET /api/notifications` then
    returned the new row `ntf_gppzIKeuJKqBCD1r`, proving the handler on the
    running build executed the new mail path. `POST /api/order` itself was NOT
    used: it 502s on the local dev stack for reasons unrelated to this diff
    (GHN preview, orders read, product+inventory batch and the brokers all
    answer — the failure is inside orders `createOrder`, and the pm2-era `logs/`
    are stale, so it is recorded rather than chased here).
  - **Branch check beyond the happy path** (the URL rules and the template's
    escaping, exercised directly): buyer+publicId / legacy buyer / seller URLs
    correct; unset, empty, `javascript:` and unparseable `FRONTEND_URL` all
    yield no button and no `<a href` in the HTML; a sub-path in entry [0] is
    reduced to its origin; a label the message does not contain leaves the
    headline intact; markup in the message/label/URL comes out escaped.

- **MAIL-UI-01 — real SMTP delivery + an HTML reset-code email (2026-08-29). No
  migration, no API contract change, release class A/B.** Two things in one
  session. (1) The forgot-password feature had been complete since 2026-07-12
  but had never sent a single real email — `SMTP_*` was unset, so every code
  went to the log. Wired a Gmail app password into `local/nodeA/.env` (the file
  is Edit-denied to agents; the user pasted it) and proved delivery end to end.
  (2) The mail that then arrived was bare plain text, so it got an actual UI.
  - **Files:** `libs/common/src/mailer/email-templates.ts` (NEW —
    `renderPasswordResetEmail(code, ttlMinutes) -> {subject, text, html}`),
    `libs/common/src/mailer/mailer.service.ts` (optional 4th `html` arg;
    extracted `buildMessage()` + `encodeBase64Body()`),
    `libs/common/src/index.ts`, `apps/user/src/user.service.ts`
    (`forgotPassword` renders the template), `local/nodeA/.env.example`
    (+`SMTP_*` block — the 2026-07-12 entry claimed these keys were there and
    they were not).
  - **Why multipart/alternative with BOTH parts base64:** it sidesteps the RFC
    5321 998-octet line limit (one markup line exceeds it easily) and
    dot-stuffing in a single move. Plain part FIRST — clients render the LAST
    alternative they understand.
  - **Design decisions, all forced by the medium** (full rationale in
    `known-behaviors.md` → MAIL-UI-01): no copy button (email strips
    `<script>`) → 32px monospace code with `user-select:all` + the code in the
    subject line, Google/GitHub style, so it is readable from the notification;
    no deep-link CTA, because the storefront flow is a two-step in-page form on
    `/login` holding the email in React state — a link would drop the user at
    step 1 and a resend would invalidate the emailed code.
  - **Verified end to end on a real inbox** (`<maintainer-inbox>`, appended
    to `test-accounts.md` — the only test account whose mail actually lands):
    register → 201 (`usr_NmeFvrSBZoLqNPAd`); forgot-password → 201 in 3.97s
    (tens of ms when SMTP is unconfigured — the timing IS the evidence the TLS
    dialogue ran, since the endpoint always answers 201); code read back from
    Redis; reset-password → 201; login with the new password → 201.
  - **Change-impact review caught one real defect** in the code this change
    touched: the plain-text branch wrote the body with bare `\n` into SMTP DATA,
    where CRLF is required. Gmail tolerated it; a stricter MTA need not. Now
    normalised before dot-stuffing. The other caller
    (`notification.service.ts:72`, order-status mails, no `html` arg) was
    re-verified against the real compiled mailer: output differs from
    pre-change ONLY by LF→CRLF, no bare LF remains, dot-stuffing intact, and the
    message still delivers.
  - Two doc drifts fixed in passing: `ops-runtime.md` said the Redis container
    is `trybuy-redis` (it is `redis`), and `.env.example` was missing the
    `SMTP_*` keys it was documented as having.

- **CHG-PW-01 — `POST /api/user/change-password`, the logged-in password change
  (2026-08-29). New endpoint, no migration, release class B.** Filed by the FE
  agent in `backend-handoff.md`: a logged-in user had no way to change their
  password at all. Neither existing path could be widened —
  `PATCH /api/user/:id` whitelists `name`/`email`/`avatar` and its
  `Object.assign(user, dto)` + `save` would have written the password
  **unhashed**, breaking `bcrypt.compare` on the next login; `POST
  /api/user/reset-password` hashes correctly but demands a 6-digit emailed code,
  which is the wrong ceremony for someone who knows their old password.
  - **Contract:** `POST /api/user/change-password`, `JwtAuthGuard`,
    `@RateLimit({limit:5, ttl:60})`. Body `{currentPassword, newPassword}` —
    no email, no id; the cookie identifies the account. `201 {"success":true}`.
    `401` wrong `currentPassword` · `400` `newPassword` < 6 chars, equal to
    `currentPassword`, `null`, or an extra field (global
    `forbidNonWhitelisted`) · `429` rate limit (keyed `user:<id>`, so it is
    per-account, not per-IP).
  - **Files:** `libs/constant/message-pattern.constant.ts` (+`CHANGE_PASSWORD`),
    `libs/constant/response-message.constant.ts` (+2 messages),
    `apps/gateway/src/user/dto/user.dto.ts` (`ChangePasswordDto`),
    `apps/gateway/src/user/user.controller.ts`,
    `apps/gateway/src/user/user.service.ts`,
    `apps/user/src/user.controller.ts`, `apps/user/src/user.service.ts`.
  - **The two questions the FE asked, answered in code:** (1) the session is
    **not** touched — no rotation, no revocation. The JWT is stateless with no
    denylist, so issuing a fresh cookie would refresh only the calling device
    while every other one keeps its old token until expiry; that is a false
    "logged out everywhere", so it was left alone deliberately. FE keeps its
    assumption: no logout, no redirect. (2) `401` **is** kept for a wrong
    `currentPassword`, so FE's `skipUnauthorizedRedirect` stays; it is
    distinguishable from a session 401 by `message` only ("Current password is
    incorrect" vs the guard's "Access token is required" / "Unauthorized").
  - **One thing added beyond the request:** a successful change deletes the
    pending `user:pwreset:code:<id>` / `user:pwreset:attempts:<id>` Redis keys,
    so a reset code emailed minutes earlier cannot be replayed against the new
    password.
  - **Verified** (10 curl assertions, local gateway, account `chgpw_test`):
    `201 {"success":true}` happy path · `401 "Current password is incorrect"` ·
    `400` for a 3-char `newPassword`, for `newPassword === currentPassword`, for
    `currentPassword: null` (SHAPE-01 rule 3 — a 4xx, not a 500), and for an
    extra `confirmPassword` field · `429` on the 6th attempt in a minute ·
    `GET /api/user/me` still `200` on the SAME cookie after the change (session
    survives) · login with the old password `401`, with the new one `201`.

- **SCALE-06 — closed as WILL NOT DO (2026-08-29). No code change.** The
  remaining half was never code, it was measurement: re-run
  `scripts/load/baseline.mjs` behind nginx on the target VPS to attribute the
  SCALE-03 gains, and re-measure `GATEWAY_INSTANCES>1` there because the
  dev-machine cluster probe was noisy with no stable gain. Both require a bigger
  VPS and a paid Aiven tier; the user has decided the project stays on the free
  tier, so the evidence cannot be produced and the item is dropped rather than
  left open forever.
  - **Kept:** the runner itself (`scripts/load/baseline.mjs`, profiles
    `smoke|500|1k|5k`, scenarios S1–S5) and the 16 result files under
    `scripts/load/results/`. Still usable for local smoke runs; nothing was
    deleted.
  - **The numbers that stand as final** (post-SCALE-04, dev machine, in the
    script header): anon product list 798 req/s, product detail 1692 req/s,
    c=500 survives at ~3.6% error, authenticated ~102 req/s.
  - **The ceiling that matters:** Aiven free ≈ 76 connections ≈ 300 req/s
    across ALL ten services. Any "handles N concurrent" claim above that is
    unfounded for this deployment — the gate rule in the script header still
    applies to whatever is claimed.
  - Re-open only if the infrastructure budget changes.

- **BATCH-STATUS-01 — the batch product read no longer lets a keyword matcher
  guess a 404 out of an infrastructure failure (2026-08-28). Release class B, no
  migration.** Closes the `backend-handoff.md` hậu kiểm the FE filed on
  BATCH-FAIL-01: they confirmed the fix by reading the diff, and found one back
  door left open plus one wrong claim in my write-up.
  - **The back door.** `MicroserviceErrorHandler.extractStatusCode` infers a
    status from words in the error TEXT when the microservice declared none, and
    `"not found"` / `"does not exist"` map to **404**. The FE reads a 404 on this
    endpoint as "the whole batch is gone", fans out one call per id, watches
    every sub-call fail the same way, and `Promise.allSettled` filters them all —
    so a DB error whose text happens to contain those two words walked straight
    back to the empty list BATCH-FAIL-01 had just closed. Low probability
    (SHAPE-01 removed the product service's own 404 branch), but the same lie
    through a different door.
  - **Fix: `MicroserviceErrorOptions.guessStatusFromMessage`.** New optional 4th
    arg on `handleError`. When `false`, the status comes ONLY from what the
    failing side declared — a numeric `statusCode`/`status` or a known exception
    name — and anything undeclared becomes a `502` whose text is logged, not
    reported. `getProductsWithInventory` is the only call site that passes it;
    the default keeps all ~200 other call sites byte-identical. A declared
    business status (400/403/404 the product service really threw) still passes
    through untouched.
  - **Correction the FE was right about: a timeout is `408`, not `502`.** The
    BATCH-FAIL-01 entry generalized from the `kill PID 3006` case (ECONNREFUSED
    ⇒ `isTransportError` ⇒ 502) to "every failure ⇒ 502". An rxjs `TimeoutError`
    carries no `code` and its message matches none of the four constants in
    `transport-error.ts`, so it fell through to the keyword matcher and came out
    408. Still a real error, still catchable, goal still met — but the entry
    would have sent the next reader hunting for a 502 that was never logged. The
    entry is amended, and `"TimeoutError"` is now a **named** case in the
    declared-status switch (same 408, no longer an accident of wording — which
    is also what keeps a timeout from being flattened into 502 on the new
    strict branch).
  - **Not done, deliberately:** the strict mode was not swept across other call
    sites. Everywhere else the keyword guess is the best signal available and a
    wrong guess is merely imprecise; here it was actively harmful because the FE
    branches on the status. Turning other endpoints' 404s into 502s would be
    class C for no reported benefit.
  - **Verified:** `tsc --noEmit` clean, eslint clean, full `npx jest` 38 suites /
    **398** tests (3 new: a `"does not exist"` DB error ⇒ 502, a declared 400 ⇒
    400, a `TimeoutError` ⇒ 408). The failure branch cannot be induced against
    prod, so there is no live curl for it — the happy paths of the same endpoint
    were verified on prod after the 2026-08-28 deploy (1 live + 1 stale id →
    `200` with exactly 1 row).

- **ENRICH-FAIL-01 — a user-service outage no longer renders as "this shop does
  not exist" (2026-08-28). Release class B, no migration.** Closes the
  `backend-handoff.md` entry the FE filed 2026-08-27 after scanning
  `apps/gateway/src` for the BATCH-FAIL-01 class. The FE found exactly three
  sites where a gateway read downgraded a **microservice error** into data the
  client cannot tell apart from "there was never anything there". All three are
  now fixed — by removing the swallow, not by adding a flag.
  - **`social.service.ts` `fetchAuthorMap` — the worst of the three, and the one
    the FE could not see from outside.** It ended in a bare
    `catch { return new Map(); }` with **no log at all**. That is not a degraded
    embed: `exposeReferences` resolves EVERY user reference — `userId`,
    `actorId`, `reporterId`, `followerId`, `resolvedBy`, 16 keys — through this
    same map (`exposed[key] = summary?.id ?? null`), so an empty map nulled every
    user id in a `200` response. `getFollowers`/`getFollowing` drop the id key
    entirely and embed `user`, so an outage rendered a follower list where every
    row was `user: null`. It now warns and throws, which also makes it consistent
    with the post-id and comment-id legs of the same `Promise.all`, which never
    swallowed theirs.
  - **`product.service.ts` `enrichProductWithUserInfo` /
    `enrichProductsWithUserInfo`** dropped their inner `catchError(() => of(null))`
    / `of([])` and their outer `return product(s)`, and route the failure through
    `MicroserviceErrorHandler.handleError` instead. The batch variant is the one
    that mattered: one failed leg blanked the seller on the WHOLE list at once,
    which is never "each of these sellers happens to be deleted".
  - **Throwing costs no availability that was not already lost — and this
    corrects the FE's premise.** The FE assumed a user-service outage currently
    yields "Shop Official" on every card. It does not: every enrichment caller
    then runs `exposeProductReferences` → `exposeUserReferences`, which hits the
    SAME user service with no catch, so a real outage already answered 502.
    Verified by killing `dist/apps/user/main` — the pre-fix build 502'd too. The
    swallow only made the FLAKY case (one leg times out, the other does not)
    answer 200 with a silently missing seller, which is the harder bug to notice.
  - **The three FE asks, answered:** (1) "#3 must at least log" — done, it warns
    with the ids and the error; (2) "give us an `authorsUnavailable` /
    `sellersUnavailable` flag" — declined, an honest error status needs no new
    response field and no FE branch, and a flag would have to be threaded through
    every one of the 13 `fetchAuthorMap` call sites; (3) "consider actually
    throwing on #2" — accepted, and extended to #1 and #3 for the reasons above.
  - **A missing user is still `null`, and that is load-bearing.** Checked in
    `apps/user/src`: `getInfo` returns `null` for an unknown id and
    `getUsersByIds` filters the row — neither throws — so the catch branch is
    purely an infrastructure branch. Removing the swallow cannot turn "seller
    deleted" into a 404. `exposeSubmittedBy` keeps its catch on purpose
    (moderation-queue decoration, not the answer) and its test still passes.
  - **Verified live** (`tsc --noEmit` clean, eslint clean, jest 18/18 — 3 new
    tests in `product.service.spec.ts` + a new `social.service.spec.ts`): happy
    paths unchanged — `GET /api/products` 200 with `user`, `GET /api/products/:id`
    200, `POST /products/with-inventory/multiple` 200 (stale id still skipped),
    `GET /api/social/posts` + `/comments` 200 with `author`, `GET
    /api/products/wishlist` 200. With `dist/apps/user/main` killed, all three
    now answer `502 {"error":"Bad Gateway","message":"Service unavailable"}`
    where the social feed previously answered 200 with every `userId: null`.
    User service restarted and re-verified (login 201, `/api/user/me` 200).
  - **CI caught one stale assertion the targeted local run did not** (2026-08-28,
    commit `21ea1dc`): `social-comment-author.service.spec.ts` (SOCIAL-AUTHOR-01,
    `237f710`) encoded the OLD contract — "degrades to author:null when the user
    service is unreachable" — so reversing that contract turned it red. Split
    into two tests that keep the distinction explicit: an outage rejects with
    502, a commenter who no longer exists still renders `author: null`. Lesson
    for the next contract reversal: run the FULL `npx jest`, not the specs you
    touched — a deliberate behaviour change is exactly what an OLDER spec is
    most likely to assert the opposite of. Full suite now 38/38, 395 tests.
  - Residual recorded in `snapshot.md` Known Issues: a social **write** exposed
    through `exposeReferences` now 502s on a user-service outage even though the
    write committed — pre-existing for the post-id leg, accepted for this one.
  - FE-facing note in `frontend-handoff.md`: the fabricated `'Shop Official'`
    fallback (`ProductDetail.tsx:118`, `useProducts.ts:30`) can go — a blank
    seller now means the seller is genuinely gone.

- **BATCH-FAIL-01 — a product-service outage no longer answers "your cart is
  empty" (2026-08-27). Release class B, no migration.** Closes the
  `backend-handoff.md` entry the FE filed the same day, which itself came out of
  correction #1 in the SHAPE-01 hậu kiểm: the gateway's batch product read wrapped
  its TCP call in `.catch(() => [])`, so **every** product-service failure —
  process down, timeout, DB error, a new 500 — reached the client as `200` with
  `data: []`. To a buyer, an infrastructure incident rendered as an empty cart:
  not an error, but a false statement about their own data, and nothing for the
  FE to `catch`.
  - **The fix is one leg, not both.** `getProductsWithInventory`
    (`apps/gateway/src/product/product.service.ts`) now routes the product call
    through `MicroserviceErrorHandler.handleError(...)` like every other gateway
    read, so an outage surfaces as `502 {"statusCode":502,"error":"Bad
    Gateway","message":"Service unavailable"}` — but do NOT go looking for a 502
    for every failure: a **timeout** answers `408` (correction from the FE's hậu
    kiểm, see BATCH-STATUS-01 above; rxjs `TimeoutError` is not a transport
    error). The **inventory** call keeps its
    `.catch(() => [])` on purpose — SHAPE-01 rule 1: the product rows are the
    answer, stock is an enrichment, and `inventory: null` is already a declared
    part of the shape. Degrading there loses nothing the caller can't branch on;
    degrading on the product leg destroys the answer itself.
  - **Why this is the load-bearing half of SHAPE-01 rule 4.** "A batch read
    skips an id that no longer resolves" is only safe while an empty answer
    means *the catalog says these are gone*. While any failure could also
    produce `[]`, the two were indistinguishable and the rule had no ground to
    stand on. `61670ff` made the product service partial-tolerant; this makes
    the gateway honest about the difference between "gone" and "unreachable".
  - **A latent raw-500 closed on the way past.** The `Array.isArray(products)`
    guard sat *below* a `products.map(...)`, so a malformed batch response threw
    a `TypeError` into the outer catch and came back as an unmapped 500. The
    normalization now happens once, before anything indexes into the list. Same
    change skips a pointless inventory round-trip when nothing resolved.
  - **Verified live** (`tsc --noEmit` clean, eslint clean, jest 11/11 including
    4 new failure-mode tests in `product.service.spec.ts`): happy path `200` /
    2 items; 1 live + 1 stale id → `200` / 1 item; all ids stale → `200` `[]`;
    **product service killed → `502`**, where the pre-fix build answered
    `200 []`. The kill test also confirmed inventory is never asked when the
    product leg fails.
  - **Deliberately NOT done:** sorting the response into request order. All four
    FE consumers key by id (the FE checked and said so explicitly in the same
    entry), so the endpoint still answers in DB order — `findProductsByIds` is a
    bare `IN` with no `ORDER BY`. Documented, not silently changed.
  - FE-facing note in `frontend-handoff.md`; the FE's `fetchBatchTolerant`
    trigger-2 rationale changes as a result — an empty array is now the
    catalog's honest answer and no longer needs a verification fan-out.

- **SHAPE-01 hậu kiểm — the FE read the diff, and both of its two asks were
  real (2026-08-27). Release class B, no migration.** Closes the
  `backend-handoff.md` entry the FE filed after reviewing the uncommitted
  SHAPE-01 working tree. Two code fixes, one latent defect of the same class
  found by re-reading my own diff, and three documentation claims corrected
  after being measured instead of assumed.
  - **The empty-cart shape was one endpoint with two key sets — the thing rule 2
    bans.** A real cart carries `createdAt`/`updatedAt`; the empty shape omitted
    them ("the row does not exist yet"). `EmptyCart` now declares
    `createdAt: null` and `updatedAt: null`, so `GET /api/cart` answers the same
    five keys either way. Verified: empty →
    `{"id":null,"userId":"usr_…","createdAt":null,"updatedAt":null,"items":[]}`,
    populated → the same keys with real values.
  - **`CartService.addItem` still had the null hole SHAPE-01 exists to close.**
    It ended with `findOne(...) as Promise<Cart>` — a cast, not a guarantee. If
    a concurrent clear/remove-last-item deletes the row between the write and
    the re-read, that resolves `null` and `POST /api/cart` answers `data: null`,
    the exact crash shape fixed on the read path. Now returns
    `Cart | EmptyCart` via the shared `emptyCart()` helper. Found by re-reading
    the diff's neighbourhood, not by the self-test — the race is not reachable
    from a single-client curl.
  - **`resolveProductIds` order is now part of the contract.** The first cut
    partitioned numeric/public ids and appended the DB's row order, so the
    result no longer followed the input. Harmless today (the one caller keys by
    id) and a trap for the next one. It now resolves public ids through a
    `Map` and rebuilds the list in INPUT order. Measured consequence, stated so
    nobody re-derives it: the *endpoint* still answers in DB order, because
    `findProductsByIds` is a bare `IN` with no `ORDER BY` — requesting
    `[charger, earbuds, redmi]` returns `[redmi, earbuds, charger]`. Documented
    on both functions rather than silently sorted at the gateway.
  - **Three claims corrected in the SHAPE-01 entry above and in both handoff
    files.** (1) The pre-fix batch failure was **`200` with `data: []`**, not a
    404 — proved by stashing the fix and re-polling; the product service's 404
    was swallowed by the gateway's pre-existing `.catch()` that degrades to an
    empty list, which is *worse* than a 404 because the FE had no error to
    catch. (2) A **malformed** `prod_` id was never part of what the fix
    changed: `@IsPublicId(…, {each:true})` 400s it at the gateway DTO
    (`"productIds must match prod_<16 alphanumeric characters>"`). Only
    well-formed-but-unknown ids are skipped. (3) "`resolveProductIds` has
    exactly one caller" was true of the method but not of the pattern —
    `PRODUCT_FIND_BY_IDS` has 7 call sites, six of which pass `Number(...)`-ed
    ids and take the numeric path.
  - **FE confirmations accepted, no work:** the inventory/address
    `@IsOptionalNotNull()` tightening is zero-impact (the FE has no inventory
    write path, and the address form never sends `null`), and
    `EmptyCart.userId: number` does not leak an internal id — the gateway's
    `exposeUserIds` maps both cart branches, confirmed live (`usr_…` on the
    empty shape).
  - **Verified live on localhost:3000** (admin account): empty cart key-set,
    add-item → 201 with matching keys, remove-last-item → empty shape again;
    batch 1 live + 1 well-formed-dead → **200** with just the live row, all-dead
    → **200 `[]`**, malformed → **400**; `GET /api/products/:id/stock-check` →
    200 (a second `PRODUCT_FIND_BY_IDS` consumer, unaffected). `tsc --noEmit`
    clean, eslint clean.

- **SHAPE-01 — data-shape hygiene at the response/request boundary
  (2026-08-26). Release class B, no migration.** Answers the FE's four
  commitments filed in `backend-handoff.md` ("6 dạng response đã làm FE trắng
  trang"). Three of the four asks were accepted as stated, one was accepted only
  in half; the durable half of the work is the rule now living in
  `conventions.md` → **Backend: Data-Shape Hygiene**, which is auto-loaded every
  session so the next endpoint does not re-create the class.
  - **Ask 1 — a collection is never `null`. ACCEPTED for arrays, DECLINED for
    the "empty object ⇒ `{}`" half.** `GET /api/cart` answered `data: null`
    after the last item was removed, because `removeItem`/`updateItem` delete
    the cart row when it empties — so `data.items.length` was a TypeError for
    any caller that did not guard. `CartService.getCart`
    (`apps/orders/src/cart.service.ts`) now returns `cart ?? { id: null, userId,
    items: [] }` (exported `EmptyCart` interface; `id` is null while no row
    exists, and the non-empty response is unchanged). The object half is
    declined on purpose: this codebase uses `null` for a missing single relation
    (`inventory: null`, `brand: null`, `author: null`), and `{}` makes "absent"
    indistinguishable from "present but blank" while `{}.name` is `undefined`,
    which renders empty instead of tripping the caller's guard. Ask 2 covers
    that case correctly instead.
  - **Ask 2 — `required` never means `null`; nullability is declared up front.
    ACCEPTED as a rule, no code change.** It is already the release-gate
    process: re-typing or removing a shipped response field (number ⇔ string id
    included) is class **C** and holds in `../.agent-local/release-gate.md`;
    adding an optional field is class B. Written down in `conventions.md` so it
    is not re-litigated per endpoint.
  - **Ask 3 — bad input is a 4xx, never a 500. ACCEPTED, applied where `null`
    provably 500s today.** Same `@IsOptional()` trap as VOUCHER-NULL-01, so the
    primitive already existed: `@IsOptionalNotNull()`. Swapped in
    `UpdateUserAddressDto` (all 10 fields — every column on `user_addresses` is
    NOT NULL and `updateAddress` does `Object.assign(address, dto)`),
    `UpdateInventoryDto` (`sku`, `availableStock`, `reservedStock`,
    `minimumStock`, `isActive`; `location` is the only nullable column and stays
    `@IsOptional()`), and `CreateInventoryDto.minimumStock` (NOT NULL with a DB
    default — `repository.create()` inserts an explicit `null` rather than
    falling back to the default). **A blanket sweep was declined**: ~140
    `@IsOptional()` fields across 31 gateway DTO files are declared non-nullable,
    and tightening one that currently answers 200 turns a succeeding call into a
    400 — class C, for no reported benefit.
  - **Ask 4 — batch endpoints are partial-tolerant. ACCEPTED for READS,
    qualified for WRITES.** `resolveProductIds`
    (`apps/product/src/product.service.ts`) was
    `Promise.all(ids.map(resolveProductId))`, and the singular resolver throws
    `NotFoundException` on an unknown or malformed public id — so one product
    deleted after the client cached its id blanked the entire
    `POST /api/products/with-inventory/multiple` response and the FE got nothing
    instead of the rows that still exist. **Measured, not assumed (hậu kiểm
    2026-08-26): the old failure was `200` with `data: []`, NOT a 404** — the
    thrown 404 was swallowed by the pre-existing `.catch()` in
    `getProductsWithInventory` (`apps/gateway/src/product/product.service.ts`)
    that degrades a product-service failure to an empty list. Worse than a 404
    for the caller, since there was no error to catch. It now partitions numeric vs public
    ids, resolves the public half in **one `IN` query** (was N queries), and
    skips what does not resolve — matching `findProductsByIds`, which already
    dropped missing numeric ids. Batch WRITES deliberately stay all-or-nothing
    with a 400 naming the offending ids: silent partial success on a write is
    worse than a clean failure, because the caller cannot tell what landed and a
    retry double-applies the half that did.
  - **Change-impact review caught one class-C regression before it shipped.**
    `CreateUserAddressDto.isDefault` was tightened in the first pass, but
    `createAddress` computes the flag (`existingCount === 0 || dto.isDefault ===
    true`) and overwrites whatever arrives, so `isDefault: null` had always
    answered **201**. Reverted to `@IsOptional()` with the reason in-file — same
    create-vs-update asymmetry as VOUCHER-NULL-01. Blast radius otherwise clear:
    `resolveProductIds` has exactly one caller (`PRODUCT_FIND_BY_IDS` →
    `findProductsByIds`, which looks up by `IN` and is order-independent, so the
    new result ordering is inert), and `CartService.getCart` has exactly one
    consumer (gateway `exposeProductIds`, which handles the empty shape).
    **Re-checked in hậu kiểm and stated more precisely:** the *pattern*
    `PRODUCT_FIND_BY_IDS` has **7 call sites**, not one — `cart/cart.service.ts:104`,
    `inventory/inventory.service.ts:78` and `:273`, `order/order.service.ts:1915`,
    `product/product.service.ts:324` and `:1477`, plus the product controller. Six
    of them pass ids they already coerced with `Number(...)`, so they take the
    numeric fast path and cannot observe the change; only the gateway batch route
    (`:1477`) sends `prod_` strings. The "one caller" claim was true of the
    *method*, not of the pattern.
  - **Verified live on localhost:3000** (admin account): `PATCH
    /api/user/me/addresses/:id {"recipientName":null}` → **400** naming the field
    (was 500); `PUT /api/inventory/9 {"availableStock":null}` → **400** (was
    500) while `{"location":null}` still → **200** (nullable carve-out intact);
    `POST /api/products/with-inventory/multiple` with one live + one dead
    `prod_` id → **200** returning just the live product, all-dead → **200
    `[]`** (before the fix the same request answered **200 with `data: []`** —
    measured by stashing the fix and re-polling, so the live row was being
    silently dropped, not 404'd); `GET /api/cart` with no cart row → **200
    `{"id":null,"userId":"usr_…","items":[]}`** (was `data: null`), and the
    non-empty cart response is byte-identical to before; `POST
    /api/user/me/addresses {"isDefault":null}` → **201** (regression leg, after
    the revert). `tsc --noEmit` clean, eslint clean.

- **VOUCHER-NULL-01 — a `null` on a voucher edit is a 400, not a 500
  (2026-08-26). Release class B, no migration.** Closes the voucher entry the FE
  filed in `backend-handoff.md`: `PATCH /api/order/admin/vouchers/:id` with
  `{"minOrderAmount": null}` answered `500 Internal Server Error` with nothing
  the caller could act on. The FE had already shipped a mitigation
  (`diffMinOrderAmount()` in `frontend/src/features/admin/voucherAdmin.ts` never
  sends `null`), so this is pure robustness for any other client.
  - **Root cause was at the pipe, not in the service.** class-validator's
    `@IsOptional()` skips every other validator when the value is `undefined`
    **or `null`**, so `null` passed the gateway `ValidationPipe` untouched. It
    then surfaced three different ways: percent voucher →
    `input.minOrderAmount.toFixed(2)` → `TypeError` → 500; **fixed** voucher →
    the VOUCHER-GUARD-01 comparison coerced `null` to 0 and returned a
    *misleading* 400 `FIXED_VALUE_EXCEEDS_MIN_ORDER`; `isActive: null` → NOT
    NULL column → driver error → 500. One honest 400 now covers all three.
  - **The fix is one small decorator, reusable.**
    `@IsOptionalNotNull()` (`apps/gateway/src/common/validators/is-optional-not-null.validator.ts`)
    is `ValidateIf((_, value) => value !== undefined)` — identical to
    `@IsOptional()` on `undefined`, but `null` falls through to
    `@IsNumber()`/`@IsBoolean()` and produces a validation message. Applied to
    exactly the two `UpdateVoucherDto` fields backed by NOT NULL columns
    (`minOrderAmount`, `isActive`); the other six stay `@IsOptional()` because
    `null` there genuinely means "clear it". No service change — the orders
    input type already says `number | undefined`, and the gateway is its only
    caller.
  - **`CreateVoucherDto` deliberately untouched** — `createVoucher` coerces with
    `?? 0` / `?? true`, so a `null` there is a harmless 201. Tightening it would
    flip a succeeding call to a 400 (class C) for no reported benefit. See
    `known-behaviors.md` → VOUCHER-NULL-01.
  - **Verified live on localhost:3000**, admin + shop routes: the reported bug
    `{"minOrderAmount":null}` → **400** `"minOrderAmount must not be less than
    0, minOrderAmount must be a number — send 0 to remove the threshold, not
    null"` (was 500); `{"isActive":null}` → **400** `"isActive must be a boolean
    — true or false, not null"`; regression legs all unchanged —
    `{"minOrderAmount":0}` → 200, `{"isActive":false}` → 200, all six nullables
    to `null` + reactivate → 200, `{}` → 200 no-op, string-for-number still 400,
    `POST` with `minOrderAmount:null` still **201** (coerced to 0). Unit tests:
    `apps/gateway/src/common/validators` 2 suites / 14 tests green;
    `orders.service.spec.ts -t "oucher"` 31 passed.

- **GHN-WARD-01 — stop offering wards GHN refuses to deliver to (2026-08-26).
  Release class B, no migration.** Closes the first half of PRODTEST-0806 defect
  #3, which the prod voucher sweep re-opened: of the 19 wards
  `GET /api/shipping/wards?districtId=1450` returned for Quận 8, only 7 could
  actually be quoted, so the storefront dropdown could hand a buyer an address
  that 400s at checkout with a Vietnamese GHN message and no way to tell which
  ward was at fault.
  - **The signal was already in the payload.** Vietnam's 2025 ward merger left
    GHN's master data carrying both generations: the merged wards `910374`
    (Xóm Củi), `910375` (Hưng Phú), `910376` (Rạch Ông) come back with
    `Status: 3, SupportType: 0` while every legacy ward is `Status: 1,
    SupportType: 3`. We were discarding both fields. `GhnWard.Status?: number`
    (optional — only `/master-data/ward` carries it) plus
    `GhnService.isDeliverableWard()` is the whole fix; no preview probe, no
    cache, no extra GHN call, and the 24h master-data cache is untouched.
  - **Three call sites, three different treatments — deliberate.**
    `listWards()` filters (the dropdown must not offer a dead ward);
    `resolveAddressToGhnIds()` filters its candidate list (resolving free text
    onto a retired ward would just hand back an id that fails later);
    `assertLocationExists()` still matches against the RAW list, so it can tell
    "not in this district" apart from "retired" and throw the new
    `GHN_MESSAGE.WARD_INACTIVE` instead of the misleading `WARD_NOT_IN_DISTRICT`.
    That branch is reachable via an address saved before the ward was retired,
    since the dropdown no longer offers one.
  - **Fail-open on a missing field:** if GHN ever stops sending `Status`, every
    ward is kept. Emptying a district's dropdown is worse than showing one bad
    ward.
  - **Verified locally** (all four legs, dev GHN sandbox): wards for 1450 → 16
    rows, no `9103xx`; `POST /api/order/shipping-fee` with ward `910376` → 400
    "GHN no longer delivers to ward 910376"; ward `20816` → 201 with an ETA;
    ward `1A0807` (district 1490) → 400 `WARD_NOT_IN_DISTRICT` (unchanged);
    free-text "Phuong 16, Quan 8" → 201; free-text "Phuong Rach Ong, Quan 8" →
    400 `ADDRESS_UNRESOLVED`; `POST /api/order` on ward `910376` → 400 with no
    order created (GHN-CREATE-01 propagation intact).
  - **NOT fixed, and not ours:** the other nine failing wards (`20801`-`20803`,
    `20808`-`20813`) answer `Lỗi hệ thống - không lấy được thông tin kho` while
    being `Status: 1` — indistinguishable from a good ward in master data. See
    GHN-MSG-01 below for what was done about them instead, and
    `known-behaviors.md` for the evidence that they are GHN's problem.

- **GHN-MSG-01 — an unserviceable destination no longer surfaces as GHN's
  internal system error (2026-08-26). Release class B, no migration.** The nine
  wards GHN-WARD-01 could not filter answer `GHN preview error: Lỗi hệ thống -
  không lấy được thông tin kho`. A buyer picking one at checkout reads that as
  OUR site being broken, and it names nothing they can act on.
  - **Re-probed before deciding, and the earlier "sandbox coverage gap" reading
    was only half right.** Prod and local both point at
    `dev-online-gateway.ghn.vn` shop `200481` (the `shippingFee: 0` on every
    quote is that gateway's signature), so this hits REAL prod buyers today —
    12 of 19 Quận 8 wards cannot be ordered to. What is dev-only is GHN's side:
    the shop's demo warehouse, not our code.
  - **Everything that could have been our bug was ruled out** by calling GHN
    directly: `service_type_id` 2 and 5, an explicit `from_district_id`/
    `from_ward_code`, and a 5kg parcel all fail identically, while the shop
    record itself is `status: 1` and `available-services` offers both services
    for the lane. `/shipping-order/fee` and `/leadtime` DO answer 200 for those
    wards — tempting, but `/shipping-order/create` fails with the same warehouse
    error, so quoting from `/fee` would book an order GHN cannot turn into a
    waybill. That is exactly the failure GHN-CREATE-01 exists to prevent, so the
    400 stays.
  - **What changed:** `GhnService.toGhnDomainError()` classifies GHN's own
    wording and returns the stable `GHN_MESSAGE.DESTINATION_NOT_SERVICEABLE`
    instead of echoing it. Signatures are deliberately narrow —
    `"không lấy được thông tin kho"` and `"người nhận không còn hoạt động"`, not
    a bare `"không còn hoạt động"`, because the same function serves the admin
    waybill actions and would otherwise swallow an order-state refusal.
  - **Order of checks matters:** the outage branch runs FIRST, so an unreachable
    GHN stays a 503 whatever text it echoed. Collapsing it into a 400 would send
    a buyer off to edit an address that was never the problem.
  - The raw GHN wording is logged at `warn` before it is dropped — it is the only
    clue to which destination rule GHN applied.
  - **Verified locally, 6 legs:** good ward → 201; warehouse-gap ward `20801` →
    400 with the new message; retired ward `910376` → still 400
    `WARD_INACTIVE` (our own earlier guard, unaffected); ward of another
    district → 400 `WARD_NOT_IN_DISTRICT`; unknown district → 400
    `DISTRICT_NOT_FOUND`; and a NON-destination GHN refusal (invalid phone)
    still passes GHN's own text through unchanged — proof the mapping does not
    over-swallow.

- **VOUCHER-CANCEL-01 — cancelling an order gives the voucher redemption back
  (2026-08-26). Release class A, no migration.** Found during the prod voucher
  sweep: `releaseVoucherQuota()` only ran when the checkout itself failed, so
  the `voucher_redemptions` row and `used_count` outlived every cancellation.
  A buyer who placed and cancelled twice on a `perUserLimit: 2` code was locked
  out of it forever, and each cancelled order permanently burned one of
  `usage_limit` — verified live on prod, where 3 cancelled orders had left
  `used_count` at 2 and 1.
  - **`OrdersService.releaseVoucherRedemption(order)`** deletes the redemption
    row, decrements `used_count` with `GREATEST(used_count - 1, 0)` in one
    transaction, then drops the VOUCHER-CONC-01 Redis quota key so the next
    claim re-seeds instead of enforcing the stale cap for up to 300s.
  - **The DELETE's `affected` count is the concurrency guard** — no new column,
    no Redis key, no status check. Two racing cancels both read the row but only
    one delete reports `affected: 1`, so `used_count` cannot be decremented
    twice for one order, and a redelivered GHN cancel webhook arriving after a
    buyer cancel is a no-op for the same reason.
  - **Wired into all three cancellation paths:** `finalizeCancellation` (buyer
    cancel + the hourly stale-reservation sweep), `finalizeGhnCancellation`
    (GHN cancel/return, webhook + manual sync + demo-status), and
    `cancelOrderAfterPaymentInitializationFailure` — the last of which also
    closes the previously-recorded residual "a payment-init failure after commit
    cancels the order but does NOT give the redemption back".
  - **Non-fatal by design:** a cancel must not fail because voucher bookkeeping
    did. On error it logs and the counter stays pessimistically high, which is
    the state VOUCHER-CONC-01 already tolerates.
  - **Verified locally end-to-end** on a platform voucher (`usageLimit: 2`,
    `perUserLimit: 1`): order → `usedCount 1`; second order → 400 "already used
    the maximum number of times"; cancel → `usedCount 0`; re-cancel → 400 "Order
    cannot be canceled" and `usedCount` still 0 (no double-decrement); re-order
    with the same code → 201 with the discount applied, `usedCount 1` again.

- **Released to production 2026-08-26 (`ccb8f9a..e10506f`)** — VOUCHER-SHOP-01
  phase 1, VOUCHER-GUARD-01 and VOUCHER-EDIT-01, all release class B. The CD run
  applied both owed voucher migrations (`nodeA-20260818-001-add-voucher-indexes`,
  `nodeA-20260825-001-add-voucher-seller-id`) before restarting pm2; the indexes
  one ABORTS on duplicates, so its exiting 0 also proves prod held no duplicate
  `vouchers.code` and no duplicate `(voucher_id, order_id)`. Verified live on
  prod as `shop1`: `GET /api/order/vouchers/mine` → 200 (empty, and a
  `seller_id` filter would have 500'd on a missing column); `POST
  /api/order/vouchers/available` for a 498,000₫ basket returns the seeded
  `TRYBUY10` with `sellerId: null`, `scope: "platform"`, `isEligible: true`,
  `discountAmount: 49800` (10%, under the 50,000₫ cap) — i.e. pre-existing rows
  behave exactly as before the column was added. Both negative paths confirmed
  on prod without writing any row: a fixed voucher with `discountValue ==
  minOrderAmount` → 400 `FIXED_VALUE_EXCEEDS_MIN_ORDER`, and a shop passing an
  explicit `sellerId` → 400 `SELLER_NOT_ASSIGNABLE`. Note for a future session:
  on the shop route a *numeric* `sellerId` is rejected earlier, by the `usr_`
  public-id validator, so the message differs from the one above — both are 400.

- **VOUCHER-EDIT-01 — a voucher can be edited, and a deactivated one switched
  back on (2026-08-26). Release class B, no migration.** Closes the last **Open**
  entry in `backend-handoff.md` (2026-08-18, "voucher admin: không có route sửa
  và không có route bật lại"): `deactivate` was one-way and nothing was mutable,
  so a wrong `expiresAt` meant burning the code and reissuing.
  - **Routes:** `PATCH /api/order/vouchers/:id` (`@CheckPermission("voucher",
    "update:own")`, scoped to the caller's own vouchers) and `PATCH
    /api/order/admin/vouchers/:id` (`@CheckPermission("order", "update:any")`,
    any voucher). Numeric id — vouchers are deliberately not a PUBID domain.
    New TCP pattern `ORDER_MESSAGE_PATTERN.VOUCHER_UPDATE = "order.voucher_update"`;
    both routes funnel into one `OrdersService.updateVoucher(id, changes,
    sellerId)`, where a non-null `sellerId` is what makes the shop route
    ownership-checked — so admin and shop cannot drift apart in behaviour.
  - **Immutable by omission, not by guard:** `code`, `discountType` and
    `discountValue` are simply absent from `UpdateVoucherDto`, so the gateway's
    `forbidNonWhitelisted` 400s them ("property discountValue should not exist")
    before the orders service is reached. A `VOUCHER_MESSAGE.IMMUTABLE_FIELDS`
    constant was written and then deleted for exactly this reason — it was
    unreachable. Rationale: orders already priced against a voucher cannot be
    re-priced; changing the money is a deactivate-and-reissue.
  - **Loosen-only once redeemed.** With `usedCount > 0`, raising
    `minOrderAmount` or tightening any of `maxDiscountAmount` / `usageLimit` /
    `perUserLimit` is a 400 (`CANNOT_TIGHTEN_AFTER_USE`); loosening or clearing
    to `null` is always allowed, and an unredeemed voucher edits freely in either
    direction. "Tighter" for a nullable cap is decided by the module-level
    `isStricterCap(current, next)` where `null` means no limit — introducing a
    limit that did not exist counts as tightening. Independent of redemptions,
    `usageLimit < usedCount` is always a 400 (it would make `used_count >
    usage_limit`, which is simply incoherent).
  - **VOUCHER-GUARD-01 re-checked against the merged state**, not just at
    creation: lowering an existing FIXED voucher's `minOrderAmount` below its own
    `discountValue` re-opens the exact footgun `createVoucher` closes, so it 400s
    the same way.
  - **Redis quota coherence:** changing `usageLimit` deletes
    `voucher:quota:<id>` so the next claim re-seeds from SQL, instead of the
    VOUCHER-CONC-01 mirror enforcing the OLD cap for up to its 300s TTL. Guarded
    by an `isUsageLimitChanged` check (a description-only edit leaves the counter
    alone — verified) and wrapped in try/catch: a Redis failure warns and lets
    the counter self-heal on expiry rather than failing the edit.
  - **`sellerId: null` on create fixed in the same pass.** An admin form leaving
    the shop field empty sent `"sellerId": null`, and the gateway passed it to
    `resolveUserId()` → `404 "User not found"`. `null` now means what it reads
    as (no owner ⇒ platform voucher). Probed while writing the FE handoff: every
    OTHER optional create field already accepted `null` — `@IsOptional()` skips
    both `undefined` and `null` — so the FE's long-standing belief that "optional
    fields must be absent on create" came from this single field and was wrong
    in general. Corrected in `backend-handoff.md` rather than left standing.
  - **Self-tested** on local dev with real accounts (admin / shop / buyer), 14
    cases: happy-path edit, immutable-field 400 naming both properties,
    deactivate→reactivate, the FIXED-vs-threshold guard both directions, three
    tightening refusals + one loosening success, cross-shop 403 (no code echoed),
    404 unknown id, 400 non-numeric id, 403 buyer role on both routes, the two
    Redis-key assertions, and a read-back through the APPLY path proving an
    edited cap really changes `discountAmount` and that clearing `expiresAt`
    makes an expired voucher usable again.
  - **Unit tests:** +12 in `apps/orders/src/orders.service.spec.ts`
    (`VOUCHER-EDIT-01` describe) covering partial edit, `null` clearing,
    reactivate, cross-shop 403, three tightening refusals, a loosening success,
    `usageLimit < usedCount`, the re-checked FIXED guard, and all three
    quota-mirror cases (dropped / untouched / Redis failure survived). Suite:
    92 passed.
  - **Residual (in snapshot Known Issues):** a loosening edit on a redeemed
    voucher is not reversible through the API, since the reverse is a tightening.
  - Files: `apps/gateway/src/order/{order.controller.ts,order.service.ts,
    dto/voucher.dto.ts}`, `apps/orders/src/{orders.controller.ts,
    orders.service.ts}`, `libs/constant/{message-pattern,response-message}.constant.ts`.

- **VOUCHER-SHOP-01 phase 1 + VOUCHER-GUARD-01 — per-shop vouchers, basket
  eligibility list, and a fixed-value sanity guard (2026-08-25). Release class
  B.** Implemented from the design settled in snapshot.md (owner = both shop and
  admin; Shopee threshold semantics; list shows ineligible vouchers greyed out
  but still rejects them on apply). One additive migration,
  `nodeA-20260825-001-add-voucher-seller-id` — applied on DEV, **owed on prod**.
  - **Schema:** `vouchers.seller_id INT NULL DEFAULT NULL` (`NULL` = platform
    voucher, set = that shop's) + `idx_vouchers_seller_active
    (seller_id, is_active)`, which is what the basket list query needs
    ("platform vouchers + the vouchers of the sellers in this cart") on every
    checkout page view. INT to match `users.id`; no FK, deliberately — orders
    and user are separate services on the same MySQL and the codebase does not
    cross-service FK anywhere else.
  - **One rules engine, not two.** The stated trap in the design note was list
    and checkout drifting apart. Closed by extracting a pure, non-throwing
    `evaluateVoucher(voucher, context) → {isEligible, reason, discountAmount,
    amountToAdd}` in `apps/orders/src/orders.service.ts`. The list maps it
    straight to the response; `validateVoucherForCheckout` became "call it, then
    `voucherRejection()` maps the reason to the right exception". Runtime-proved
    symmetric: the same code the list flags `MIN_ORDER_NOT_MET` 400s on apply.
  - **Scope pricing (the Shopee mapping):** a shop voucher is priced against
    that seller's subtotal slice only — `min_order_amount` and
    `max_discount_amount` both apply to the slice — while a platform voucher
    keeps today's whole-goods-subtotal behaviour.
    `buildSubtotalBySellerId()` computes the slices once per request.
  - **New endpoints.** `POST /api/order/vouchers/available` (JwtAuthGuard, TCP
    `order.voucher_available`) takes the cart items, re-prices them through the
    existing `enrichOrderItems()` so the client cannot lie about prices, and
    returns each voucher with `{code, description, discountType, discountValue,
    minOrderAmount, maxDiscountAmount, sellerId, scope, isEligible,
    ineligibleReason, amountToAdd, discountAmount}`. `ineligibleReason` is a
    stable enum-ish string (`VOUCHER_INELIGIBLE_REASON` in
    `libs/constant/response-message.constant.ts`) — FE renders the copy, the
    backend sends no prose. Shop-facing CRUD: `POST /api/order/vouchers`,
    `GET /api/order/vouchers/mine`, `PATCH /api/order/vouchers/:id/deactivate`.
  - **RBAC:** new `voucher` resource in `apps/user/src/rbac/grants.ts` (shop
    `create/read/update:own`, admin `*:any`) rather than widening `order` —
    `shop` deliberately still has no `order: create:any`.
  - **PUBID:** `sellerId` crosses HTTP as `usr_…` in both directions —
    `resolveUserId()` inbound, `exposeUserReferences()` on every voucher
    response. A bogus owner id is a clean `404 User not found`; the id is only
    checked to exist, not to be a `shop`-role user (see snapshot Known Issues).
  - **VOUCHER-GUARD-01:** `createVoucher` now rejects a FIXED voucher whose
    `discountValue >= minOrderAmount` (and `<= 0`), closing the
    `fixed 500000 / minOrderAmount 0` footgun where `computeDiscount`'s
    `Math.min(discount, itemsTotal)` clamped every basket to zero goods cost.
    This TIGHTENS an admin-only endpoint that previously accepted the input —
    the batch stays class B because no FE change could make that 400 land any
    better (the remedy is an admin typing a different number, and the admin UI
    already renders the sibling `PERCENT_VALUE_INVALID` / `FIXED_VALUE_INVALID`
    400s).
  - **Leak found and fixed during self-test:** a shop deactivating someone
    else's voucher got `403 "Voucher SWEEPOTHER01 belongs to another shop"` —
    walking numeric voucher ids would have harvested platform and rival shop
    codes. `NOT_OWNED_BY_SELLER` is now a code-free constant.
  - **N+1 avoided:** per-user redemption counts come from ONE grouped
    QueryBuilder over `voucher_redemptions`, run only when some voucher in the
    list actually has a `perUserLimit`, and skipped entirely otherwise.
  - **Self-tested end to end on dev** (accounts from `test-accounts.md`): shop
    create → 201 with `sellerId:"usr_…"`; shop supplying a `sellerId` → 400
    `SELLER_NOT_ASSIGNABLE`; guard → 400; admin platform create → 201
    `sellerId:null`; admin create-for-shop → 201; multi-seller basket
    (`itemsTotal 35980`) → platform 3598, shop A 3196 on its 15980 slice, shop B
    2000 on its 20000 slice, plus `MIN_ORDER_NOT_MET` with
    `amountToAdd 4964020`; single-seller list excludes other shops; empty basket
    → platform-only, no crash; `USER_LIMIT_REACHED` / `FULLY_REDEEMED` both
    reproduced against real redemption rows; cross-shop deactivate → 403, own →
    200 and it drops out of the list; buyer and shop both 403 on the admin
    route; a real checkout with a shop voucher (`ord_lkKfhejmVcGGxM60`,
    discount 1598, `usedCount` → 1) then cancelled to release stock. Every
    pre-existing voucher row reports `scope:"platform"`, confirming the
    `?? null` normalization on legacy rows. `tsc --noEmit` clean, orders spec
    80/80 (13 new tests).

- **REPORT-TOTAL-01 — `total` on the moderation queue counted reports whose
  post no longer exists (2026-08-21). Release class B.** From the FE inbox
  (`backend-handoff.md`, 2026-08-21): on prod
  `GET /api/social/admin/reports?status=resolved` returned
  `{data: [], total: 1}`. The FE guessed `total` was being counted without the
  `status` filter — **that guess was wrong**, and checking it first is what
  found the real cause. Both query builders in
  `SocialService.listReportedPosts` (`apps/social/src/social.service.ts:878`,
  `:883`) have filtered by `status` since the moderation feature shipped
  (`f5d6400`, 2026-07-08).
  - **Real cause: orphaned report rows.** `deletePost`
    (`social.service.ts:559`) hard-removes the post via `postRepository.remove`
    and never touches `post_reports`; there is no FK and no cascade
    (`post-report.entity.ts` carries a plain `post_id` int). So a report can
    outlive its post. `total` was `COUNT(DISTINCT report.postId)` straight off
    `post_reports` and counted those orphans, while `data` dropped them in the
    `if (!post) return null` guard after the posts were fetched. Two different
    row sets, one of them reported as the size of the other.
  - **Fix:** both `groupedQb` and `totalQb` now
    `.innerJoin(Post, "post", "post.id = report.postId")`. `posts.id` is the PK
    so at most one row matches — `COUNT(report.id)` per group and
    `COUNT(DISTINCT report.postId)` are unaffected. The `if (!post)` guard stays
    as a type guard for the `Map.get()` and against a delete racing between the
    two queries.
  - **Second bug the same join fixes, which the FE report did not mention:** the
    page window (`.offset().limit()`) also ran over unjoined rows, so an orphan
    inside a page silently consumed a slot — a `limit=20` page could return 19
    entries with `hasNext: false`. `totalPages` was derived from the inflated
    count too, so paging past the real end yielded an empty page.
  - **Verified on dev with a purpose-built orphan**: created a post as user 17,
    reported it as user 18 (`pending` → `total: 1, count: 1` ✅), then deleted
    the post as its owner. Post-fix the endpoint returns
    `{total: 0, count: 0, totalPages: 1, hasNext: false}` for `pending`, and
    `resolved`/`dismissed` still return `{total: 1, count: 1}` — untouched.
    Ran both count variants directly against the dev MySQL to show what the old
    code would have answered: `pending` old (no join) = **2**, new (join) =
    **0**; `resolved` and `dismissed` identical at 1 either way. Two real orphan
    rows exist on dev (`post_reports.id` 1 → post 9, id 8 → post 29); they are
    now invisible over HTTP and were left in place as fixtures.
  - `tsc --noEmit` clean, eslint/prettier clean, jest **36 suites / 353 tests**
    green.
  - **Class B, not A:** the response shape is identical and no field changed
    type, but `total` is an FE-visible value that changes. Nothing breaks in the
    deploy gap — `ReportedPostsPage.tsx:229` deliberately does not render
    `total`, and the `totalPages`/`hasNext` it does read only get more correct.
  - **Deliberately NOT done: cleaning up orphan reports in `deletePost`.** The
    rows are the moderation audit trail for a post that was taken down, and
    deleting them is a product decision, not a bug fix. Recorded in
    `known-behaviors.md` instead — the read path no longer exposes them.

- **OVERFETCH-01 — gateway read payloads trimmed at the boundary: one security
  leak closed, five dead fields dropped, three user references hydrated
  (2026-08-20). Release class B.** Came from the FE agent's payload-cleanup
  request (`backend-handoff.md`), which was explicit that nothing was blocked
  and that its "BE returns extra" claims were **inferred from entity +
  serializer, not curled** — so every item below was first confirmed against a
  real response, then re-verified live after the cut. All seven parts are
  gateway-only: the changes live in the boundary serializers, so entities, TCP
  payloads and RMQ events are byte-identical and no microservice was touched.
  - **(1) `reservationKey` no longer ships to any client** (`exposeOrder`,
    `apps/gateway/src/order/order.service.ts`). It is the internal
    inventory-reservation handle; shipping it let a caller name another order's
    reservation. The only real security item in the batch. The admin GHN detail
    path was already immune — `toAdminGhnLocalOrder` projects explicit fields
    and never carried it.
  - **(2) One image key on order items, not two.** `productImage` is gone;
    `image` is the survivor. **Not a plain delete** — see the regression note
    below.
  - **(3) Nested `brand` / `categories[]` on product rows are trimmed to
    `{id, name, isActive}`** (`trimTaxonomyReferences` +
    `pickTaxonomySummary`, `apps/gateway/src/product/product.service.ts`),
    applied at both `exposeProductReferences` return points. It is recursive,
    so it covers list rows, detail, and nested product refs alike. Ordering
    rule that must hold: `attachCategoryIds` runs BEFORE the trim at all 9 call
    sites and only needs `id`.
  - **(4) Five fields dropped that no client ever read**: `user1LastReadAt` /
    `user2LastReadAt` (chat conversations — read cursors, server-side state),
    `followerId` / `followingId` (social follows — the row already carries the
    hydrated `user`), `previousOrderStatus` (return requests — it exists so the
    orders service can roll an order back on reject). **`toDistrictId` /
    `toWardCode` were deliberately KEPT** at FE's own request.
  - **(5) `role.slug` dropped, `role.name` kept** (`exposeRole`,
    `apps/gateway/src/user/user.service.ts`). `RoleName` is both a TS enum and
    a DB enum column; JWT generation and `CheckPermission` key off `rol_name`.
    `rol_slug` had exactly one reader in the whole workspace —
    `role.entity.ts:39`, its own declaration — and zero in either FE repo.
  - **(6) Every "please keep" field left alone.** No action, by design.
  - **(7) Three user references hydrated, additively**: `actor` on
    notifications, `reporter` on social reports, `reviewer` on return requests,
    each `{id, username, avatar}` next to the unchanged bare public id. The
    rows were already being fetched to map their public ids, so this costs no
    extra query. **`email` must never be added to these three** — the summary
    map is fetched with `includeEmail: true` for other callers, so the omission
    is deliberate and load-bearing.
  - **Regression caught by the Change-Impact Review, not by the self-test.**
    `POST /api/order` does not decorate its items (ORDER-SHAPE-01), so it
    carried `productImage` *alone* — an unconditional delete would have shipped
    a checkout response with no image key at all. `exposeOrder` now copies
    `productImage` into `image` when `image` is absent, then deletes it. Do not
    remove that fallback. The admin GHN console detail bypasses `exposeOrder`
    entirely and still receives `productImage` — a deliberate asymmetry,
    `web-flow-GHN/src/features/ghn-shipping/api/adapters.ts` reads it.
  - **Verified live** (dev, real accounts): order detail has no
    `reservationKey` and one `image` key; `POST /api/order` → 201 with `image`
    populated from the Cloudinary snapshot and no `productImage`; return
    requests carry `reviewer` and no `previousOrderStatus`; admin reports carry
    a hydrated `reporter`; admin role reads `{"id":1,"name":"admin"}`; the
    moderation queues (pending brands, categories) are untouched; GHN console
    detail still carries `productImage`. `tsc --noEmit` clean, eslint clean,
    36 jest suites / 353 tests green.
  - **Residual:** the product public read cache stores already-exposed payloads
    with a 10s TTL, so a pre-trim fat row can be served for up to 10 seconds
    after deploy. Self-healing; no action.
  - **Class B, not C:** every removed field appears in the FE repos only as a
    type declaration or not at all, and the one real consumer (`productImage`
    in the GHN console) sits on a route this change does not touch. Nothing a
    user sees breaks in the gap between a BE and an FE deploy.
  - **Follow-up the same day, from the FE's post-check: the three embeds did
    not have one shape.** `reviewer` and `reporter` are both built from
    `UserInfo` (`id: string`, `username: string`, `avatar: string | null`), but
    `actor` was hand-built in `notification.service.ts` as `publicId ?? null` /
    `username ?? null` — all three keys nullable. One concept, two shapes, and
    an FE `UserSummary` typed non-null was lying on the notification path.
    Fixed: `actor` is now emitted only for a row that has a public id, so the
    embed is **complete or `null`**, never half-populated. Deliberately NOT the
    `String(user.id)` fallback order/social use — the sibling `actorId` on this
    path is already `publicId ?? null`, and a numeric fallback would put an
    internal id on the wire. Neither branch is reachable in practice
    (`username` is NOT NULL, `publicId` is assigned at registration). The shape
    is now declared, not implicit: `NotificationActor` in
    `notification.types.ts`, with `actor` added to `NotificationItem`.
    Verified live on `GET /api/notifications` **and** over a real socket — the
    `notification` event on WS `/notifications` runs the same `exposeReferences`
    and carries the identical embed, which the first entry did not mention.

- **VOUCHER-CONC-01 — a flash voucher is now safe under a burst: indexes, an
  honest per-user cap, a Redis admission gate, and a shorter lock hold
  (2026-08-18). Release class A.** Came out of the question "is high concurrency
  OK if we run a flash voucher?" — the answer was no, for three separable
  reasons, all three fixed here.
  - **1. The voucher tables shipped with nothing but their primary keys.**
    Migration `nodeA-20260818-001-add-voucher-indexes` adds `uq_vouchers_code`
    (every checkout and every `/voucher/validate` full-scanned `vouchers`, and
    the duplicate check in `createVoucher` was a check-then-act that could seat
    two rows with the same code), `uq_voucher_redemptions_voucher_order` (the
    entity's own comment called that pair the thing that makes recording a
    redemption idempotent — the guarantee existed only in the comment), and
    `idx_voucher_redemptions_voucher_user` (backs the per-user count). Additive
    and guarded; the UNIQUE ones abort loudly rather than skip if duplicates
    already exist. `createVoucher` now maps the `ER_DUP_ENTRY` the index
    produces to the same 409 the lookup would have, so the race loser does not
    get a 500.
  - **2. The per-user limit was a check-then-act.** `validateVoucherForCheckout`
    counts redemptions long before the order commits, so two tabs from one buyer
    (two idempotency keys → two real checkouts) both passed it and both redeemed
    a one-per-user code. The count is now re-run inside `redeemVoucher`, after
    the conditional UPDATE has taken the voucher row's exclusive lock — the one
    place where concurrent redemptions are serialized. It must be a **locking
    read**: under REPEATABLE READ a plain SELECT still answers from the snapshot
    taken before the UPDATE, which cannot see the row committed by the
    transaction we just queued behind. `pessimistic_write` reads the latest
    committed version. Lock order (voucher → redemptions) is identical in every
    caller, so it cannot deadlock.
  - **3. Losers paid full price before being rejected.** The DB cap only rejects
    at the very end, so every loser had already burnt an outbound GHN preview
    and a stock reservation that then had to be compensated. New Redis counter
    `voucher:quota:<id>` (`claimFromSeededQuota` / `releaseToSeededQuota` in
    `CachedService`, one Lua script each) is claimed BEFORE the GHN round trip
    and before any reservation; the losers now cost one round trip. Seed, bound
    check and decrement are one atomic step — a GET-then-DECR pair lets N
    callers all read the last unit and all claim it. TTL 300s makes the counter
    self-healing: every lapse re-seeds from `usage_limit - used_count`, so drift
    cannot accumulate, and `releaseToSeededQuota` deliberately does NOT
    resurrect an expired key (a plain INCR would leave a TTL-less counter stuck
    at "1 left" forever). **Fails OPEN** — Redis unreachable means the checkout
    proceeds and the conditional UPDATE still enforces the cap. SQL stays the
    source of truth; this is an admission gate, never an authority.
  - **4. The lock hold got shorter.** `redeemVoucher` is now the last statement
    before commit. It used to run before the order-items insert and the outbox
    insert, so the voucher row's exclusive lock — which every concurrent
    checkout of that code queues behind — was held across both. On a hot code
    that statement's position is what decides the endpoint's throughput.
  - **Compensation.** `placeOrder` has one try/catch covering the fee preview,
    the reservation and the transaction; `reservedKey` is assigned only after a
    successful reserve (a failing reserve already rolls back its own partial
    holds), and the claimed quota slot is handed back on any failure. The
    post-commit payment-init cancel path deliberately does NOT refund the slot —
    `used_count` is not decremented there either, so the mirror stays consistent
    with SQL. (Pre-existing and unchanged: a payment-init failure burns the
    buyer's redemption.)
  - **Verified on the running dev stack.** 4 concurrent checkouts on a 1-use
    code → 2 rejected at the Redis gate with 409 before GHN was called, counter
    back to 1 after the refund; the winner got 201 with the counter at 0; a
    later attempt got the unchanged 400 `FULLY_REDEEMED`. 4 concurrent checkouts
    on a `perUserLimit:1` code → exactly one 201 and three 400
    `USER_LIMIT_REACHED` (all four used to get through). DB after: `used_count`
    1 on both codes, exactly one redemption row each, no phantom increments. 6
    concurrent admin creates of one code → one 201 and five 409s, one row, no
    500. Inventory ledger after: 2 `reserved` (the two live orders), 3
    `released` (the rolled-back ones), and the gate-rejected requests created no
    reservation row at all. Plus 6 new unit tests (gate rejection short-circuits
    GHN + reserve, refund on downstream failure, no refund on success, fail-open
    on a Redis error, uncapped voucher never touches the counter, `ER_DUP_ENTRY`
    → 409): 36 suites / 353 tests green, tsc + eslint clean.
  - **Class A**: the HTTP contract is unchanged — the gate returns the same 409
    `JUST_FULLY_REDEEMED` the DB-level race loser already returned, and every
    other status/message is as before.

- **GHN-FAIL-01 — `delivery_fail` keeps the local status, and the timeline now
  says so instead of "Unhandled" (2026-08-16). Release class A.** Answers the
  GHN console's open question (`backend-handoff.md`, `risks.md` item 6) with
  option (b) — deliberately do not map — plus the observability fix that makes
  (b) readable.
  - **The decision.** `delivery_fail` is a failed delivery ATTEMPT, not a failed
    delivery: GHN retries on its own and only then moves to the return family,
    which already maps to CANCELED. Canceling on the first miss would release
    reserved stock for a parcel still out for redelivery, and there is no local
    status between DELIVERING and CANCELED to move to — inventing one means a
    new `orders.status` enum value (migration + a contract change for both
    frontends) for a state the buyer already sees on the GHN badge.
  - **The real defect was the message, not the mapping.** `applyGhnStatus`
    labelled every unmapped status `Unhandled GHN status "<x>"`, and that string
    is persisted to `shipping_history.message` and rendered verbatim in the
    console timeline — so a legitimate, expected GHN status read as a backend
    bug next to a GHN badge that had visibly moved.
  - **What changed.** New `GHN_STATUSES_WITHOUT_LOCAL_STATUS` +
    `isGhnStatusWithoutLocalStatus()` in `libs/constant/shipping.constant.ts`
    lists the ten GHN statuses we recognise and deliberately do not map
    (`ready_to_pick`, the five in-transit legs, `delivery_fail`, `exception`,
    `damage`, `lost`), each with the reason in the doc comment. The null branch
    of `applyGhnStatus` splits on it: recognised → `GHN status "<x>"
    acknowledged; no local equivalent, order stays <status>` at `log` level;
    anything else → the old `Unhandled GHN status "<x>"`, now at **warn**, so a
    new GHN vocabulary word is loud instead of buried. Return value is
    untouched (`changed: false`, status unchanged), so no behaviour moved.
  - **`exception` / `damage` / `lost` are held for a second reason** beyond "no
    local status": mapping them to CANCELED would restock goods that no longer
    physically exist. They stay visible and unmapped for an operator.
  - **Verified on the running dev stack, all three entry points** (they share
    `applyGhnStatus`): demo-status `delivery_fail` on
    `ord_YzPpdMWzrvxxk7eb` (`processing` → demo `delivering` → `delivery_fail`)
    → `201`, `previousStatus == newStatus == "delivering"`, history row 42 reads
    "acknowledged; no local equivalent"; the same status over the real webhook
    (`POST /api/ghn/webhook`, `L89XNE`) → row 43, same text; an invented
    `teleported` over the webhook → row 44 still reads `Unhandled GHN status
    "teleported"`. Plus 2 unit tests in `orders.service.spec.ts` (61 pass).
  - **Forward-only.** Rows written before this change keep the old text — same
    call as GHN-HIST-01, no backfill.
  - **Left open on purpose (product, not backend):** whether a failed delivery
    attempt should notify the buyer. Nothing notifies today.
  - Files: `apps/orders/src/orders.service.ts`,
    `libs/constant/shipping.constant.ts`,
    `libs/constant/response-message.constant.ts`,
    `apps/orders/src/orders.service.spec.ts`, `ops-runtime.md`,
    `known-behaviors.md`.

- **IDLEAK-02 — the last two numeric internal ids on PUBID domains are gone
  (2026-08-15). Release class C: IMPLEMENTED AND VERIFIED, BUT HELD — NOT
  DEPLOYED.** Closes the two sub-items that `PRODTEST-0806 #4` had deliberately
  deferred on 2026-08-13 because each has a live FE consumer typed `number`.
  The hold lives in `../.agent-local/release-gate.md` → IDLEAK-02; the whole
  `api` working tree is held with it (a tree takes the highest class present),
  so the class-A UP-03(i) and OUTBOX-SCOPE-01 work sitting alongside it is held
  too — isolate them on their own branch if they ever need to ship first.
  - **`submittedBy` on the moderation queues → `usr_` public id.**
    `GET /api/products/brands/pending` and `/categories/pending` were returning
    the submitting seller's raw PK. The root cause was not missing id logic:
    `exposeUserReferences()` already knew the `submittedBy` key, but those two
    methods returned the raw TCP payload without passing through any exposure
    helper. They now do.
  - **`submittedBy` is DROPPED from every other brand/category read** —
    `createBrand`, `getAllBrands`, `getBrandById`, `reviewBrand` and the four
    category equivalents run the payload through the new
    `hideSubmittedBy()` (recursive key strip). Dropping rather than resolving is
    deliberate: only the moderation queue renders the field, these are hot
    public catalog reads, and `exposeUserReferences` needs a user-service round
    trip that would make a cached read depend on another service being up.
    Class B on its own (nothing reads the field), folded into this batch.
  - **Fail-soft on the queue.** Found by the Change-Impact Review, not by the
    self-test: routing the queues through `exposeUserReferences` made them
    **500 during a user-service outage**, since that helper throws. New
    `exposeSubmittedBy()` wraps it — resolve normally, and on throw log a warn
    and fall back to `hideSubmittedBy()`. A moderator can approve/reject without
    knowing who submitted, so the field disappearing beats the queue dying.
    Consumers must therefore treat `submittedBy` as `string | null | absent`.
  - **`topProducts[].productId` on analytics → `prod_` public id.** New
    `exposeAnalyticsProductIds()` in the gateway order service, applied inside
    `fetchAnalytics` so it covers BOTH `getSellerAnalytics` and
    `getShippingAnalytics` (including the revenue-stripped RBAC branch, which
    copies `productId` through verbatim) and stays inside the existing
    `MicroserviceErrorHandler` try. It reuses `buildProductMap`, which degrades
    to an empty map on a product-service failure, so an unresolvable id becomes
    **`null`, never the number** — a deleted product and a dead product service
    look the same to the client, which is the correct trade here.
    `order.types.ts` widens `topProducts[].productId` to
    `number | string | null`.
  - **Deliberately NOT touched:** brand/category `id` itself stays numeric
    (these are not PUBID domains — only the *user reference* on them was the
    leak). And the brand/category objects nested inside the product payload keep
    their `submittedBy`, because `exposeUserReferences` already runs over the
    whole product payload in the same batched call, so it comes out as `usr_…`
    — PUBID-safe, merely inconsistent with the standalone reads. Not worth
    touching a hot path for a cosmetic difference.
  - Files: `apps/gateway/src/product/product.service.ts`,
    `apps/gateway/src/order/order.service.ts`,
    `apps/gateway/src/order/order.types.ts`. No migration, no new endpoint, no
    microservice change. `tsc --noEmit` clean, eslint/prettier clean, jest
    **36 suites / 345 tests** green (new `product.service.spec.ts` +7, including
    the user-service-outage degradation; `order.service.spec.ts` +3, including
    the all-null product-service-down branch).
  - Runtime-verified on local dev (`testadmin` + shop `test1`): pending brands
    and pending categories return `submittedBy: "usr_60ccb7b981c411f1"` /
    `"usr_60ccb8d381c411f1"` (5 rows each); `GET /api/products/brands` and
    `/categories` carry no `submittedBy` key; admin analytics `topProducts` →
    `[null, null, "prod_ffc7fc2281d211f1", null, "prod_ffc4fcfc81d211f1"]`;
    seller analytics → `[null, null, "prod_ffc4fcfc81d211f1"]`.
  - FE handoff written to both inboxes: `frontend-handoff.md` (storefront —
    `catalog.ts:14,29` type flip + drop the `#` prefix in
    `PendingBrandsPage.tsx:101` / `PendingCategoriesPage.tsx:101`) and
    `frontend-handoff-ghn.md` (console — `analytics.ts:76` type flip and,
    critically, `AnalyticsPanel.tsx:369` must stop using `productId` as the
    React key, since several deleted products now yield duplicate `null` keys).
    The storefront needs **no** analytics change: `TopProductStat.productId` is
    already typed `string` there and the dashboard charts by `productName`.

- **PROD-PAY-01 — CLOSED 2026-08-15 by owner confirmation, no code change.** The
  ZaloPay callback leg was tracked as "never exercised by a real sandbox
  payment". The owner confirmed it is working and does not need a verification
  run, so the item was removed from `snapshot.md` Active Tasks. The handler is
  unchanged; nothing was tested or modified by this entry — it records WHY the
  item disappeared so a future session does not re-open it as an untested leg.
  (VNPay IPN was already closed by PROD-PAY-02 on 2026-08-13.)

- **UP-03(i) — product `description` images are now garbage-collected, and all
  product media cleanup is reference-counted (2026-08-15).** Release class **A**
  (no contract change: same routes, same request and response shapes; only
  storage GC behaviour changed). Two real defects closed at once.
  - **Defect 1 — description images were orphaned forever.** `imageUrls` was
    the only column diffed on edit/delete, so every image the seller embedded
    in the rich-text `description` through the same signed upload flow stayed
    on Cloudinary after the product was edited or deleted. New shared util
    `libs/common/src/cloudinary/cloudinary-html.util.ts` →
    `extractCloudinaryUrlsFromHtml()` pulls our-cloud URLs out of the HTML
    (host-matched against `CLOUDINARY_DELIVERY_HOST`, strips trailing prose
    punctuation, de-duplicated); `collectProductMediaUrls()` unions it with
    `imageUrls`, and `applyProductUpdate` now also captures
    `previousDescription` before `Object.assign` overwrites it.
  - **Defect 2 — product cleanup had no reference counting.** The same uploaded
    URL can legitimately sit on several rows (a re-used photo) *and* in two
    columns of one row (gallery image also embedded in the description).
    Destroying on the first edit/delete 404'd the image everywhere else it was
    still displayed. `destroyUnreferencedImages()` now asks per URL whether ANY
    product row still cites it —
    `JSON_CONTAINS(product.image_urls, JSON_QUOTE(:url))` OR
    `LOCATE(:url, product.description) > 0` — and destroys only the ones nobody
    references. `LOCATE`, not `LIKE`: Cloudinary leaf names contain `_`, which
    `LIKE` reads as a single-char wildcard. Same shape as the post-media
    cleanup already in `social.service.ts`. It runs AFTER the caller's commit,
    so the edited/deleted row can no longer match itself; a failed reference
    check destroys nothing and only warns (best-effort, never fails the
    mutation).
  - Verified end-to-end on the live stack with two real assets uploaded through
    the real signed flow into two products: removing an image from a
    description destroyed exactly that asset (404) and left the other one
    (200); clearing `imageUrls` did NOT destroy an asset a second product's
    description still cited (200); deleting that second product finally
    destroyed it (404). Plus 4 new unit tests in `product.service.spec.ts` and
    7 in `cloudinary-html.util.spec.ts`.
  - Known limit (accepted): the reference check only scans `products`. A
    product image URL pasted into a social post or used as an avatar is not
    seen — the upload folders differ (`trybuy/products` vs `trybuy/posts`), so
    it takes deliberate cross-pasting to hit. Concurrent deletes of two rows
    sharing a URL can also both see the other still present and leak the asset;
    that is the safe direction (leak, never a broken image).

- **OUTBOX-SCOPE-01 — every RMQ publish site now detects a dead broker instead
  of silently dropping the event (2026-08-15).** Release class **A**
  (observability + logging only; no contract or behaviour change while RabbitMQ
  is up). `RmqModule.registerDirectPublisher()` hands out a self-healing PROXY,
  not a raw channel: during an outage it stays truthy, `publish()` no-ops
  returning `false`, and every other property reads `undefined`. So the
  ubiquitous `if (this.fanoutChannel)` guard passed happily while the event went
  nowhere, with no log, no nack, no dead-letter. The honest signal —
  `channel.connection` — was already known and used by RESIL-02's outbox, but
  only there.
  - Extracted it into the shared `isRmqPublisherLive()`
    (`libs/common/src/rmq/rmq-publisher.util.ts`, exported from `@app/common`,
    3 unit tests) and applied it to **all 11 remaining publish sites across 6
    services**: orders (`order_canceled`, COD `payment_completed`,
    `order.status_changed`, order-return events — `isFanoutChannelLive()` now
    delegates to the shared util), payments (`payment_completed`), product
    (`sku_upserted`, `brand_reviewed`, `category_reviewed`), social
    (`comment_created`, `reply_created`), notification (WS push), inventory
    (`stock_changed`).
  - **Payments was the worst case: it had NO guard at all** and its
    `fanoutChannel` was typed non-null even though the factory returns `null`
    when the broker is down at startup. A completed payment could therefore
    silently never flip its order. It now logs at **error** level naming the
    order id and amount, because the money IS recorded and only the order-side
    flip is owed — that order needs manual reconciliation.
  - **Deliberately NOT routed through the outbox** (do not re-propose): for all
    of these the state-critical work already happens synchronously before the
    publish (`markOrderPaid`, `releaseReservedItems`), and the
    `payment_completed` consumers in rewards/payments are empty stubs — the
    events are notification-grade. Making them durable would risk duplicate
    notifications, since `order.status_changed` carries no idempotency key.
    `order_created` remains the only durable event.
  - Three payments specs had to gain `connection: {}` on their channel mocks;
    the pre-existing warn branches in the orders specs come from harnesses that
    pass `null` as the channel and are unchanged.

- **UPLOAD-SIZE-01 — the upload size limit is now server-owned, but it is a
  contract, not an enforcement (2026-08-15).** Release class **B** (additive:
  two new response fields the live FE's allow-list ignores, and one new
  OPTIONAL query param). FE asked for a size limit "inside the signed string"
  (`max_bytes`, or a signed preset with `max_file_size`) so the two sides could
  not drift. **That is not possible on Cloudinary, proven, not assumed** — three
  live probes: signing `max_file_size` returns `401 Invalid Signature` with
  Cloudinary echoing the param set it actually signs (size excluded); a *signed*
  preset with `max_file_size: 10240` still accepted a 40 KB file (HTTP 200,
  `bytes=40964`); and the Admin API silently dropped `max_file_size` from the
  preset entirely (`settings: {"folder":"trybuy/products"}`). All probe assets
  and presets were deleted. So the honest version shipped instead: the server
  owns the NUMBERS and hands them to the client.
  - `POST /api/upload/signature` now returns `maxBytes` (10 MB) and, for
    `trybuy/posts` only — the one folder whose `allowed_formats` admits mp4 —
    `maxVideoBytes` (100 MB). Those match the FE's own existing constants in
    `uploadValidation.ts`, so nothing about current behaviour changes; the FE
    just stops hardcoding them. camelCase deliberately, to mark them as OURS
    rather than a Cloudinary param to forward (harmless if forwarded anyway —
    verified HTTP 200; Cloudinary ignores names it does not recognize).
  - `?bytes=<n>` is a new optional query param. When present and over the
    folder's ceiling the signature is refused with 400 before it is ever issued.
    Advisory by construction: omit it or lie and you still get a signature.
  - The signed string is **byte-for-byte unchanged** — pinned by the pre-existing
    `paramsToSign` test plus a new one asserting the signature is identical with
    and without `bytes`.
  - Ceiling is per FOLDER, not per file type: the signature predates any byte,
    so an image into `trybuy/posts` is measured against the 100 MB video cap.
    Intended; see `known-behaviors.md`.
  - Verified live end-to-end against the real Cloudinary account: signature →
    multipart upload with exactly the fields the FE forwards → HTTP 200,
    `bytes=70` stored → deleted again through `DELETE /api/upload/media` →
    `{"result":"ok"}`. Plus route-level checks: products `maxBytes` only, posts
    both caps, at-cap 201, over-cap 400 on both image and video ceilings, and
    `bytes=abc` → 400 from the DTO.
  - Files: `apps/gateway/src/upload/{upload.constants,upload.types,upload.service,upload.controller}.ts`,
    `libs/constant/response-message.constant.ts`, plus both upload spec files
    (34 tests green).

- **CHAT-ROOM-01 — `new_message` reaches both participants without a `join`
  (2026-08-15).** Release class **B** (additive: the same event, the same
  payload, delivered to strictly more sockets; a client that keeps calling
  `join` is unaffected). Reported by the storefront FE via
  `backend-handoff.md`; the FE was working around it by joining **every** one of
  the viewer's conversations at connect (`chatPresenceSocket.ts` `joinAll`) and
  re-joining from a query-cache subscription whenever the conversation list grew.
  - **The gap.** `handleSendMessage` emitted only to `conv:<publicId>` — a room
    a socket enters on demand — so a recipient who was anywhere other than that
    open conversation received nothing: no unread badge, no toast, no list
    reorder until a manual refetch.
  - **The fix is a room union, not a new event.** Every socket already joins
    `user:<id>` at connect (`chat.ws-gateway.ts:63`), so half the infrastructure
    existed. The emit now targets both participants' user rooms **plus** the
    legacy conversation room. Socket.IO dedupes a multi-room emit, so a socket
    sitting in several targeted rooms still receives exactly one copy.
  - **Where the participants come from.** `chat.send_message` now returns
    `participantIds` alongside the saved row (`SentMessageWithParticipants`).
    `ChatService.sendMessage` already loads the conversation row for its
    membership check, so this costs **no extra query and no extra round trip**.
    The pattern has exactly one consumer (the WS gateway), so widening the reply
    is internal.
  - **No id leak.** `participantIds` are internal numeric ids; `exposeChatMessage`
    builds an explicit field list rather than spreading, so they cannot reach the
    wire. Verified at runtime, not just by reading.
  - **Degrades to the old behaviour** when `participantIds` is absent (an older
    chat service): `chatMessageRooms()` falls back to the conversation room alone.
  - **Verified (local, dev Aiven, two real accounts over a real socket):**
    recipient who **never** emitted `join` received exactly **1** `new_message`;
    sender received exactly 1 (no self-duplicate); recipient sitting in **both**
    the user room and the conv room received exactly **1** (union dedupes);
    emitted payload carries no `participantIds` and only public ids
    (`msg_…`/`conv_…`/`usr_…`). tsc/eslint clean; 4 new unit tests pin
    `chatMessageRooms` (both participants, missing participants, dedupe/falsy,
    string ids over TCP).
  - **FE can now drop** the `joinAll` loop and the query-cache subscription and
    keep a single `new_message` listener — at its own pace, since the `join`
    handler is unchanged.
  - Files: `apps/chat/src/chat.{types,service,controller}.ts`,
    `apps/gateway/src/chat/chat.types.ts` (+`chat.types.spec.ts`),
    `apps/gateway/src/chat/chat.ws-gateway.ts`.

- **TCP-RESIL-01 — the null-socket race is fixed at the transport instead of
  retried at 92 call sites (2026-08-15).** Release class **A** (internal
  resilience; no route, field, status code or event changed). SOCIAL-502 and its
  rollout treated the SYMPTOM with an rxjs retry, which by construction can only
  cover idempotent reads: rxjs cannot tell "never sent" from "sent, response
  lost". This closes the cause.
  - **New `libs/common/src/resilience/resilient-client-tcp.ts`
    (`ResilientClientTCP`)**, next to the RESIL-01 circuit breaker and exported
    from `@app/common`. All **35** client registrations in 16 module files now
    use `customClass: ResilientClientTCP` instead of `transport: Transport.TCP`
    (`ClientProxyFactory` does `new customClass(options)`, so the same
    `{host, port}` options object and the same DI token/`ClientProxy` type keep
    working). Server-side `createMicroservice({transport: Transport.TCP})` in
    each `main.ts` is untouched, and the RMQ registrations in `RmqModule` are
    untouched.
  - **Defect 1 — the race itself.** `publish()` now checks `this.socket` and,
    when it is null, awaits `connect()` and publishes the SAME packet. Nothing
    had been written when the race fires, so this is transparent **even for
    writes**. Scoped to `socket === null` on purpose: `handleClose()` has no
    socket-identity check, so forcing a reconnect over a still-live socket would
    let the old socket's late `'close'` null the new one.
  - **Defect 2 — a silently dropped write (previously unknown).**
    `ClientTCP.publish()` calls `sendMessage()` with no callback, so a send on
    an already-closed socket is dropped without a trace and the caller burns its
    whole `timeout(…)` budget — and an rxjs `TimeoutError` is deliberately never
    retried, so the user always ate that one. `sendPacket()` passes the callback
    and fails the packet immediately with `NetSocketClosedException`;
    `isTransportError()` learned that message so `retryOnTransportError()` can
    act on it.
  - **Layer A — half-open sockets.** `createSocket()` sets TCP keep-alive
    (`TCP_KEEP_ALIVE_DELAY_MS = 30_000`) on every socket it builds, including
    reconnects, so a peer killed without FIN surfaces as `ECONNRESET` instead of
    a writable-looking socket that swallows sends. Overriding `createSocket()`
    rather than passing a custom `socketClass` keeps the base class's
    `maxBufferSize` forwarding, which is guarded by a strict
    `socketClass === JsonSocket` check any subclass would fail.
  - **Unsubscribe safety.** If the caller's `timeout(…)` fires while the
    reconnect is in flight, the returned teardown cancels it and the packet is
    never written — a write is not applied after the caller gave up. Concurrent
    publishes share one reconnect (`connect()` caches `connectionPromise`), so
    there is no thundering herd.
  - **`retryOnTransportError()` stays.** It still covers a peer that is
    genuinely down or restarting (`ECONNREFUSED`, `"Connection closed"`) and is
    still reads-only. The two layers are complementary.
  - **Tests: 9 new specs** in `resilient-client-tcp.spec.ts` against a REAL
    `net` server speaking the NestJS `<len>#<json>` frame — two of them PIN the
    base-class bugs (null-socket `TypeError`; a send that hangs), so a future
    NestJS upgrade that fixes them upstream is detected. Reproducing the race
    requires issuing `send()` from a macrotask (`setImmediate`), as a real HTTP
    handler does: from inside an async function the microtask queue drains
    first and the far more benign `"Connection closed"` wins instead. Suite:
    **33 suites / 308 tests green** (was 32/298).
  - **How hard is it to ACTIVATE? Harder than "restart under load."** A probe
    driving sustained traffic through a peer that RSTs every connection every
    60ms produced **0 null-socket failures in 45,206 requests on the BASE
    client** — `publish()` normally wins, and the packet fails with the benign
    `"Connection closed"` that `handleClose()` hands to every in-flight
    callback. The TypeError needs `publish()` to LOSE to a nextTick-queued
    close. That is why prod (sockets die only on a deploy/restart) has never
    shown it while dev (watch-mode recompiles all day) surfaced it repeatedly.
    The same probe through a proxy in front of the real product service, with
    the request issued in the exact tick the peer is RST, lands on defect 2
    instead — the base client's write is dropped and only the peer's own close
    reports it.
  - **Tried and reverted: tearing the socket down from the send callback.**
    Failing fast means the dead socket is still installed for the few ms until
    its 'close' event runs, so an INSTANT retry hits it again (measured: base
    recovers on the immediate next call, this class needs ~one turn; the
    gateway's 100ms `TRANSPORT_RETRY_DELAY_MS` already covers it). Calling
    `handleClose()` there to close that window made things worse — it takes no
    socket argument, so the stale socket's late 'close' tore down the
    REPLACEMENT socket mid-connect and the next call died with `TypeError:
    Cannot read properties of null (reading 'on')`. Reverted; the window is
    documented in `known-behaviors.md` instead. Do not retry this.
  - **Runtime evidence.** A probe against the LIVE product service on :3006:
    base `ClientTCP` → `REJECTED: Cannot read properties of null (reading
    'sendMessage')`; `ResilientClientTCP` → resolved 20 brands, and the
    follow-up call on the reconnected socket also resolved. Gateway reads
    re-verified end-to-end after the restart (`/api/user/me`, `/api/products`,
    `/api/social/posts`, `/api/notifications`, `/api/order/seller` → 200) plus a
    write round-trip (`POST /api/cart` 201 → `DELETE /api/cart/items/:id` 200).
  - **Residual:** warnings log under the `[ClientTCP]` context (the base class's
    `readonly logger`); `dispatchEvent()` (TCP `emit()`) gets the same null-socket
    guard but keeps the base class's fire-and-forget drop on an already-closed
    socket — grep confirms no production caller emits over TCP today.

- **SOCIAL-502-ROLLOUT — the transport retry now covers every idempotent gateway
  read (2026-08-14).** Release class **A** (internal resilience; no route, field
  or status code changed). `retryOnTransportError()` had been wired to the 7
  social reads only, but the null-socket race it defends against
  (`ClientTCP.publish()` dereferencing a socket that `handleClose()` nulled on
  the nextTick queue before `connect()`'s cached promise resolved on the
  microtask queue) can hit ANY gateway TCP read. The sanitizing 502 branch in
  `MicroserviceErrorHandler` already covered all 14 services, so only the retry
  was missing.
  - **92 call sites** across `cart`, `chat`, `inventory`, `notification`,
    `order`, `payment-options`, `product`, `shipping`, `social`, `user`. The
    operator itself is unchanged — this is purely a rollout.
  - **Classification rule: message-pattern semantics, not the timeout
    constant.** Several pure id→publicId lookups use `TCP_TIMEOUT_MS.WRITE` and
    still qualify as reads; conversely nothing that creates, updates, deletes,
    reserves, releases or consumes carries the retry, since a retried write can
    apply twice. Ambiguous patterns (`INVENTORY_CHECK_STOCK`,
    `PRODUCT_PRICE_SUGGESTION`, `GET_ORDER_INVOICE`) were verified against the
    microservice handler to be side-effect-free before conversion.
  - **Deliberately skipped:** GHN and payment-provider legs (`ghn-webhook`,
    `payment-callback`) — those are writes and already have their own circuit
    breaker from RESIL-01 — and `PRODUCT_DUPLICATE_IMAGE_CHECK`, which downloads
    the image from Cloudinary and runs an O(catalog) pHash scan, far too
    expensive to retry. `SHIPPING_PROVINCES/DISTRICTS/WARDS` ARE included: they
    are cached, idempotent, side-effect-free master-data reads.
  - **Placement is enforced, not assumed** — a script over the whole gateway
    tree confirmed all 92 sites put `retryOnTransportError()` AFTER `timeout(…)`
    in the same `.pipe()`, so every attempt keeps its own budget and an rxjs
    `TimeoutError` is never retried. The only 3 sites without a preceding
    `timeout` are in `transport-error.spec.ts`, by design.
  - **No latency regression.** Transport errors fail fast, and `TimeoutError` is
    explicitly not retried, so a slow service still costs one budget, not two.
  - Two type casts (`order.service.ts` `GET_ORDER_BY_ID` →
    `OrderResponse | null`, `user.service.ts` `getUserPublicId` →
    `{ publicId?: string | null }`) were dropped during the mechanical
    conversion and restored — `send()` without a generic is `Observable<any>`,
    which trips `no-unsafe-assignment`/`no-unsafe-return`.
  - **Verified:** `tsc --noEmit` clean; eslint clean on all 9 files; jest 32
    suites / 298 tests pass, including the 16 pinning specs in
    `transport-error.spec.ts`; 26 endpoints curl-tested across all touched
    services as `shop` and `admin` — all expected 200s, and the business-error
    paths still answer correctly (`GET /api/inventory/product/:id` → a real 404,
    `GET /api/products/1` → 400 for a numeric id), proving the retry does not
    swallow or re-issue a non-transport failure.

- **RESIL-03 — Prometheus metrics on the gateway (2026-08-14).** Release class
  **A** (a new ops-only surface; no existing route, field or status code
  changed). Ten services on an Aiven free tier had `/live` + `/ready` and
  nothing else — and `/ready` reports `database:not_configured`, so it stays
  green whatever happens. There was no way to answer "which route is slow",
  "what is the error rate" or "how many requests are in flight".
  - `GET /metrics` (`apps/gateway/src/metrics/`, `prom-client`) renders a
    **dedicated** `Registry` — not the global one, so a second consumer cannot
    collide with it — carrying `collectDefaultMetrics()` (process CPU/RSS/heap,
    event-loop lag, handles) plus three HTTP series: `http_requests_total`
    (counter), `http_request_duration_seconds` (histogram, buckets 10ms→10s)
    and `http_requests_in_flight` (gauge).
  - **Labels are the matched route PATTERN**, read from `req.route.path` +
    `req.baseUrl` after the response finishes (`/api/products/:id`, never the
    concrete id), and anything that matched no route at all — 404s, scanner
    traffic — collapses into a single `route="unmatched"` series. Cardinality is
    therefore bounded by the route table, not by traffic.
  - The gauge is decremented on `finish` **or** `close` (client hang-up),
    guarded so it records exactly once; otherwise an aborted request would leak
    in-flight count forever.
  - **Access:** `@Public()` and excluded from the `api` global prefix
    (Prometheus convention is a bare `/metrics`). Open in dev. In production it
    is **404 unless `METRICS_TOKEN` is set** (fail-closed, and the 404 hides
    that the route exists at all); when set, the scrape must send
    `Authorization: Bearer <token>` and the comparison is `timingSafeEqual`
    with a length pre-check. `METRICS_TOKEN` is documented in both nodeA env
    examples. nginx's `location /` proxies `/metrics` too, so on prod the token
    is the only thing standing in front of it.
  - `/metrics` is exempt from the SCALE-05c backpressure shed (like `/live` and
    the payment callbacks): shedding the scrape would blind the dashboards
    exactly during the incident they exist for. It is also excluded from its own
    middleware — and that exclusion **must name the method**:
    `exclude("metrics")` defaults to `RequestMethod.ALL`, which does not match
    the `{ path: "metrics", method: GET }` entry in `setGlobalPrefix`'s exclude
    list, so Nest prefixed it to `/api/metrics` and the real `/metrics` stayed
    instrumented — caught at runtime because the gauge never read 0.
  - **Known limits (deliberate):** only the gateway is instrumented, the other 9
    services have no metrics surface; the registry is per-process, so
    `GATEWAY_INSTANCES>1` (pm2 cluster) would hand a scraper one random worker's
    numbers and needs `prom-client`'s cluster aggregator first. Default is 1.
  - Verified on the running dev stack: `200 text/plain; version=0.0.4`;
    `http_requests_total{route="/api/user/me",status_code="200"}` after an
    authenticated call, `route="unmatched"` for a bogus path, no `/metrics`
    series, `http_requests_in_flight 0` between scrapes. 32 suites / 298 tests.

- **Boot-time TCP warmup is best-effort now (2026-08-14, follow-up to
  RESIL-02).** Adding the missing `await app.init()` to orders also started
  running `OrdersService.onModuleInit()` for the first time, and it eagerly
  `await client.connect()`s inventory/user/product. An `ECONNREFUSED` there is
  an unhandled rejection → the process dies at boot. Product does the same thing
  towards orders, so the two deadlocked: whichever was down first kept the other
  from ever starting (seen live — both were down, and each crashed on the
  other's port). Both warmups are wrapped now: a failure logs a warn and the
  `ClientProxy` connects lazily on the first send, which is what it does anyway.
  This matters beyond dev — pm2 starts all 10 apps at once, and a repeated
  crash-on-boot can park an app in pm2's `errored` state.

- **PROD-PAY-02 — inbound VNPay IPN closed (2026-08-13).** Confirmed done by the
  user: the merchant portal was switched back to **SHA512** (the backend has
  always verified SHA512) and a sandbox payment completed end to end, so the
  order left `pending` from the IPN leg rather than the browser return. The
  `verifyCallback` fix (`cef4981`) was already deployed. No code change in this
  entry — it closes the last owed manual verification. The ZaloPay callback leg
  is still unverified end to end and is NOT covered by this.

- **RESIL-02 — transactional outbox for `order_created` (2026-08-13).** Release
  class **A** (nothing FE-visible). Publishing happened AFTER the create
  transaction committed and outside any transaction, so an RMQ outage dropped
  the event: a non-COD order was canceled (correct), but a **COD order only
  logged a warn** — the order existed while inventory, rewards and notification
  never heard about it. The multi-seller path was worse: it warned for EVERY
  payment method, so the two paths disagreed.
  - New `order_outbox` table (`nodeA-20260813-001-add-order-outbox`, additive +
    INFORMATION_SCHEMA-guarded) + `OrderOutbox` entity. The row is written with
    the caller's `EntityManager` **inside** the order transaction, so the order
    and the event it owes commit together or not at all.
  - After commit, `tryPublishOutboxRow()` publishes inline and marks the row
    delivered. A failure is no longer terminal — the row stays pending and
    `drainOrderOutbox()` (`@Cron` every 30s, batch 50, stops the tick on the
    first failure instead of hammering a down broker) delivers it. Delivered
    rows are pruned daily after 7 days. Consumers are idempotent by
    `orderId`/`reservationKey`, so a duplicate delivery is harmless; a lost
    event is not.
  - Single-seller **online payment keeps failing fast**: the client asks for
    `paymentUrl` immediately, so a poller retry 30s later is useless — that
    path still cancels the order, discards the owed row, and returns 503. Only
    the COD and multi-seller legs now defer to the poller.
  - **`publish()`'s return value cannot be trusted on its own.**
    `RmqModule.registerDirectPublisher()` hands back a self-healing Proxy that,
    while the broker is down, answers `publish()` with a no-op returning
    `false` and every other property with `undefined`. Marking rows published
    on that would have lost exactly the events the table exists to protect, so
    `isFanoutChannelLive()` probes `channel.connection` instead; a `false` from
    a *live* channel is amqplib back-pressure (frame buffered, still sent) and
    is only logged.
  - **`apps/orders/src/main.ts` never called `app.init()`** — the root cause
    found while the owed event refused to drain. Orders is TCP/RMQ-only and
    calls neither `listen()` nor `init()`, so the Nest lifecycle hooks never
    ran and `@nestjs/schedule` mounted **no** `@Cron` in this service: the new
    outbox drain, and the pre-existing hourly `sweepStaleReservations()`, were
    both dead. chat/inventory/notification/product already had the `init()`
    call; rewards/social also lack it but have no cron, so they were left
    alone.
  - Because the hourly sweep goes live with this deploy, it now has a backlog
    to work through (58 sweepable orders on DEV Aiven), so it is capped at
    **25 orders per tick** — each swept order costs an inventory release (TCP)
    plus a cancel event (RMQ), and the connection-capped Aiven tier should not
    take that as one burst.
  - Verified on the running dev stack, no process restart involved in the
    recovery: COD order → 201 with the outbox row committed and marked
    published; `docker stop rabbitmq` → order still 201, row `published_at
    NULL`, `attempts 1`, `last_error "RabbitMQ publisher unavailable"`;
    `docker start rabbitmq` → the poller delivered the same row ~60s later with
    `last_error` cleared. Orders suite 77 tests, full suite 31/288 green.

- **IDLEAK-01 / ENVELOPE-01 / ENUM-MSG-01 — the last three cosmetic-but-real
  defects from the prod sweep (2026-08-13).** One batch, three independent
  fixes, all release class **B** (no current FE reads any of the three).
  - **IDLEAK-01 (PRODTEST-0806 #4)** — four places still shipped an internal
    numeric row id on a PUBID domain. `GET /api/products/:id/stock-check`
    returned inventory's echo of the numeric `productId` it was queried with;
    it now returns the opaque id the caller asked about
    (`{...stock, productId}`, `product.service.ts`). Return-request
    `reviewedBy` and risk-feedback `moderatorId` were simply missing from the
    two `exposeUserReferences` key sets — the return-request column is
    `reviewedBy`, not the `reviewerId` that was listed, so adding one key fixed
    all four return-request paths at once (create / mine / managed / review).
    `SOCIAL_MESSAGE.POST_NOT_FOUND` and `COMMENT_NOT_FOUND` stopped being
    interpolating functions: the social service only ever sees the internal
    numeric id (the gateway resolves `post_…`/`cmt_…` before the TCP hop), so
    the id in the message text was a leak by construction and the text carries
    no id at all now (14 call sites). Two items on the snapshot list were
    verified already fixed and were stale, not re-fixed: review-create `userId`
    (REVIEW-ID-01) and the notification message text (`orderLabel` is
    publicId-safe). Two more — `submittedBy` on pending brands/categories and
    analytics `topProducts[].productId` — are **deliberately deferred**: both
    have a live FE consumer typed `number` (`PendingBrandsPage.tsx:101` renders
    `#{submittedBy}`), which makes them release class **C**, and shipping them
    inside this batch would have held the whole tree.
  - **ENVELOPE-01 (#5)** — `HttpExceptionFilter` fell back to
    `exception.constructor.name` for the envelope's `error` label. Because
    `MicroserviceErrorHandler` rebuilds a propagated error as a bare
    `new HttpException(message, status)`, every error crossing a TCP hop
    reported `"error":"HttpException"` while the identical gateway-local error
    reported `"Not Found"`. The filter now derives the label from the status
    itself (`HttpStatus[404]` → `NOT_FOUND` → `Not Found`) and accepts an
    upstream label only when it is already a reason phrase — a class name
    (`…Exception`/`…Error`) is an internal detail and gets dropped. The
    production 500 override was unified onto the same phrase so prod and dev no
    longer disagree (`"InternalServerError"` vs `"Internal Server Error"`); it
    had no consumer in either repo.
  - **ENUM-MSG-01 (#6)** — `@IsEnum(["approve","reject"])` on the brand and
    category review DTOs rendered `"action must be one of the following
    values: "` with an empty list, because `class-validator` reads enum
    *values* off an object, not an array literal. Swapped to `@IsIn([...])`.
  Verified at runtime against the local gateway (admin cookie): stock-check →
  `"productId":"prod_ffc802c681d211f1"`; `GET /api/order/return-requests` → all
  four rows `"reviewedBy":"usr_…"`; risk feedback → `"moderatorId":"usr_…"`;
  `GET /api/social/posts/post_0000000000000000` (and its `/comments`) →
  `"Post not found"`; propagated 404 → `"error":"Not Found"`, gateway-local 400
  → `"Bad Request"`, duplicate register → `"Conflict"`; brand review with
  `action:"bogus"` → `action must be one of the following values: approve,
  reject`. Change-impact review: `SOCIAL_MESSAGE` has no caller outside
  `social.service.ts`; `reviewedBy` exists only on return-requests and
  `moderatorId` only on risk feedback, so neither key-set addition can rewrite
  an unrelated field; `checkProductStock` has exactly one caller; the storefront
  API client reads only `message` + HTTP status from an error body and the GHN
  console never reads `error` either, so the filter change is invisible to both.
  `tsc --noEmit` clean, eslint clean, Jest 31 suites / 284 tests green.

- **GHN-CREATE-01 — order create no longer books an undeliverable address
  (2026-08-13).** Closes PRODTEST-0806 defect #2 and the hole GHN-DIST-01 left
  open on purpose. `POST /api/order` priced shipping through
  `getShippingFeeOrZero()` (`apps/orders/src/orders.service.ts`), which caught
  **every** GHN preview error and returned `0`. So an address GHN cannot deliver
  to produced a `201`: the buyer was charged no shipping, the COD
  `createShippingOrder` leg then failed into a swallowed `logger.error`
  (`ghnOrderCode: null`), and the seller's `ready-to-ship` — which runs the same
  `buildShippingOrderBody` validation — rejected that order forever. Cancel was
  the only exit, and the buyer only found out after paying attention to a stuck
  order. The fix is three lines: rethrow `BadRequestException`, keep swallowing
  everything else. That split is exactly the refusal/outage classification
  RESIL-01 already built into `toGhnDomainError` — a refusal (unknown district,
  ward from another district, unresolvable free-text, non-operational 4xx) is
  **deterministic**, because preview and waybill create share one body builder,
  so an address that fails here could never have produced a waybill; an outage
  (down, timeout, 5xx/401/403/429, circuit open → 503/500) says nothing about
  the order, so it stays fail-open at fee 0 and `readyToShip` cuts the waybill
  on retry (`if (!order.ghnOrderCode)` — that recovery path already existed,
  which is why only the create half needed fixing). Placement matters and was
  verified, not assumed: the fee is priced **before** `reserveOrderItems()` and
  before the order transaction on both the single-seller and the multi-seller
  path, so a rejected checkout leaves zero reserved stock and zero rows —
  nothing to compensate. Side effect worth having: `POST /api/order` and
  `POST /api/order/shipping-fee` now return the same status and the same message
  for the same address, instead of the fee endpoint 400ing while create answered
  201. Blast radius checked at runtime rather than reasoned about: free-text
  callers (ids omitted) can now 400 where they used to get a fee-0 order, but
  only when `resolveAddressToGhnIds` matches nothing — and that is unreachable
  from the storefront, since `user_addresses` carries NOT NULL `district_id` +
  `ward_code`, so checkout always sends ids; a *valid* free-text address still
  resolves, still gets quoted (real non-zero fee `46207`) and still gets a live
  waybill. **Verified (local, dev Aiven + live GHN sandbox):** unknown district
  `999999` → **400** `"GHN does not know district 999999 …"`; ward `20308` under
  district `1442` → **400** `"Ward 20308 does not belong to GHN district 1442 …"`;
  unresolvable free-text → **400** `"Cannot resolve province …"`; control
  `1442`/`20110` → **201** with `ghnOrderCode: "L8V7XL"`; valid free-text → **201**
  with `ghnOrderCode: "L8V7XF"` and `shippingFee: 46207`; multi-seller (2 sellers)
  with the bad district → **400**. Stock proves the no-compensation claim:
  115 → 113 across the batch, exactly the two successful orders, and the
  multi-seller products stayed at 98/30 after their rejection — no reservation
  leaked, no phantom order in the buyer's list. tsc/eslint clean, Jest **31
  suites / 284 tests** (+3: refusal aborts before reserve, outage still places
  the order, multi-seller refusal aborts before reserve). Class **B** — the
  current FE already handles a 400 at checkout and already gets one from the fee
  endpoint it calls first, so no deploy window shows a user anything wrong.
  Recorded in `frontend-handoff.md` (GHN-CREATE-01) and `known-behaviors.md`.

- **SOCIAL-AUTHOR-01 — comments and replies carry `author` (2026-08-13).**
  The FE agent reported that `GET /api/social/posts/:id/comments` and
  `GET /api/social/comments/:id/replies` returned only `userId`, so
  `CommentNode.tsx` rendered a literal `Người dùng #usr_xU2Q7pGhhFpduGWz` to real
  users while the post above it showed a proper username — and it could not fix
  this client-side without one profile fetch per comment. Posts already embed
  `author` in the gateway (`fetchAuthorMap()`), so the fix is to run the same
  embed over the comment payloads: new `attachCommentAuthors()` +
  `collectCommentAuthorIds()` / `decorateCommentNodes()` in
  `apps/gateway/src/social/social.service.ts`, wrapped around the TCP result of
  `createComment`, `getComments`, `createReply` and `getReplies` — before
  `exposeReferences`, so `author.id` comes out as the opaque `usr_` id like
  everywhere else. **One** user-service call covers the entire payload: the
  helper walks the whole reply tree collecting ids into a `Set`, then resolves
  them in a single batched `GET_USERS_BY_IDS`, so the cost is flat in the number
  of comments (the FE's explicit requirement). It handles all shapes the social
  service returns — the `PaginatedResponse` envelope (decorates `data[]`, leaves
  `total/page/limit/totalPages/hasNext` untouched), the nested tree from
  `findDescendantsTree` (recurses `children[]` to any depth), and a single
  freshly created node. Change-impact review found one gap the four self-test
  curls did not: a created reply embeds the `parent` comment it answers, which
  had the same missing `author` one level up — now decorated too (`CommentNode`
  in `social.types.ts` carries both `children?` and `parent?`). Degrades the way
  posts already do: `fetchAuthorMap` swallows a user-service failure and returns
  an empty Map, so an unreachable user service yields `author: null` rather than
  failing the comment read; a deleted author is `null` for the same reason.
  Verified live end-to-end (create comment 201, create reply 201, list 200,
  reply tree 200 with `author` on root + child + grandchild, and `parent.author`
  on a created reply), plus a new spec
  `apps/gateway/src/social/social-comment-author.service.spec.ts` (5 tests)
  pinning list/tree/parent decoration, the *fixed* call count, and the
  `author: null` degrade. Jest **31 suites / 281 tests**. Release class **B** —
  purely a new field on existing items; the current FE keeps working.

- **GHN-DIST-01 — an unknown district no longer prices as "free" (2026-08-13).**
  The FE agent reported `POST /api/order/shipping-fee` answering
  `201 { shippingFee: 0 }` for `toDistrictId: 999999`, and was explicit that this
  is not the closed `shippingFee: 0` question (GHN-ADDR-01) but the *status code*:
  with a 201 the storefront treats the address as shippable and lets the order
  through, and the failure only surfaces later at waybill create. Two direct GHN
  probes found the asymmetry that makes a fix cheap: `/v2/shipping-order/preview`
  answers `200 total_fee: 0` for `to_district_id: 999999` (lax), while
  `/master-data/ward?district_id=999999` answers `400 "District ID khong ton
  tai"` (strict). So GHN *can* validate our input — just not on the endpoint we
  were calling. New `assertLocationExists()` (`apps/orders/src/ghn/ghn.service.ts`)
  runs one ward lookup and maps an explicit GHN 400 → `DISTRICT_NOT_FOUND`, a
  ward missing from the district's list → `WARD_NOT_IN_DISTRICT` (both new in
  `libs/constant/response-message.constant.ts`, both `BadRequestException`). It is
  called from **one** place — the `resolvedIds` branch of
  `buildShippingOrderBody` — which is the shared body builder for BOTH
  `previewShippingFee` and `createShippingOrder`, so the fee quote and the waybill
  agree by construction; the free-text branch needs nothing because
  `resolveAddressToGhnIds` only ever yields ids GHN gave us. The lookup rides the
  existing 24h ward cache, so steady state costs zero extra GHN calls.
  **Deliberately fail-open**: only an explicit GHN 400 rejects — outage,
  circuit-open, timeout, or an empty ward list log a warn and let the quote
  through, because validation is an input check, not a health gate, and a GHN
  outage must never start rejecting addresses that worked yesterday. Verified on
  local runtime: bogus district → `400 "GHN does not know district 999999 — pick
  a district from GET /api/shipping/districts"`; valid `1442`/`20110` control →
  `201 {"shippingFee":0,"expectedDeliveryTime":"2026-08-13T16:59:59Z"}`;
  cross-district ward → `400 "Ward 20308 does not belong to GHN district 1442"`.
  tsc/eslint clean; jest 30 suites / 276 tests (+4: unknown district, cross-district
  ward, master-data down still quotes, empty ward list still quotes — the existing
  spec had to grow an `httpService.get` mock, since without it the new call throws
  a `TypeError` that `isGhnOutage()` counts toward the circuit breaker).
  **Change-impact review:** `assertLocationExists` also gates `createShippingOrder`
  at ready-to-ship, a leg no curl reached, so every stored pair was checked against
  GHN directly — 18 orders, 5 distinct pairs, 4 pass. The one rejecting pair
  (district `1485` + ward `1A0807`, orders 128/129) is bad synthetic data, not a
  false positive: both are `canceled` with `ghn_order_code: null`, created by a
  "Local Probe" address whose free text says *Hai Bà Trưng* while `1485` is *Cầu
  Giấy* and `1A0807` is *Phường Mai Động* in district `1490`. No live path
  re-validates a canceled order, and no real FE selection can produce that
  mismatch (the ward dropdown is scoped to the chosen district). Known asymmetry
  left alone on purpose: `getShippingFeeOrZero()` still swallows this 400 so
  `POST /api/order` books a bogus district at fee 0 — that is the pre-existing
  PRODTEST-0806 #2 gap, not this one. Release class **B**: the FE already speaks
  400 here (RESIL-01) and asked for it.

- **RET-NUM-01 — `refundAmount` is a number (2026-08-13).** The FE agent reported
  return requests serializing `"refundAmount": "45000.00"` while
  `src/types/order.ts:61` declares `refundAmount: number | null` — the type was
  lying, and the three render sites only looked right because each wraps
  `Number(...)`. Same root cause as ORDER-SHAPE-01's `items[].price`: mysql2
  hydrates `DECIMAL` as a string. Fix is one line —
  `transformer: decimalToNumber` (already in `@app/common`) on
  `OrderReturnRequest.refundAmount` (`apps/orders/src/entity/`) — which covers
  every read path at once, since they all hydrate the same entity. Verified on
  local runtime: `GET /api/order/return-requests` (admin) → `refundAmount 357
  number`, `/return-requests/mine` (buyer) → `6800 number`, pending/rejected rows
  still `null`. tsc/eslint clean. Release class **B**: `Number(45000)` and
  `Number("45000.00")` are the same value, so the FE's existing wrappers keep
  working through the deploy — nothing breaks in the window, and the FE can drop
  them whenever it likes.

- **ORD-RBAC-01 — the seller's manual ship/deliver/complete path is gone
  (2026-08-13).** The FE agent asked for a 403 on
  `PATCH /api/order/:id/{ship,deliver,complete}` for role `shop`. The open
  question was whether removing it would strand orders whose GHN webhook never
  fires — the reason the path existed. Reading `readyToShip` settled it: it
  refuses to leave CONFIRMED without a GHN waybill ("never advance to PROCESSING
  without a waybill — that strands the order"), so **every** order those three
  routes can reach already has one, and the previously-recorded suggestion to
  "gate the routes on `ghnOrderCode !== null` instead of on role" was a no-op —
  that condition is always true there. With the waybill guaranteed, the carrier
  is the only correct writer of the remaining statuses: a hand-set status makes
  the local order disagree with GHN, and a hand-set *terminal* status makes the
  order deaf to the webhook that follows (`applyGhnStatus` ignores terminal
  orders). It was also a money path — COD stamps `paidAt` in
  `finalizeOrderCompletion`, so a seller could certify collection without
  collecting, and start the buyer's return window early. `advanceOrderStatus`
  (`apps/orders/src/orders.service.ts`) now throws
  `ForbiddenException(ORDER_MESSAGE.SELLER_CANNOT_ADVANCE)` when `!isAdmin`,
  **before** loading the order (so a seller gets 403 even for a bad id — no
  existence oracle); the ownership lookup it replaced is dropped from this path
  only (`getSellerProductIds`/`verifySellerOwnsOrder` still serve
  `getSellerOrderDetail`, return review, and the seller order list).
  `SELLER_FORWARD_TRANSITIONS` → `ADMIN_FORWARD_TRANSITIONS` and the log line now
  says "manually by admin". Stranding is covered by the shipping console the GHN
  frontend already drives: `POST /api/order/admin/ghn/orders/:id/sync` and, in
  demo mode, `.../demo-status`. Blast radius checked: no other caller advances an
  order — the only other writer of COMPLETED is the GHN webhook path, untouched;
  the three ORD-GUARD-01 specs that exercised this path as a seller now pass
  `isAdmin: true` (they test the payment guard, not RBAC); `confirm` and
  `ready-to-ship` still accept `shop`. Verified on local runtime: shop `test1`
  → **403** on all three routes with the new message, admin `testadmin` → **200**
  `status:"shipped"` on the same order. tsc clean, eslint clean, jest 30 suites /
  272 tests (one new: "forbids a seller from advancing, without touching the
  order"). **Release class B, not C** — the rule table calls a guard that turns
  200 into 4xx class C, but no shipped frontend calls these routes: the storefront
  has three dead wrappers in `src/api/orders.ts` with zero call sites and its
  `SellerActionKind` is `'confirm' | 'ready-to-ship'`, and the GHN console only
  uses `/admin/ghn/*`. Recorded in `frontend-handoff.md` so the storefront deletes
  the dead wrappers.

- **PATCH-ATOMIC-01 — a failed stock edit no longer half-applies a product edit
  (2026-08-12).** The FE agent asked, as the open half of P0-03, whether
  `PATCH /api/products/:id` is a transaction when the inventory leg fails: if it
  is not, one bad save leaves a renamed/repriced product whose stock never moved,
  and the form silently disagrees with the DB. It is not, and it cannot be —
  products are MySQL, inventory is a different service on Postgres, so the two
  writes can never share a transaction. What could be fixed is *when* the
  inventory leg is allowed to fail. `updateProduct()`
  (`apps/gateway/src/product/product.service.ts`) now splits the old
  `syncInventoryStock()` into a read half (`resolveStockSyncTarget`) that runs
  **before** the product write and a write half (`applyStockSync`) that runs
  after. So the failures that actually happen in practice — inventory down,
  unreachable, no base row — abort the PATCH with nothing committed, instead of
  committing every product field and then answering 502. Only a failure of the
  inventory write itself can still half-apply, and that leg already restores the
  stock mirror. Behaviour otherwise identical: same status codes, same
  warn-and-skip for SKU-matrix/row-less products, same no-op when the stock is
  already in sync, same round-trip count.
  - **Verified live (dev, gateway 3000).** Happy path: `PATCH` with
    `{name, stockQuantity:73}` → 200, product 73 **and** inventory row 38 → 73.
    Abort path: inventory process killed → same PATCH with
    `{name:"MUST NOT PERSIST", stockQuantity:999}` → **502**, and `GET` still
    returned the previous name and `stockQuantity:73` — nothing written.
    Inventory restarted, values restored to `JBL Flip 6` / 70 on both sides.
    `tsc --noEmit` clean, eslint clean, jest **30 suites / 271 tests** green
    (+1 new regression test asserting the product write never fires when the
    pre-flight read throws).
  - The full failure matrix (which step leaves what behind, including the
    separate `skuList` transaction) is documented in `known-behaviors.md` →
    PATCH-ATOMIC-01. FE keeps its `onError` invalidate/refetch mitigation — a
    failed PATCH still does not mean "nothing changed".

- **BATCH-0811 + BATCH-0812 released to prod (2026-08-12).** Both sweep batches
  cleared the release gate once the storefront and GHN-console agents flipped
  their cells, and are now on `main` (`26762ca`) and deployed. Verified on prod:
  `GET /api/order/seller` returns joined `items` with `price` as a **number**
  and the new `paidAt` field. The `⏳ PENDING RUNTIME TEST (MEDIA-ORPHAN-01)`
  prod sweep is closed as a no-op — `GET /api/social/posts` on prod returns
  `total: 0`, so there are no Cloudinary URLs there to check.

- **GHN console batch: the shipping console can act again, and stops leaking
  what it should not (2026-08-12).** Five items the GHN-console FE agent filed
  after testing against prod (`../.agent-local/backend-handoff.md`). All five
  are verified on dev; the tree is class C and HELD behind the release gate.
  - **GHN-ACT-01 — every fresh order showed `availableActions:["read","history"]`,
    so the console was read-only in practice.** Two independent causes.
    (a) `getAvailableShippingActions()` (`apps/orders/src/orders.service.ts`
    ~:1909) never listed `PENDING`, but the waybill is bought *during checkout*
    — so a just-placed order sits at `pending` locally while GHN already holds
    it at `ready_to_pick`, which is the *widest* editable window there is.
    `PENDING` now counts everywhere `CONFIRMED` does: `cancel` and
    `update_cod`/`update_receiver`. `sync` was already available; `return`
    deliberately still starts at `SHIPPED`. (b) The list was role-blind, so a
    `logistics_operator` was advertised `sync`/`cancel` and then got a 403 from
    the guard. The gateway now narrows it per caller —
    `filterShippingActions()` in `apps/gateway/src/order/order.service.ts` keeps
    only `READ_ONLY_SHIPPING_ACTIONS` unless the caller holds
    `shipping update:any`. The orders service stays purely state-based; role is
    a gateway concern.
  - **GHN-RAW-01 — `ghnDetail.raw` forwarded GHN's ~123-key detail verbatim.**
    That put `shop_id`, `client_id`, every `*_warehouse_id`, `created_ip` /
    `updated_ip`, `created_employee` / `updated_employee`, `_id`, `soc_id`,
    `transaction_ids`, `internal_process`, `hub_designation_log`, `sort_code`,
    `seal_code`, `*_station_id` and the pricing-config ids on a
    browser-reachable response — `shop_id` in particular is half of what an
    attacker needs to talk to GHN as us. `sanitizeGhnRawDetail()`
    (`apps/orders/src/ghn/ghn.service.ts`) rebuilds `raw` from an **allow-list**
    (not a deny-list: GHN adds fields without notice, and a new one must not
    leak by default), and rebuilds nested `log[]`/`items[]` entry by entry
    because they carry warehouse ids of their own. Safe at source — grep
    confirms nothing internal reads `.raw`; the console-facing scalars
    (`totalFee`, `codAmount`, receiver fields) are mapped at the top level of
    `GhnOrderDetail` and untouched.
  - **GHN-HIST-01 — the console timeline showed numeric internal ids.**
    `actorId` now goes through the gateway's existing `exposeUserReferences`
    (→ `usr_…`), and every persisted GHN message names the order the way HTTP
    does (`NO_GHN_ORDER_CODE`, `GHN_ACTION_NOT_ALLOWED`,
    `GHN_STATUS_TERMINAL_IGNORED`, `GHN_STATUS_STALE_IGNORED`,
    `GHN_STATUS_CONCURRENT_SKIPPED` → `order.publicId ?? String(order.id)`).
    Rows written before this change keep their numeric text — the fix is
    forward-only, not a backfill. The 404 path needed nothing:
    `resolveOrderId()` already reports the public id it was given.
  - **GHN-ENUM-01 — a typo'd filter returned `200` + an empty list**, which the
    console cannot distinguish from "no such orders". `status` and `ghnStatus`
    on `AdminGhnOrdersQueryDto` were bare `@IsString()`; they are now `@IsIn`
    over `ORDER_STATUS_VALUES` and the new `GHN_STATUS_VALUES`
    (`libs/constant/shipping.constant.ts` — the gateway must not import from
    `apps/orders`). `GHN_STATUS_VALUES` is a superset of both `mapGhnStatus()`'s
    vocabulary and `DEMO_GHN_STATUSES`, so nothing the system can *record* is
    rejected as a filter.
  - **GHN-RBAC-01 — `logistics_operator` could read the money.** Option A
    (user's call): the route still answers `200` for every shipping role, but
    the monetary fields are **omitted** for callers holding neither
    `order read:any` (admin) nor `shipping update:any` (`shipping_manager`) —
    `summary.totalRevenue`, `summary.averageOrderValue`,
    `revenueOverTime[].revenue`, `topProducts[].revenue`. Omitted, not zeroed:
    a `0` is indistinguishable from "we really earned nothing" and the console
    would render it as fact. `stripRevenue()` rebuilds the payload field by
    field, so a money field added upstream later cannot leak by default. The
    non-throwing grant check is `hasPermission()`
    (`apps/gateway/src/common/rbac/has-permission.util.ts`), reusing the same
    `ac` grants object `RoleAuthGuard` already imports.
  - **Verified on dev** (`shipmgr_test` / `logistics_test` / `testadmin`; 50/50
    jest in `orders.service.spec.ts`; tsc + eslint clean): 7 `pending` orders
    with waybills now list `sync,cancel,update_cod,update_receiver` for a
    manager and `read,history` for an operator on the *same* rows;
    `POST …/update-cod` on a `pending` order → `201` (39 → 39, no value change)
    where it used to be a 400, and the same call as `logistics_operator` → 403,
    so the advertised list now matches enforcement; `POST …/cancel` on a
    `pending` order → `201` `pending → canceled` with an `action` history row,
    and the order correctly falls back to `read,history,sync`; `raw` returns 43
    allow-listed keys with **zero** of the 15 probed leak keys; a freshly
    written history row reads `"Ignored GHN status \"cancel\" for terminal order
    ord_516a8c3e816611f1"` with `actorId: usr_60ccc36681c411f1`;
    `?status=bogus` and `?ghnStatus=shiped` → `400` naming the accepted values
    while `?ghnStatus=ready_to_pick` still returns rows; analytics for
    `logistics_operator` has `summary` keys `completedOrders,totalOrders` and no
    `revenue` anywhere, while manager and admin keep the full payload.
  - **Not in scope, deliberately:** the seller manual ship/deliver/complete path
    (ORD-RBAC-01 — an open product decision, see `snapshot.md`), and
    `topProducts[].productId`, which is still numeric (PRODTEST-0806 defect #4).

- **MEDIA-ORPHAN-01: post media cleanup only destroys an asset no row still
  references, and the dead dev post URLs are gone (2026-08-11).** FE reported
  four post rows whose `imageUrls` pointed at Cloudinary assets that answer
  **404** — a broken image plus a wasted request and a console error on every
  feed load — and asked whether SEC-M7's orphan cleanup had destroyed assets
  that were still in use.
  - **Answer: no, SEC-M7 was not the cause.** The only destroy path is
    `destroyDroppedMedia()`, and it only ever passed URLs that the *saved or
    deleted row itself* no longer carried. Evidence: all five dead URLs were
    still referenced by their own live posts (so nothing had "dropped" them),
    and the Cloudinary Admin API listed exactly **one** asset under
    `trybuy/posts` — the dev cloud had been purged wholesale at some point. The
    URL shapes confirm it independently: `trybuy/posts/trybuy/posts/…` (doubled
    folder), `undefined_6OyymN8jZY.png`, and a hand-written `17_mine.jpg` are
    artifacts of an old FE upload bug and of manual seeding, not of a destroy.
    Nothing in `scripts/seed/` or `database/` references them.
  - **A real (narrow) hazard did exist, and is now closed.** `imageUrls` is
    client-supplied, so the same uploaded URL can legitimately sit on more than
    one post (a re-post, or the same photo attached twice). Editing or deleting
    *one* of those posts would have destroyed the asset out from under every
    other post still showing it. `apps/social/src/social.service.ts` now routes
    all three call sites (`editPost`, `deletePost`, moderation delete) through
    `destroyDroppedMedia()` → `destroyUnreferencedMedia()`, which re-queries
    `posts` for each dropped URL (`post.videoUrl = :url` OR
    `JSON_CONTAINS(post.image_urls, JSON_QUOTE(:url))`, `LIMIT 1`) and destroys
    only the URLs with **zero** remaining references. It runs after the caller's
    own commit, so the edited/deleted row can no longer match itself, and it is
    wrapped so a failed reference check logs a warn and destroys **nothing** —
    cleanup stays best-effort and can never surface on the mutation.
  - **Live proof of both branches** (real 1×1 PNG uploaded through the signed
    flow as user 17 → `trybuy/posts/17_OwtPJaTdAJ`, attached to two posts):
    delete the first post → delivery URL still **200** (shared asset preserved —
    this is the case that previously destroyed it); delete the second post →
    Cloudinary Admin API `404 Resource not found` (true orphan destroyed).
  - **Data half (DEV):** 5 dead URLs across posts 5, 6, 7 (two) and 14 were
    verified 404 one by one, then their `posts.image_urls` set to `NULL` (all
    four rows had no surviving image). Re-probe of every Cloudinary URL in the
    `posts` table now returns a single row — post 15's `20_4u4glh7.png`, **200**.
    No 404-bound post media remains on dev.
  - **Prod not swept** — the EC2 was in its stopped window and both `/live` and
    the posts endpoint timed out. Prod runs a separate Aiven DB, so it needs its
    own pass; recorded as `⏳ PENDING RUNTIME TEST (MEDIA-ORPHAN-01)` in
    `snapshot.md` with the exact steps.
  - Validation: `tsc --noEmit` clean, prettier + eslint clean, jest 30 suites /
    270 tests green.

- **ORDER-SHAPE-01: order items are the same shape on every path — `confirm`
  returns them, `price` is always a `number`, and the seller list stops
  reporting `items: []` (2026-08-11).** FE reported that
  `PATCH /api/order/:id/confirm` answered with `"items": []` on an order that
  had one item, while `PATCH /api/order/:id/ready-to-ship` returned
  `items[0].price` as the **string** `"15000.00"` where `POST /api/order`
  returned the **number** `15000` for the same row.
  - **`confirmOrder` now loads `relations: ["items"]`**
    (`apps/orders/src/orders.service.ts` ~:2728). It was the only lifecycle
    transition that did not — `readyToShip`, `advanceOrderStatus` and
    `getSellerOrderDetail` all did. An empty `items` array reads as "this order
    lost its items", which is worse than omitting the key.
  - **`OrderItem.price` got `transformer: decimalToNumber`**
    (`apps/orders/src/entity/order_item.entity.ts`). The order entity already
    used that transformer on `total`/`codAmount`/`shippingFee`/`discountAmount`;
    the item price was the one money column left raw, so mysql2 hydrated it as
    `"15000.00"` on **every** read path (GET order, buyer/seller list, seller
    detail, ready-to-ship) while `POST /api/order` — which returns the in-memory
    entity it just saved — returned a real number. One transformer fixes all of
    them at once. Writes are unaffected (`to` passes the value through) and the
    arithmetic callers were already `Number()`-guarded.
  - **The seller order list joins its items.** `getOrdersBySeller()` built its
    query without `leftJoinAndSelect("order.items")`, so `GET /api/order/seller`
    returned `items: []` for every row — and the gateway's product-image/SKU
    enrichment for that list (`buildProductMap` + `decorateItem`) was dead code.
    The buyer list (`getOrdersByUser`) always loaded items; this closes the
    asymmetry. Verified the join does not break pagination: 32 orders, 32 unique
    ids, 3 of them multi-item, `total` unchanged.
  - **`image` alongside `productImage` is deliberate, not a duplicate** — see
    `known-behaviors.md`. `productImage` is the raw purchase-time snapshot
    (null on pre-P2-02 orders); `image` is that snapshot with a live-product
    fallback, so they only *look* identical on recent orders.
  - Verified live: `POST /api/order` → `price: 299` (number) →
    `PATCH …/confirm` → 200 with one decorated item, `price` number →
    `PATCH …/ready-to-ship` → 200, `price` number, waybill `L89XNE`;
    `GET /api/order/:id`, `GET /api/order/seller/:id` and
    `GET /api/order/seller` all report `typeof price === "number"`.
    tsc + eslint clean, jest 30 suites / 270 tests green.

- **INV-CONTRACT-01: `PUT /api/inventory/:id` accepts `sku`, and the inventory
  error messages stop leaking the numeric product id (2026-08-11).** FE's
  product-listing flow issued three requests after `POST /products` and two of
  them failed: `POST /api/inventory` → 409 `"Inventory for product ID 30
  already exists"` and `PUT /api/inventory/:id {sku, availableStock}` → 400
  `"property sku should not exist"`. The seller saw "tạo thất bại" over a
  product that had in fact been created.
  - **`sku` is now an optional, updatable field** on `UpdateInventoryDto`
    (gateway DTO + `apps/inventory/src/inventory.types.ts`), `@IsNotEmpty`
    `@MaxLength(100)` to match the column. Rejecting the very field the
    resource's own `GET` returns was the defect; accepting it makes the
    read-modify-write round trip work. `inventory_v2.sku` is `unique`, so
    `update()` now catches the constraint violation and answers **409**
    `SKU_ALREADY_EXISTS` instead of letting the driver error surface as a 500.
  - **Numeric product id no longer leaks.** `INVENTORY_MESSAGE
    .ALREADY_EXISTS_FOR_PRODUCT` / `.NOT_FOUND_BY_PRODUCT` were widened to
    `number | string`, and the gateway's `hideInternalProductId()` re-renders
    exactly those two messages with the `prod_…` id the caller sent. It matches
    the **exact rendered string** rather than regex-replacing digits, so no
    other message — and no other number inside one — is touched. Applied to
    `create()` and `findByProductId()`, the two paths that resolve a public id
    to an internal one. The inventory service itself keeps building messages
    from the numeric id: it has no other id to use.
  - **Contract answer for FE (no code change):** `POST /api/products` **always**
    creates the base inventory row for a non-`skuList` product, and rolls the
    product back if that fails — so a 201 guarantees the row exists and FE's
    `POST /inventory` + `PUT /inventory` pair is pure overhead. A `skuList`
    product gets one row per SKU asynchronously via `sku_upserted`.
  - **Verified.** tsc/eslint clean; Jest 30 suites / 270 tests green. Live:
    `PUT /api/inventory/47 {sku:"SNY-WF1000XM5", availableStock:59}` → 200 (was
    400); rename to `SNY-WF1000XM5-TMP` → 200 with the new value, restored
    after; rename onto another row's sku → **409** `"Inventory with sku
    XM-RBUDS5-BLK already exists"`; `POST /api/inventory` on an existing
    product → **409** `"Inventory for product ID prod_ffc7fb1381d211f1 already
    exists"`; `GET /api/inventory/product/prod_ffc802c681d211f1` (product with
    no row) → **404** `"Inventory for product prod_ffc802c681d211f1 not
    found"`.

- **NOTIF-LIFECYCLE-01: sellers now hear about orders, buyers now hear about
  every status move, and all order notifications carry the public id
  (2026-08-11).** FE filed two 🔴/🟡 reports: a seller got NO notification when
  an order arrived or was canceled (the seller dashboard had nothing to react
  to), and a buyer got nothing between `order_created` and the terminal
  `payment_completed` — `confirm` and `ready-to-ship` were silent. A third
  report noted the message text embedded the internal `#38` while every other
  field on the payload was a `ord_` public id.
  - **New event** `EVENT.ORDER_STATUS_CHANGED_EVENT = "order.status_changed"`
    (`libs/common/src/constants/event.ts`). One generic event, not one per
    status — the consumer decides what is worth telling a user. Payload
    `{orderId, publicId, userId, sellerId, status, previousStatus}` carries
    everything the notification service needs, so it makes no TCP round trip
    back to orders. `ORDERS_EXCHANGE` is a **fanout**, so no binding change was
    needed; the three consumers with no matching `@EventPattern`
    (inventory/payments/rewards) nack no-requeue and discard, exactly as they
    already do for `order.return_requested` (verified: every queue
    ready=0/unacked=0 after the full lifecycle run).
  - **Emitted from the four transition choke points** (`orders.service.ts`
    `publishOrderStatusChangedEvent()`): `confirmOrder` (PENDING→CONFIRMED),
    `readyToShip` (CONFIRMED→PROCESSING), `advanceOrderStatus` (the manual
    seller path) and `applyGhnStatus` (the GHN webhook). Publish is
    best-effort — null-channel warn + try/catch — so a broker outage can never
    fail a transition that already committed. `applyGhnStatus` is guarded by
    `if (mappedStatus !== OrderStatus.CANCELED)` because
    `finalizeGhnCancellation` publishes `order_canceled` itself; without the
    guard a GHN cancel would notify the buyer twice. `advanceOrderStatus`
    publishes **after** `finalizeOrderCompletion`, matching the webhook path, so
    the buyer is never told "delivered" before the COD payment is recorded.
  - **Consumer** (`apps/notification/src/notification.controller.ts`).
    `handleOrderCreated` and `handleOrderCanceled` each gained a seller leg
    (`new_order` "Bạn có đơn hàng mới … cần xác nhận" / `order_canceled` "…
    không cần chuẩn bị hàng"), skipped when `sellerId === userId`. New
    `handleOrderStatusChanged` maps status → Vietnamese message for
    `confirmed|processing|shipped|delivering|completed` and returns `null` for
    anything else (unknown statuses ack and drop rather than dead-letter).
    Notification `type` is `order_<status>`, so the FE gets
    `order_confirmed`/`order_processing`/`order_shipped`/`order_delivering`/
    `order_completed` alongside the existing types. The gateway WS push
    controller has no type filter, so all of these push live with no FE change.
  - **Email volume** was the one thing the Change-Impact Review changed after
    the fact: mailing all five moves is spam. `EMAILED_STATUSES` gates email to
    `shipped|delivering|completed` — in-app + WS still fire for all five. That
    also closes the **F7 follow-up** (shipping-milestone emails), which was
    waiting on exactly these events.
  - **Public id in message text.** New `orderLabel(orderId, publicId)` renders
    `#${publicId ?? orderId}`; every order notification (`order_created`,
    `payment_completed`, `order_canceled`, the three return handlers and all
    five new ones) now emits `#ord_…`. The numeric fallback only applies if a
    pre-PUBID order somehow lacks a public id.
  - **Verified.** tsc/eslint clean; Jest 30 suites / 270 tests green — three
    `toHaveBeenCalledTimes(1)` publish assertions in `orders.service.spec.ts`
    were replaced with a `publishedEventNames()` helper asserting
    `[payment_completed, order.status_changed]` in order, which is what caught
    the pre-settlement ordering bug. Live on local: `ord_Gb1S3URe7EylR3Un`
    walked confirm → ready-to-ship → ship → deliver → complete (all 200) and
    produced, newest-first, `payment_completed`, `order_completed`,
    `order_delivering`, `order_shipped`, `order_processing`, `order_confirmed`,
    `order_created`, every message carrying `#ord_Gb1S3URe7EylR3Un`; a buyer
    cancel produced the seller "không cần chuẩn bị hàng" line and exactly ONE
    buyer `order_canceled` (proving the CANCELED guard).
  - Residual (deliberate) behaviour recorded in `known-behaviors.md`: if the
    seller leg throws, the requeue can re-deliver and duplicate the buyer
    notification.

- **STOCK-SYNC-01: `PATCH /products/:id` now propagates `stockQuantity` to
  inventory, and a direct inventory edit now refreshes the product mirror
  (2026-08-11).** FE reported a silent data loss: editing stock on a product
  returned `200 {stockQuantity:150}` while `inventory.availableStock` stayed at
  100, and the seller's number was then overwritten back to 100 by the next
  `inventory.stock_changed` fanout.
  - **Cause.** Inventory owns stock; `products.stock_quantity` is only a mirror
    that the fanout refreshes (one-way, inventory → product). `updateProduct`
    wrote the mirror and nothing else, so the write was doomed from the moment
    it succeeded. `createProduct` already pushed the other way (it creates the
    base inventory row), so the update path was the odd one out.
  - **Fix, gateway side** (`apps/gateway/src/product/product.service.ts`).
    After the product row is updated, `syncInventoryStock()` reads the product's
    inventory rows (`inventory.get_by_product_ids` — the non-throwing batch
    read), picks the **base row** (`productSkuId == null`, the single row a
    simple product owns), and issues `inventory.update
    {id, update:{availableStock}}` when the value actually differs. A
    SKU-matrix product has no base row: it is logged at warn and skipped, since
    its stock lives per SKU and is maintained by `sku_upserted`.
  - **Rollback on failure.** If inventory refuses or is unreachable, the product
    row already holds the new number — leaving it there would recreate the exact
    desync. `restoreProductStockMirror()` writes the pre-edit value back
    (best-effort, never rethrows) and the original error surfaces, so the seller
    is told the stock did not apply instead of getting a 200 over a split state.
    Propagation runs **after** the product update, not before: a validation
    failure (duplicate SKU 409) is far likelier than an inventory outage, and
    propagating first would move stock while the seller believes the PATCH
    failed. `assertProductMutationAccess()` now returns the `ProductData` it
    already fetched (was `Promise<number>`) so the pre-edit stock is available
    without a second round trip; `deleteProduct`, the only other caller, was
    adapted.
  - **Fix, reverse direction** (`apps/inventory/src/inventory.service.ts`
    `update()`). `PUT /api/inventory/:id` never emitted `stock_changed`, so a
    direct stock edit left the catalog showing the old quantity until an order
    happened to move stock. It now emits — base rows only (a SKU row's stock is
    one variant's, not the product total) and only when the value changed. The
    PG `bigint` `product_id` arrives as a string, so it is `Number()`-normalized
    to match every other emitter.
  - **`InventoryData.productSkuId`** added to `product.types.ts` — the field the
    base-row check needs.
  - **Verified.** tsc/eslint clean; Jest 30 suites / 270 tests green including 4
    new ones (push, skip-when-in-sync, SKU-matrix left alone, mirror restored on
    inventory failure). Live on local against dev Aiven: PATCH 150 →
    `availableStock:150` with `reservedStock:3` untouched; PATCH 0 →
    `OUT_OF_STOCK`; PATCH 77 → 77/77; a non-stock PATCH issues no inventory
    write; `PUT /inventory/47 {availableStock:155}` → product mirror 155, and
    the public `GET /api/products/:id` returned the new number on the first read
    (no stale micro-cache window); SKU-matrix PATCH → 200 with SKU stocks 5/7
    unchanged; foreign seller → 403; delete probe → 204 then 404.

- **FE-inbox batch: public-id leaks, batch-read status, order-code search
  (2026-08-11).** Four FE-reported contract defects fixed in one sweep, plus one
  answered question.
  - **WISHLIST-ID-01** — `GET /api/products/wishlist` was the only catalog list
    returning `{"id":"29","publicId":"prod_…","userId":"1"}`, so the FE rendered
    `/product/29` and the detail route 400'd on it. Cause was not a missing
    mapper but a branch that bypassed the existing one: `getWishlist`
    (`apps/gateway/src/product/product.service.ts` ~:1433) took an early return
    for the enriched `data` envelope and skipped `exposeProductReferences()` —
    the helper that swaps `id` for the public id, drops `publicId`, and maps
    `userId` → `usr_`. Both branches now go through it.
  - **REVIEW-ID-01** — `POST /api/products/:id/reviews` returned `userId` as the
    internal number while `GET` on the same row returned `usr_…`. Same class:
    the POST hand-built its response instead of exposing it. Now routed through
    `exposeProductReferences`; POST and GET are byte-identical in shape.
    `product_reviews.id` stays numeric — that domain is deliberately not
    PUBID-converted.
  - **Batch read answers 200, not 201** — `POST /products/with-inventory/multiple`
    is a batch lookup (POST only because the id list is too long for a query
    string); `@HttpCode(HttpStatus.OK)` added. Also resolved the FE's side note:
    an empty batch is NOT rejected — `{"productIds":[]}` → `200 []`. Their 400
    came from sending `{"ids":[]}`; the field is `productIds`
    (`GetProductsWithInventoryDto` has no `@ArrayNotEmpty`).
  - **Order-code search `?q=`** — `GET /api/order/user/:userId?q=` now filters
    server-side on `Order.publicId` with `Like(%term%)`, ANDed with `status`,
    with `total`/`totalPages`/`hasNext` describing the searched set. The `ord_`
    prefix is optional (substring match), matching is case-insensitive (MySQL
    `*_ci` collation), input is trimmed and capped at 32 chars, and a new
    module-level `escapeLikeTerm()` neutralizes `\ % _` so a buyer typing `%`
    gets zero rows instead of a full scan (TypeORM's `Like()` emits no `ESCAPE`
    clause; MySQL's default escape char is backslash, so this is sufficient).
  - **Found by the change-impact review, not the self-test:** `getAdminOrders`
    shares `GetOrdersByUserQueryDto`, so adding `q` there advertised a Swagger
    param that silently returned unfiltered rows. `q` is now wired through the
    admin path too (`GET_ALL_ORDERS` → `getAllOrders`), with the same helper.
  - **Social rate-limit question answered (no code change).** The FE's recorded
    "60 req/60s" was never the number. `GET /api/social/posts` carries no
    explicit `@RateLimit`, so it uses `RATE_LIMIT_DEFAULT_LIMIT` —
    120/60s in `.env.example` and in `local/nodeA/.env.production.example`. On
    **prod** the route is not counted at all: `RATE_LIMIT_SKIP_PUBLIC_GET=true`
    skips the Redis counter for `@Public` GETs without an explicit decorator, so
    only nginx `limit_req 30r/s burst 60` per IP applies.
    **Correction (2026-09-22): that sentence described the intended deploy step,
    not the box.** The key was never actually set in `local/nodeA/.env` on the
    EC2, so from 2026-07-20 until 2026-09-22 every `@Public` GET on prod DID pay
    a Redis round-trip and DID count against the 120/60s default. It is set and
    the gateway restarted now, verified by probe: 140 requests to
    `GET /api/products/with-inventory/all` (`@Public`, no `@RateLimit`, and
    outside the nginx micro-cache regex so each one reaches the guard) in 19.4s
    at 7.2 req/s — all 140 returned 200, where the old behaviour would have
    429'd from #121. Lesson worth more than the fix: an ops step written in a
    changelog is not an ops step performed. The 9-then-429 the FE
    measured is a **dev-box-only** artifact: `local/nodeA/.env` still carries
    `RATE_LIMIT_DEFAULT_LIMIT=10`, left over from a limiter test. The window is
    fixed (not sliding), which is why it stayed hot for the rest of the minute.
  - **Verified live** on local against dev Aiven: wishlist row returns
    `id: "prod_ffc802c681d211f1"` with no `publicId` and `userId: "usr_…"`;
    review POST returns `userId: "usr_60ccb4be81c411f1"` identical to the GET;
    batch read → 200 (and `[]` → 200); `?q=` on 73 orders → `c2AD`, `ord_c2AD`
    and `C2ad` each return exactly `ord_c2ADeae1qObLgh8I`, `%`/`_`/empty/blank
    return the unfiltered 73 or 0 correctly, 33 chars → 400, `q` + `status=pending`
    → 0 while `q` + `status=completed` → 1; admin list 142 → 1 with the same `q`.
    tsc/eslint clean, `orders.service.spec.ts` 50/50 green.

- **ORD-GUARD-01 — a seller could fulfil (and get refunded on) an order nobody
  paid for (2026-08-11).** Reported by FE from prod: a `vnpay` order the buyer
  abandoned at the gateway stayed `pending`, yet the seller could `confirm` →
  `ready-to-ship` → `ship` → `deliver` → `complete` it, the buyer could then
  request a return, and approving it "refunded" 90.000 đ that was never
  collected. The FE could not defend itself — the order payload carried no
  payment fact at all.
  - **Root cause:** orders owns no payment state. Payments lives on Node B and
    reaches orders only through the `payment_completed` fanout, which claims the
    row `PENDING|CONFIRMED → PROCESSING`. Every seller transition checked only
    `status`, and `status` alone cannot distinguish "paid, claimed, then
    advanced" from "seller clicked confirm on an unpaid order".
  - **Fix — one local fact, not a cross-node call.** New `orders.paid_at`
    (`DATETIME NULL`), stamped by `markOrderPaid()` — a conditional
    `UPDATE … WHERE paid_at IS NULL` so a replayed event never rewrites the
    original timestamp. Stamped from `handlePaymentCompleted` before any early
    return (money is in, whatever the order does next) and, for COD, inside
    `finalizeOrderCompletion` where the cash actually changes hands — deliberately
    NOT via the fanout it publishes there, so `paid_at` does not depend on RMQ
    being up. New `assertOnlinePaymentSettled()` (COD or `paidAt` ⇒ pass, else
    `400`) guards `confirmOrder`, `readyToShip` and `advanceOrderStatus`. A
    payments TCP call was rejected: orders has no payments client, it would be a
    cross-node hop, and the seller list would N+1 it.
  - **Same column answers the FE's ask.** `paidAt` is exposed on every order read
    (`exposeOrder` spreads the entity) so the FE can hide the seller's confirm
    button and keep showing "THANH TOÁN NGAY" without guessing. The transition
    responses mirror the fresh stamp onto the in-memory entity, so a completion
    response never reports `paidAt:null` while a refetch disagrees.
  - **Migration** `nodeA-20260811-001-add-paid-at-to-orders` (additive,
    INFORMATION_SCHEMA-guarded, NULL-only backfill: non-COD at
    processing/shipped/delivering/completed and COD at completed get
    `updated_at`). Known imprecision, deliberate: a row a seller had already
    hand-walked before the guard existed is indistinguishable from a genuinely
    paid one and is treated as paid — the alternative strands real paid orders
    mid-fulfilment.
  - **Verified.** `tsc --noEmit` clean; eslint/prettier clean on all 7 changed
    files; `orders.service.spec.ts` 50/50 green with 7 new cases (unpaid vnpay →
    400 on confirm/ready-to-ship/advance, no waybill bought; paid online passes;
    COD never blocked; conditional stamp; in-memory mirror). Runtime on local
    nodeA: unpaid `vnpay` `ord_UwCSkjSDvunAk1uC` → `confirm` **400** *"Order
    cannot be advanced — the vnpay payment has not completed yet"*, same on
    `ready-to-ship`; COD `ord_nenUbkIGHpCbCZuS` confirmed 200 and walked to
    `completed` with `paidAt` persisted; COD `ord_c2ADeae1qObLgh8I` returned
    `paidAt` on the completion response itself.
  - **Not changed, on purpose:** `PATCH /api/order/:id/{ship,deliver,complete}`
    still accepts role `shop` without a GHN waybill —
    `SELLER_FORWARD_TRANSITIONS` is a documented fallback for a delayed/absent
    GHN webhook. The money exploit the FE reported is closed by the payment
    guard regardless; whether the manual path should also be revoked is a
    product decision, recorded in `snapshot.md`.

- **RETURN-STOCK-01 — approving a return never restocked inventory (2026-08-11).**
  Reported by FE from prod: `prod_BWg2OVHUlmrlEfP5` sat at 48 units after an
  approved return of 2 units (order `refunded`, `refundStatus: "refunded"`,
  `reservedStock: 0`), while a cancel on the same product restocked correctly.
  - **Root cause:** `approveReturnRequest` called `releaseReservedItems()`, which
    routes to `transitionReservation()` in `apps/inventory/src/inventory.service.ts`.
    That method opens with `if (reservation.status !== RESERVED) return false;`.
    An order that reached COMPLETED has had its reservation **CONSUMED**, so the
    release matched nothing and returned `false` — silently, because the caller
    only logged. Cancel worked precisely because a cancelable order (PENDING/
    CONFIRMED/PROCESSING) still holds a RESERVED row. The old code even carried a
    comment calling the release "a safe no-op"; it was a no-op, but not safe —
    the seller lost the units permanently.
  - **Fix:** a distinct operation, not a widened release. New
    `InventoryService.restockReturnedStock()` credits `availableStock` under the
    same `pessimistic_write` lock from *whatever* state the reservation reached,
    and stamps the row `RETURNED` so a replay cannot credit twice. From
    `RESERVED` (return approved while DELIVERING) it also drops the hold; from
    `RELEASED` it stamps RETURNED without crediting; from `RETURNED` it is a
    no-op. Exposed as TCP `inventory.restock_returned`
    (`INVENTORY_MESSAGE_PATTERNS.INVENTORY_RESTOCK_RETURNED`) and called from a
    new `restockReturnedItems()` in `orders.service.ts`, which is non-fatal by
    design — a stock write must not sink an approved refund — but logs every
    rejection/failure so a shortfall is greppable.
  - **No migration.** `inventory_reservations.status` is a plain `VARCHAR(20)`
    with no PG enum or CHECK constraint (see
    `database/prod-baseline-20260717/nodeB-postgresql-baseline.sql:14`), so the
    new `RETURNED` value needs no schema change — which is why prod can take
    this as a code-only deploy.
  - **Verified.** `tsc --noEmit` clean, eslint/prettier clean on all 5 changed
    files, `npx jest` → 30 suites / 259 tests green, including 3 new ones in
    `inventory.service.spec.ts` — one of which asserts `releaseStock` resolves
    `false` on a consumed reservation, pinning the exact defect. End-to-end on
    localhost against `prod_ffc7fc2281d211f1` (baseline 100/0): order
    `ord_8Fvn64OUDUPJWICa` (3 units, COD, GHN waybill `L89XUX`) driven confirm →
    ready-to-ship → ship → deliver → complete gave `availableStock: 97,
    reservedStock: 0` (the exact prod state); return `rr_QuBq7lkAs17cfPBZ` →
    approve → **`availableStock: 100`**; replay approve → 400 "already been
    reviewed" with stock still 100; product mirror `stockQuantity: 100` (the
    `inventory.stock_changed` fanout propagated).
  - **Blast radius checked:** `InventoryReservationStatus` is used only inside
    `inventory.service.ts`; a RETURNED row makes any later release/consume fail
    safe. `cancelOrder` admits only PENDING/CONFIRMED/PROCESSING, so a REFUNDED
    order can never re-enter the release path via `order_canceled`.
    `sweepStaleReservations` filters on those same three statuses plus
    `ghnOrderCode IS NULL`, so it cannot touch a returned order. Returns are
    only openable from DELIVERING or COMPLETED — both states are covered by a
    unit test.
  - Residual behaviours recorded in `ai-docs/agent-context/known-behaviors.md`.
  - **DEPLOYED AND VERIFIED ON PROD 2026-08-11** (commit `b2850ae`, pm2 restart
    220s after the push). Re-ran the whole flow on prod against the same product
    the FE reported (`prod_BWg2OVHUlmrlEfP5`, at 48): COD order
    `ord_cKieVt5oHu7ZmunL` (1 unit, waybill `L89XU8`) → 47 → confirm →
    ready-to-ship → ship → deliver → complete → `availableStock: 47,
    reservedStock: 0` (reservation consumed) → return `rr_oFXMsY9nPy9NdNS8` →
    approve → **48**; replay approve → `400 "already been reviewed"` with stock
    still 48; product mirror `stockQuantity: 48`; order `refunded`.
  - **The fix is not retroactive.** Stock lost before the deploy stays lost —
    those reservations are terminal CONSUMED. Survey of all 5 prod return
    requests found exactly 2 affected (both approved-from-COMPLETED, 0 from
    DELIVERING).
  - **Owed stock REPAIRED on prod 2026-08-11**, on the user's go-ahead:
    `prod_BWg2OVHUlmrlEfP5` (inv 31, PROD-29) 48 → **50** (+2, `rr_3Fxo2Qtmg5JiFQYn`)
    and `prod_BhLY42iIKZOFuxG8` (inv 29, E2E-PROD-0806-A) 23 → **24** (+1,
    `rr_hLfL6MpDTBqGCUyw`). Done through the API, two writes per product —
    `PUT /api/inventory/:id` then `PATCH /api/products/:publicId {stockQuantity}` —
    because `InventoryService.update()` emits no `stock_changed` fanout and would
    otherwise have left the MySQL mirror stale; the recipe and the reason it
    cannot double-credit are now in `known-behaviors.md`. Verified after the
    fact: Postgres `availableStock` == MySQL `stockQuantity` on both (50/50 and
    24/24), `reservedStock: 0`, and the cached catalog list serves 50.

- **RESIL-01 — circuit breaker + GHN error mapping (2026-08-10).** Closes
  PRODTEST-0806 defect #1. Every outbound GHN call in `apps/orders/src/ghn/
  ghn.service.ts` posted via axios with no catch, so a non-2xx GHN reply threw a
  raw AxiosError *before* the `GHN_MESSAGE.*_ERROR` branch could run — the seller
  got "Internal server error" (or a gateway 502 when the TCP timeout fired
  first), and GHN's actual reason ("Trạng thái đơn hàng không hợp lệ", "context
  deadline exceeded") survived only in shipping history and logs.
  - **New shared primitive:** `libs/common/src/resilience/circuit-breaker.ts`,
    exported from `@app/common`. Hand-rolled rather than adding `opossum` — ~150
    lines, no new dependency, and the project rule is to search `libs/` first.
    CLOSED → OPEN after N consecutive qualifying failures → HALF_OPEN after
    `openDurationMs`, where exactly ONE trial call probes the dependency (the
    trial flag is captured per-call so a CLOSED-path call cannot clear it) and
    closes the circuit on success / reopens it on failure. In-process by design:
    one instance per protected dependency, held as a field by the owning service.
    With multiple instances each learns the outage independently — acceptable,
    because the goal is shedding load, not global consensus.
  - **Failure discrimination is the whole trick.** `isFailure` is what keeps a
    shared integration safe: an outage is "GHN did not answer" (timeout / DNS /
    ECONNREFUSED) or answered 5xx, **plus** the operational faults `401/403`
    (our token is broken) and `429` (GHN is rate-limiting us) — none of which a
    caller can fix by retrying with different input. Any other 4xx is GHN
    rejecting THAT request (bad address, waybill in the wrong state) and must
    NOT count, or one seller's malformed address would open the circuit for
    every other seller.
  - **Mapping:** `callGhn()` wraps ONLY the transport call — never the response
    validation that follows it, so a domain rejection we raise ourselves never
    counts toward the threshold. `toGhnDomainError()` then maps GHN refusal →
    `400` carrying `response.data.message`, outage → `503`, and an open circuit →
    `503 "GHN is temporarily unavailable; retry in <n>s"`. Applied to
    `createShippingOrder`, `previewShippingFee`, `switchOrderStatus`,
    `postOrderMutation` (updateCOD/updateReceiver — these went from always-500 to
    400/503), `getOrderDetail`, and the three master-data getters behind the
    public `/api/shipping/*` dropdowns. `getOrderDetail` gained an early
    `instanceof HttpException` rethrow so an open circuit is not misreported as
    "waybill not found". New `GHN_MESSAGE.MASTER_DATA_ERROR` / `CIRCUIT_OPEN`.
  - **Blast radius checked:** all five other `createShippingOrder` callers
    already catch-all (COD create, payment_completed, multi-seller) except
    `ready-to-ship`, which deliberately propagates — that path now returns an
    actionable 400/503 instead of an opaque 502, which also softens (not closes)
    PRODTEST-0806 defect #2. Gateway `MicroserviceErrorHandler` passes any
    `statusCode` through generically, so 503 reaches the client; the envelope
    `error` field still reads `"HttpException"` (defect #5, unchanged).
  - **Verified:** `tsc --noEmit` clean, eslint clean, 16/16 new tests
    (`circuit-breaker.spec.ts` 7 + `ghn.service.spec.ts` 9), existing
    `orders.service.spec.ts` 43/43 green. Live against the GHN sandbox:
    nonexistent district/ward → `400 "GHN preview error: phường/xã người nhận
    không tồn tại trong hệ thống"` (was a 500), happy path `1442/20110`
    unchanged at `201`. The outage/circuit legs are covered by mocked-transport
    tests — a real GHN outage cannot be forced against the sandbox, and
    `local/nodeA/.env` is permission-blocked so the base URL could not be
    pointed at a blackhole. Note the snapshot's recorded prod reproducer
    (district 1534 / ward 22306, Huyện Nhà Bè) did NOT reproduce locally —
    it returned a successful fee, so PRODTEST-0806 defect #3 needs re-checking
    on prod rather than being assumed still live.
  - FE handoff written to both `frontend-handoff.md` (checkout shipping-fee +
    address dropdowns) and `frontend-handoff-ghn.md` (admin GHN actions).

- **SOCIAL-502 — intermittent 502 on `GET /api/social/posts` root-caused and
  fixed (2026-08-09).** FE reported a 502 followed by a 200 on the immediate
  retry, same params/session, on a one-user dev box. **Root cause is a race in
  `@nestjs/microservices` 11.1.19 `ClientTCP`, not our code and not load:**
  `send()` resolves its cached `connectionPromise` in a *promise microtask*, but
  Node drains the *nextTick* queue first — and that is where the socket `'close'`
  listener runs `handleClose()`, which sets `this.socket = null`. `publish()`
  then dereferences the null socket and throws
  `TypeError: Cannot read properties of null (reading 'sendMessage')`. That
  TypeError matched no branch in `extractStatusCode`, so it fell through to the
  `502` default. The next request finds `connectionPromise === null`, builds a
  fresh socket, and returns 200 — exactly the reported 502-then-200.
  - **Reproduced deterministically** with a standalone probe (scratchpad
    `tcp-race.js`): warm the connection, dispatch a `send()`, call
    `handleClose()` in the same tick → the exact TypeError; the follow-up
    request succeeds on a fresh socket.
  - **Disproven first, so nobody re-litigates them:** social crash-loop
    (`registerDirectPublisher` is already hardened — null-return factory,
    heartbeat 30, error/close listeners); gateway starting before social
    (social came up 2m12s *before* the gateway); load (25 rounds × 8 concurrent
    feed reads → 200/200). The `logs/*.log` files are stale (Jul 19) — the dev
    stack runs under `concurrently`, not pm2.
  - **New `apps/gateway/src/common/exception/transport-error.ts`:**
    `isTransportError()` (socket error codes, `"Connection closed"`, the
    not-initialized message, and the null-socket `sendMessage` TypeError in both
    the modern and legacy V8 phrasings) + `retryOnTransportError()`, a single
    100ms rxjs `retry` that resubscribes the whole `send()` so the ClientProxy
    builds a fresh socket. Business errors and rxjs `TimeoutError` are rethrown
    untouched.
  - **`MicroserviceErrorHandler`** gained an early transport branch before the
    rpc unwrap: any transport failure is now one `502` +
    `COMMON_MESSAGE.SERVICE_UNAVAILABLE`, logged in full but never echoed. This
    fixed **two latent defects across all 14 gateway services**, not just social:
    `connect ECONNREFUSED 127.0.0.1:3008` used to be copied verbatim into the
    HTTP body (leaking the internal host:port, against the "never expose raw
    errors" rule), and `"Connection closed"` used to map to a nonsensical `408`.
    A dead branch in `extractStatusCode` was also fixed (it tested `"ETIMEDOUT"`
    against an already-lower-cased string).
  - **`social.service.ts`:** `retryOnTransportError()` added to the 7 idempotent
    read call sites (`getPosts`, `getPostsByUser`, `getPostById`,
    `getFollowingFeed`, `fetchAuthorMap`, `resolveUserId`, and the
    `exposeReferences`/`exposeProductIds` id fan-outs), always AFTER
    `timeout(...)` so each attempt keeps its own budget. **No write path got a
    retry** — a retried write can apply twice.
  - **Verified:** tsc/eslint clean; Jest **28 suites / 240 tests** green (was
    27/224 — +1 suite, +16 tests). Live on the running stack: feed returns 200
    unchanged; forcing a real social restart via the watcher produced 9 × 502
    that were **all** sanitized (`"Service unavailable"`, zero `127.0.0.1` /
    `ECONNREFUSED` in the body) and the feed recovered on its own. A regression
    test pins that a genuine rxjs timeout is still 408.
  - Residual behaviours in `known-behaviors.md`; optional rollout of the retry
    to other gateway reads tracked in `snapshot.md` Active Tasks.

- **CD-05 — frontend origin + cookie policy moved from `.env` into pm2, and the
  deploy now refreshes env (2026-08-08, second origin added 2026-08-10).** Both
  frontends went live on their own domains — storefront
  `https://fe-react-vite.quangtruong01234.workers.dev` (Cloudflare Workers) and
  GHN shipping console `https://web-flow-ghn.vercel.app` (Vercel) — while the API
  stays on `https://<PROD_API_DOMAIN>` (nginx serves the gateway only, no static
  root), so both are cross-site: a `lax` cookie is dropped on every credentialed
  XHR and the gateway CORS allow-list must name each origin. Both values used to
  live in `local/nodeA/.env`, which is gitignored — CD could neither update it
  (`git reset --hard` leaves ignored files alone; there is no `git clean`) nor
  survive the "someone edits it and nothing changes" trap. Changes:
  - `ecosystem.config.js` now injects `FRONTEND_URL` **and**
    `AUTH_COOKIE_SAME_SITE` into the `gateway` app (payments already got
    `FRONTEND_URL`). pm2-injected env structurally wins over dotenv, so these are
    now the single source of truth and are version-controlled.
  - **Order contract documented in the config:** the two consumers read the same
    variable differently — gateway `cors.ts` splits on `,` and allows every
    entry; payments `payments.service.ts:368` takes entry `[0]` only to build
    `<origin>/payment-result`. The storefront is entry `[0]` and must stay
    first; the GHN console is `[1]` and never handles payments. Append further
    origins, never prepend. Matching is exact-string — Vercel/Workers PREVIEW
    subdomains are rejected until listed, and `cors.ts` drops `*` on purpose
    because credentials are enabled.
  - `deploy.yml` swapped `pm2 restart` for `pm2 startOrRestart ...
    --update-env` (deploy step, rollback step, and the by-hand rollback recipe
    in the header), so a committed env change actually reaches the process and a
    box with deleted/missing apps still comes up. `package.json` `pm2:restart`
    matches. The header gotcha note was rewritten accordingly.
  - Dead-key guards: `local/nodeA/.env.production.example`,
    `local/nodeB/.env.production.example` and `docs/deployment-runtime.md` now
    say explicitly not to declare these two keys in `.env`.
  - `security.md` Cookie/CSRF section updated — it previously said "do not set
    `AUTH_COOKIE_SAME_SITE=none`", which the deployment topology now forces. It
    records why, what still limits exposure (JSON-only body parsing defeats the
    no-preflight form POST; strict allow-list; mutations on non-safe methods
    only), the residual risk (a mutating route accepting an empty body), and
    that the clean fix is topological — put both FEs on subdomains of one
    registrable domain and revert to `lax`.
  - Verified pre-deploy: `tsc --noEmit` 0 errors, Jest 28 suites / 240 tests
    green, and a throwaway spec ran the REAL `cors.ts` + `auth-cookie.ts`
    against the env `ecosystem.config.js` injects — allow-list = both origins,
    storefront and GHN console accepted, a `*-git-<branch>.vercel.app` preview /
    `evil.example.com` / `localhost:5173` all rejected under
    `NODE_ENV=production`, cookie `sameSite:none` + `secure:true` +
    `httpOnly:true`, payments return origin = the storefront.
  - **Shipped and verified on prod 2026-08-10 (commit `6400656`).** CORS came
    back ~3.5 min after the push. Post-deploy curls: both listed origins echo
    `Access-Control-Allow-Origin` + `Access-Control-Allow-Credentials: true`
    with `Vary: Origin`; an unlisted origin gets none (response still 200 — CORS
    is browser-enforced, so do not expect a 403 when curling a rejected origin);
    `OPTIONS /api/user/login` → 204 with
    `Allow-Methods: GET,HEAD,PUT,PATCH,POST,DELETE`; login → `Set-Cookie:
    access_token=…; Max-Age=18000; Path=/; HttpOnly; Secure; SameSite=None`,
    and that cookie authenticated `GET /api/user/me` → 200.
  - **`pm2 startOrRestart --update-env` is now PROVEN sufficient.** It was
    listed as not verifiable off-box; the release settled it — the deploy alone
    applied the new env with no SSH at all.
  - **`pm2 env <id>` is the WRONG verification tool — do not repeat this.** On
    2026-08-09 the one-time SSH below was run BEFORE the change was committed or
    deployed, and `pm2 env 0` printed an empty `FRONTEND_URL`. That output is
    uninformative either way: pm2 prints only what it injected at spawn, while
    `dotenv` loads `.env` *inside* the process where pm2 cannot see it. Verify
    from outside instead — `curl -sI -H "Origin: <fe-origin>"
    https://<PROD_API_DOMAIN>/live | grep -i access-control`. That curl is what
    actually diagnosed it: no `access-control-allow-origin` for ANY origin,
    i.e. the box's allow-list was empty because the `.env` key had been commented
    out while the new pm2-injected value had not yet shipped.
  - **Ordering is load-bearing.** What caused the outage: the box's `.env`
    `FRONTEND_URL` was commented out BEFORE the pm2-injected replacement
    shipped, so the allow-list was empty in between. Change the new source of
    truth, deploy, then remove the old one — never the reverse. The same rule
    killed the attempted fix: the one-time SSH (`pm2 delete gateway payments &&
    pm2 start ecosystem.config.js --env production --only gateway,payments &&
    pm2 save`) was run BEFORE the deploy landed the new `ecosystem.config.js`,
    so pm2 reloaded the old config and injected nothing. In the end that SSH was
    never needed — keep it only as a fallback for the day `--update-env` does
    not take. Changing an FE domain is now a one-line commit.

- **FE-inbox batch — all four `backend-handoff.md` Open items closed (2026-08-07).**
  `/sweep` fix mode over the FE→BE inbox; three code fixes and one investigation.
  - **PATCH null-clear.** `PATCH /api/products/:id` now treats an explicit `null`
    as "clear this column" for the six nullable ones (`description`, `sku`,
    `brandId`, `sellerNotes`, `weight`, `imageUrls`). Omitting a key still means
    "leave unchanged", so the FE's dirty-field patch is unaffected — it just
    sends `null` instead of dropping the key. Every OTHER field rejects `null`
    with 400 via `RejectsNull = ValidateIf((_o, v) => v !== undefined)`, so a
    stray `null` cannot wipe `name`/`price`/`skuList`. Shape: the microservice
    DTO is `PartialType(OmitType(CreateProductDto, CLEARABLE_FIELDS))` with the
    six redeclared as `T | null` — Omit-then-redeclare because a subclass cannot
    widen an inherited property type (TS2416). **Second bug found by the
    self-test and fixed in the same diff:** the inverse case was broken too —
    `PATCH {brandId: 28}` on a brand-less product saved `NULL`. The product is
    loaded WITH its `brand` relation and TypeORM writes `brand_id` from the
    relation object, so the FK column alone never decides the saved value;
    `product.brand` is now dropped on clear and refreshed on set
    (`apps/product/src/product.service.ts:1508-1543`). Worth remembering as a
    general TypeORM rule, not a product-specific quirk. **Third bug, found by
    the change-impact review after the self-test passed:** `PATCH {brandId: 0}`
    answered 200 with a self-contradictory body (`brandId: 0` next to
    `brand: {id:"28"}`). `0` is falsy, so the service guard
    `if (dto.brandId)` skipped the existence check AND both relation branches —
    the row kept its old brand while the response echoed the request. Newly
    reachable because a client clearing a brand might send `0` rather than
    `null`. Fixed with `@Min(1)` on `brandId` in both update DTOs (`@IsOptional`
    still skips `null`, so the clear path is untouched): `0`/`-1` → 400
    "brandId must not be less than 1".
  - **Buyer order status filter.** `GET /api/order/user/:id` accepts `status` —
    repeated keys or a comma-separated list (`status[]=` is unsupported by the
    Express simple parser → 400; same limitation as `provinceId`). Unknown value
    → 400 with the allowed list. Gateway forwards it only when non-empty, so the
    unfiltered path is unchanged; `total`/`totalPages`/`hasNext` describe the
    filtered set. A compile-time guard
    (`type EveryStatusIsShared = OrderStatus extends OrderStatusValue ? true : never`)
    breaks the build if the orders-service enum drifts from the DTO's list. This
    deletes an expensive FE mitigation: the reported account (65 orders) was
    fetching all 7 pages to surface 1 refunded row.
  - **Payment return URL carries the public id.** The order's `publicId` is
    threaded from the `order_created` RMQ event through `processPayment` →
    `issueGatewayPaymentUrl` → `buildFrontendPaymentResultUrl`, covering both the
    create path and the `GET /api/order/:id/payment-url` recovery path. Redirect
    is now `?order=ord_<16>&method=<gateway>` — previously the numeric PK, which
    `GET /api/order/:id` rejects with a PUBID 400, i.e. every payment deep-link
    was dead. No public id (and multi-order ZaloPay, where no single order
    applies) → the param is omitted, never numeric. Config also corrected in
    `.env.example` and `local/nodeB/.env.example` (the FE report cited a
    non-existent `apps/payments/.env.example`): `VNP_RETURN_URL` /
    `ZALOPAY_REDIRECT_URL` pointed at the gateway's JSON-only endpoint instead of
    the FE page, and are now documented as fallbacks — the real URL is built from
    `FRONTEND_URL`. **Residual:** payments created
    before this change keep a signed URL with the numeric id — the VNPay
    signature covers `vnp_ReturnUrl`, so it cannot be rewritten
    (`known-behaviors.md`).
  - **GHN-ADDR-01 `shippingFee: 0` — not a defect, closed.** Probing
    `dev-online-gateway.ghn.vn` directly: `code: 200 Success` with `total_fee: 0`
    and every component zero, for EVERY destination district/ward, EVERY weight,
    and BOTH `/v2/shipping-order/preview` and `/v2/shipping-order/fee`.
    `service_type_id: 2` ("Hàng nhẹ", what we send) prices at zero on the
    sandbox; "Hàng nặng" rejects a 2 kg parcel as an invalid weight. All three FE
    hypotheses ruled out: seller origin IS configured (far provinces still 0),
    same-district is not it (cross-province also 0), and explicit item weights
    change nothing. Prod uses the same base URL, so 0 is expected there too until
    real GHN production credentials exist. No code changed
    (`ops-runtime.md` → GHN).
  - **Verified:** `tsc --noEmit` and eslint clean; Jest 27 suites / 224 tests
    green (5 new/updated payment tests + the product DTO cases). Runtime: all six
    fields cleared and re-read on sku `XM-RBUDS5-BLK` with all eleven
    non-clearables 400ing and the product restored to seed state afterwards;
    `?status=refunded` → `total:1` on page 1 (was page 2), 5-status tab → 15 rows,
    `?status=bogus` → 400; and a real order through RabbitMQ produced
    `vnp_ReturnUrl = …/payment-result?order=ord_DdtwEyoNyBD2Foda&method=vnpay`
    with that id resolving `GET /api/order/:id` → 200.

- **PRODTEST-0806 defects #1â€“#3 fixed (2026-08-06).** The first three findings of
  the full prod API sweep; #4â€“#9 stay open in `snapshot.md`.
  - **#1 Duplicate register no longer 500s.** `user.service.register()` gained a
    `assertCredentialsAvailable()` pre-check (one `find` over `username`/`email`)
    that throws `ConflictException` with a field-specific message
    (`USER_MESSAGE.USERNAME_TAKEN` / `EMAIL_TAKEN`), plus
    `duplicateCredentialConflict()` which maps a racing MySQL `ER_DUP_ENTRY` on
    save to the same 409. The pre-check alone is not race-proof â€” the catch is
    what closes the window. It only claims the 409 when the duplicated value
    parsed out of `sqlMessage` is the username/email we tried to write, so the
    unique `public_id` keeps its own error. `AllRpcExceptionFilter` already
    understood only PostgreSQL codes (`23505`), which is why the MySQL duplicate
    fell through to "Database operation failed". Same treatment applied to
    `updateUser()` â€” `UpdateUserDto.email` is the only other unique field it can
    write.
  - **#2 Role entity no longer leaks.** Two layers. (a) At the HTTP boundary,
    gateway `exposeUser()` now runs `role` through `exposeRole()` â†’
    `{id, name, slug}`; `generateJwtToken` still reads `rol_name`/`rol_grants`
    off the RAW TCP payload, so grants are not lost (verified: reshaped login
    still yields a working admin JWT). (b) In the user service, `getInfo()` and
    `getUsersByIds()` pass `loadEagerRelations: false`. **Gotcha worth keeping:**
    a column-level `select` does NOT suppress an `eager: true` relation, so those
    "summary" reads had been joining and returning the whole `roles` row â€”
    including the `rol_grants` permission matrix â€” into every cross-service user
    embed (orders/GHN admin `buyer`/`seller`, social, chat, cart, product,
    notification). Deliberate asymmetry left behind: `GET /api/user` (admin-only)
    keeps `role` as the reshaped summary, while `GET /api/user/:id` (public
    profile) now returns no `role` at all.
  - **#3 Pagination shape unified.** `GET /api/products` returns
    `PaginatedResponse` instead of a bare array; `GET /api/order/admin/orders`
    goes through `PaginatedResponse.of()` so it gains `totalPages`/`hasNext`.
    The product list cache prefix was deliberately NOT bumped â€”
    `PUBLIC_READ_CACHE_TTL_SECONDS` is 10, so the stale-shape window after
    deploy is 10 s.
  - Verified locally end-to-end: duplicate username â†’ 409, duplicate email â†’
    409, fresh register â†’ 201, login â†’ role summary + working admin JWT,
    `PATCH /api/user/:id` duplicate email â†’ 409 while re-submitting the user's
    OWN email â†’ 200 (no false conflict), `GET /api/products` and
    `GET /api/order/admin/orders` â†’ full envelope, admin-orders `buyer` embed
    and admin user list contain no `rol_` key. 26 suites / 202 tests green.
  - **Deployed and re-verified on prod 2026-08-10 (commit `b0e982d`).** Worth
    recording because the gap was the real risk: the contract was announced to
    both frontends on 2026-08-06 and integrated by the storefront on 2026-08-07,
    but the code sat uncommitted in the working tree until 2026-08-10 — for four
    days prod served the OLD shape to a frontend already reading the new one.
    Prod curls after the deploy: `GET /api/user/me` → `role:{"id":1,"name":
    "admin","slug":"admin-001"}` (`admin1`) and `{"id":3,"name":"user","slug":
    "user-001"}` (`user1`), no `rol_*` key anywhere; `GET /api/products?limit=2`
    → `{data,total,page,limit,totalPages,hasNext}` with `total:21 totalPages:11
    hasNext:true`; `GET /api/order/admin/orders?limit=2` → `total:34
    totalPages:17 hasNext:true`, no `rol_` in the buyer/seller embeds;
    `?status=completed` → `total:2`, only completed rows; buyer
    `GET /api/order/user/:id?status=refunded` → `total:1 totalPages:1
    hasNext:false` out of 23 unfiltered, `?status=bogus` → 400 listing the nine
    statuses; `PATCH /api/products/:id {"brandId":0}` → 400 "brandId must not be
    less than 1" and `{"brandId":null}` → 200 with `brandId:null`; duplicate
    username → 409 "Username is already taken", duplicate email → 409 "Email is
    already registered" (envelope `error` still reads `"HttpException"` —
    PRODTEST defect #5, still open).
  - **Side effect of that verification:** the duplicate-email probe was run with
    an address that turned out NOT to be registered on prod, so it created a
    real account (`dupprobe0810`, role `user`, `usr_kOREpdKYQq3Ivb6g`). Recorded
    in `../.agent-local/test-accounts.md`; delete it in DB if that address is
    ever needed for a genuine signup.

- **First production deploy through CD-01 (2026-08-06, sha `19309f6`).** The
  workflow shipped 2026-08-03 had never run; this closes it. Repo secrets set:
  `EC2_HOST` = `<PROD_API_DOMAIN>` (the DDNS domain, not an IP — the instance
  has no Elastic IP, and its public address had already rotated across three
  values), `EC2_USER` = `ubuntu`, `EC2_PATH` = `/opt/trybuy/api` (absolute,
  because `cd "$EC2_PATH"` cannot expand `~`), `EC2_SSH_KEY` =
  `trybuy_key_prod_Mumbai`. Security-group 22 opened to `0.0.0.0/0`: the SG had
  been pinned to "My IP", and GitHub-hosted runners publish ~4000 CIDRs against a
  60-rule SG limit, so key-only auth on an open port is the only workable option
  short of a self-hosted runner.
  - **Two workflow bugs found by running it, fixed in `19309f6`.** (a) The
    migration step failed with `Refusing production apply without
    --confirm-production` — `scripts/migrate-database.mjs:536` guards on
    `NODE_ENV`, which the box's `local/<node>/.env` sets to `production` while
    the dev env files say `development`, so the guard is invisible locally. Both
    `npm run db:migrate:node{A,B}` calls now pass `-- --confirm-production`.
    (b) The rollback step reported failure while actually succeeding: `curl: (7)
    ... after 0 ms` because `pm2 restart` returns before the gateway binds :3000.
    Both liveness probes are now 10×5s retry loops — proven on the green run,
    which logged `not live yet (attempt 1)` → `live (attempt 2)`. Also dropped
    `script_stop` from both steps (removed as an input in
    `appleboy/ssh-action@v1`; `set -euo pipefail` already covers it).
  - **Migration `nodeA-20260804-001-widen-product-reviews-product-id` is now
    applied to prod** — the workflow ran it before the restart, as designed.
  - **Verified after the run:** `/live`, `/health`, `/ready` all `status: ok`
    with `redis.status: ok`; `GET /api/products?page=1&limit=2` → 200 with `prod_`
    public ids and the `version` field.
  - **`production` Environment has no protection rules** — GitHub restricts
    required reviewers / wait timers to public repos on the Free plan, and this
    repo is private.

- **CD-04 — merging into `main` releases to production (settled 2026-08-06).**
  Briefly switched to `workflow_dispatch`-only (`e102cdf`) on the argument that
  nothing gated an unattended release, then reverted at the user's call: the
  deploy should follow the merge, not a button. `deploy.yml` triggers on CI
  completion for `main` again, with the job's `if:` dropping any run whose CI
  conclusion is not `success`, so a red build cannot reach the box.
  `workflow_dispatch` is retained for redeploys no commit triggers — the box was
  stopped when its deploy fired, a rollback, an env change. Two consequences
  accepted rather than engineered around: docs-only commits redeploy prod (a few
  minutes, harmless), and a merge landing inside the EC2's stopped window fails
  at the SSH step and leaves prod on the previous build until someone starts the
  instance and dispatches by hand.

- **AI-context audit executed end-to-end (2026-08-04, docs-only — no `.ts`
  touched).** Follow-through on the five-part context-audit report; goal was
  recurring-token cost reduction + stale-info removal + workflow automation.
  - **Snapshot compaction:** `ai-docs/agent-handoff/snapshot.md` rewritten from
    13,522 words / 1,134 lines to **1,565 words / 217 lines** (~88% smaller —
    this file is auto-loaded EVERY session, so the saving recurs per session).
    Nothing was deleted outright: DONE narratives stayed in this CHANGELOG, ops
    facts moved to NEW `ai-docs/agent-context/ops-runtime.md` (2,480 words),
    residual behaviours of shipped fixes moved to NEW
    `ai-docs/agent-context/known-behaviors.md` (1,268 words). Both new files are
    on-demand, registered in BOTH keyword tables (`.claude/CLAUDE.md` +
    `AGENTS.md`).
  - **Dedupe:** `typescript-rules.md` DELETED — its unique content merged into
    `conventions.md` (always-loaded), keyword-table rows removed from both entry
    points.
  - **Stale-info fixes:** service count 7 → 10 everywhere; `timeout(10000)` →
    `TCP_TIMEOUT_MS.READ|WRITE` tiers in CLAUDE.md Key Rules, `/review`,
    `/feature`; `api.md` purged of removed routes (`GET /api/user/all` → paginated
    `GET /api/user`, standalone SKU mutation routes → `PATCH /api/products/:id`
    `skuList`, inventory table cut to the real 4-route surface with low-stock
    roles/scoping, user projection `id` → `"usr_..."` string); `research.md`
    port + service-owner tables completed to all 10 services; `sweep.md` step 5
    now states the post-cutoff migration policy; `perf-audit.md` gained a
    prior-audit dedupe section + post-cutoff migration paths; agents
    (`code-reviewer`, `researcher`, `planner`) and `/debug` refreshed the same
    way; `/review` gained public-id, `@Type(() => Number)`, CSRF, and
    cookie-JWT checks.
  - **New commands:** `/migrate` (`commands/migrate.md` — guarded SQL +
    manifest entry + prod-owed tracking under the post-cutoff policy),
    `/handoff` (`commands/handoff.md` — routes storefront vs GHN handoff files,
    contract-first template), `/context-gc` (`commands/context-gc.md` —
    periodic snapshot GC with before/after measurement). All three registered
    in the CLAUDE.md Slash Commands section.

- **Two defects closed: `toDistrictId` now accepts a numeric string, and
  `product_reviews.product_id` widened INT → BIGINT. Runtime-verified on LOCAL
  2026-08-04 (10/11 on the first pass; the one failure was a probe artifact,
  re-proved 2/2 against the DB — see below).** These are the two items I listed
  as still-active defects when the user asked "hiện còn bug nào".

  - **Defect 1 — `toDistrictId` rejected `"3440"` with a 400.**
    - **Root cause:** `create-order.dto.ts` and `shipping-fee.dto.ts` both
      declared `@IsOptional() @IsInt() @Min(1) toDistrictId?: number` with no
      `@Type(() => Number)`. The gateway's global `ValidationPipe`
      (`apps/gateway/src/main.ts:82-93`) sets `transform: true` but deliberately
      NOT `enableImplicitConversion` — so `@IsInt()` runs against the raw JSON
      string and fails. An FE GHN district dropdown yields a string option value,
      so the exact-id path (GHN-ADDR-01) was unreachable without a manual cast on
      the client. Recorded as a "Minor" in the GHN-ADDR-01 Known Issue since
      2026-07-23.
    - **Fix:** `@Type(() => Number)` on `toDistrictId` in both DTOs (one line
      each; `Type` was already imported in both files). `toWardCode` is
      deliberately left `@IsString()` — GHN ward codes can carry leading zeros
      (`"13010"`), so coercing through Number would be lossy.
    - **Why the gateway is the right layer:** `apps/orders/src/orders.controller.ts:33-37`
      guards the exact-id path with `typeof toDistrictId === "number" &&
      toDistrictId > 0 && toWardCode`, treating anything else as absent →
      free-text fallback. Coercing at the DTO is precisely what that guard needs;
      a string would have silently degraded to free-text resolution rather than
      erroring, which is the worse failure.
    - **Verified (6/6), with an unresolvable free-text ward/district/province in
      the address on purpose so a success can ONLY come from the exact ids:**
      `POST /api/order/shipping-fee` with `toDistrictId:"3440"` → 201
      `{shippingFee:46207}` (was 400); with `3440` → 201 (no regression); with
      `"abc"` → 400; `POST /api/order` with `"3440"` → 201 with a real waybill
      `ghnOrderCode:"L8Q6EX"` (proves the coerced id reached the GHN leg, not
      just validation); with `"abc"` → 400; and the legacy no-ids free-text path
      still 201.

  - **Defect 2 — `product_reviews.product_id` was INT while `products.id` is BIGINT.**
    - **Root cause / real shape:** the prod baseline declares the column INT,
      matching the old entity — so the mismatch was against the PARENT
      `products.id` BIGINT, not against the migration. Every other FK pointing at
      `products.id` was already bigint (`product-sku.entity.ts:19`,
      `wishlist-item.entity.ts:24`, `product-risk-feedback.entity.ts:18`);
      `product-review.entity.ts` was the lone outlier. Latent: a product id past
      the signed-INT ceiling 2,147,483,647 would truncate or fail on review
      insert.
    - **Fix:** entity column → `type: "bigint"`, plus guarded migration
      `nodeA-20260804-001-widen-product-reviews-product-id` registered in
      `database/migrations.manifest.json`. Widening-only, so existing values are
      preserved and the currently-deployed code keeps working against the new
      column. Applied to the dev Aiven Node A (a no-op ALTER there — dev's
      `synchronize:true` had already widened it — which still proves the SQL
      parses, runs, and writes the ledger row). **Prod still owes this migration**
      (product forces `synchronize:false`).
    - **Contract safety — why bigint→string does not leak:** TypeORM maps bigint
      to a JS string, so `ProductReview.productId` is a string at runtime. The
      gateway's `exposeProductReferences` (`apps/gateway/src/product/product.service.ts:201-258`)
      already accepts `number | string` and rewrites any `productId` to the
      product's `prod_` public id, and `createProductReview` returns
      `{...review, productId}` with the public id — so HTTP never sees the raw
      value either way.
    - **Verified (5/5):** live dev schema confirms all five columns bigint;
      `GET /api/products/:id/reviews` 200 paginated; `POST` review after a
      COMPLETED order 201 (write path on the widened column); the listed review's
      `productId` is `prod_KPriGdWjvMkFRN49`, not a bigint string; product
      `ratingCount:1 rating:5` after create, and DB-confirmed back to `0/0` after
      delete. tsc 0, eslint 0, Jest 199/199.
    - **Both legs of the widened column exercised** (the change-impact concern —
      create takes a real number off the TCP payload, delete takes the string off
      the hydrated entity): `recalculateProductRating(dto.productId)` on create
      and `recalculateProductRating(review.productId)` on delete
      (`product.service.ts:1668,1683`), the latter feeding a string into
      `productRepository.update(productId, …)`. Runtime-verified on both.

  - **The one apparent failure was a probe artifact, not a defect.** B5 ("delete
    review → ratingCount back to 0") read 1 over HTTP. Isolating it against MySQL
    directly showed the recalculation is correct (`rating=0.00 ratingCount=0`
    immediately after the delete) and the stale read came from the SCALE-04
    gateway detail micro-cache: the preceding assertion's `GET /api/products/:id`
    had warmed `gw:products:detail:<publicId>`, and a review delete is one of the
    "background writers" that does not invalidate it. Bounded by the 10s TTL,
    pre-existing, and already documented in the concurrent-PATCH Known Issue
    ("rating recalc on review create/delete" is listed there by name). With a
    cold cache the immediate HTTP read is correct.

  - **Adjacent finding, deliberately NOT changed:** sibling numeric body fields
    in the same DTOs (`skuId`, `quantity`, `weight` on the order-item DTO) also
    lack `@Type(() => Number)`. Left alone — they are natural JSON numbers with
    no dropdown-string origin, orders have always worked with them, and widening
    them is scope the user did not ask for.

- **Inventory 409 no longer blames the wrong thing — a `sku` collision now says
  so. Fixed and runtime-verified on LOCAL 2026-08-03 (2/2 functional + 2/2
  change-impact + 2 new unit tests).** Item 5️⃣ of the 2026-08-03 bug ranking,
  recorded as a cosmetic defect while verifying the P0-03 compensation leg.
  - **Root cause:** `InventoryService.create` (`apps/inventory/src/inventory.service.ts:80-105`)
    mapped EVERY duplicate-key `QueryFailedError` to
    `INVENTORY_MESSAGE.ALREADY_EXISTS_FOR_PRODUCT(data.productId)`. `sku` is the
    only unique column on `inventory_v2` (`inventory.entity.ts:24-26`) and a
    second row for the same product is already rejected by the explicit
    productId pre-check at line 59 — so every conflict that actually reached the
    catch block was a SKU collision, reported as a duplicate product. A seller
    hitting it was told "Inventory for product ID 96 already exists" about a
    product id that had just been created and was never the problem.
  - **Fix:** the catch block now discriminates and throws the new
    `INVENTORY_MESSAGE.SKU_ALREADY_EXISTS(data.sku)` ("Inventory with sku
    `<sku>` already exists") for a sku violation, keeping
    `ALREADY_EXISTS_FOR_PRODUCT` as the defensive fallback.
  - **The non-obvious part — where the column name lives.** The first attempt
    matched `error.message.includes("sku")` and changed nothing at runtime:
    Postgres names the index after TypeORM's generated
    `UQ_5ec10f972b1fa4f1e60d66d28bc`, so `error.message` is
    `duplicate key value violates unique constraint "UQ_<hash>"` — the column
    never appears in it. The column is in the driver's `detail`
    (`Key (sku)=(PROD-95) already exists.`), so the check reads
    `error.driverError.detail` (with the `message` check kept as a cheap
    fallback). The pre-existing `apps/inventory/src/filters/rpc-exception.filter.ts:121`
    sidesteps the same problem by hardcoding that constraint hash; the new code
    does not hardcode it.
  - **Status is unchanged:** the gateway `MicroserviceErrorHandler` maps to 409
    by the `"already exists"` substring (`microservice-error.handler.ts:92`),
    which the new message keeps. Verified live — still HTTP 409.
  - **Runtime self-test (2/2)** using the documented P0-03 trigger — create a
    product with NO `sku` (its inventory row takes `PROD-<numericId>`), read that
    sku, then create a second product carrying it: the product row inserts fine
    (the first product's `products.sku` is NULL) and the INVENTORY insert
    collides. `409 "Inventory with sku PROD-97 already exists"` (was
    `"Inventory for product ID 96 already exists"`), and the P0-03 compensation
    still rolls the orphan product row back (0 rows survive).
  - **Change-impact review (2/2)** — the functional test only exercised the sku
    leg, so the untested leg was the duplicate-PRODUCT path that throws from the
    pre-check before any insert. `POST /api/inventory` for a product that already
    has a row, using a sku nothing else owns → still
    `409 "Inventory for product ID 99 already exists"`, proving the pre-check
    path is untouched and that nothing now misattributes a product duplicate to
    a sku. Blast radius grepped: `ALREADY_EXISTS_FOR_PRODUCT` has no other
    caller and nothing in the repo matches on the message text beyond the
    gateway's `"already exists"` → 409 substring rule.
  - **Regression guard:** 2 unit tests in
    `apps/inventory/src/inventory.service.spec.ts` build the REAL Postgres error
    shape (hash-named constraint in `message`, column in `driverError.detail`)
    and pin both branches — so a future refactor cannot regress to matching on
    `message` alone. Files: `apps/inventory/src/inventory.service.ts`,
    `libs/constant/response-message.constant.ts`,
    `apps/inventory/src/inventory.service.spec.ts`. No migration, no route or
    status-code change. Validation: tsc 0 errors, eslint 0 errors, Jest 199/199
    across 26 suites (was 197).

- **BUG-B — deactivated products no longer appear on the public storefront.
  Fixed and runtime-verified on LOCAL 2026-08-03 (7/7 functional + 3/3
  change-impact + 5 new unit tests).** Found 2026-07-30 while making the prod
  catalog tech-only: `GET /api/products` and `GET /api/products/with-inventory/all`
  returned rows with `isActive:false, approvalBlocked:true` (2 visible on prod
  after a category-reject cascade), so AI-02 risk-blocked products stayed on the
  sàn even though the admin UI labels them "Đang ẩn khỏi sàn".
  - **Root cause:** `findAllProducts` (`apps/product/src/product.service.ts:1266`)
    applied `product.isActive = :isActive` ONLY when the caller happened to pass
    the flag. There was no active-only default, and none of the five `@Public`
    catalog routes passes one.
  - **Fix (`product.service.ts:1178-1212`):** the method now derives an
    `effectiveQuery` that defaults `isActive: true` when the caller passes
    NEITHER `isActive` NOR `userId`, and destructures from it. Two lines of real
    logic; the defect line itself is untouched.
  - **Why `userId` is the exception:** the storefront seller dashboard
    (`frontend/src/features/shop/ShopPage.tsx:256`,
    `useProducts({userId: currentUser.id})`) uses the SAME public list route and
    must keep seeing the products it hid. Scoping the exception to the
    single-seller read is what let this ship WITHOUT a paired FE change — the
    snapshot had previously recorded the fix as blocked on one.
  - **Why `userIds` (plural) is deliberately NOT an exception:** the gateway
    implements the province filter by resolving `sellerIdsInProvinces` via
    `USER_MESSAGE_PATTERN.GET_USER_IDS_BY_PROVINCE` and passing them as
    `userIds`. Including it would have left province-filtered marketplace browse
    still leaking hidden products.
  - **Cache correctness:** the normalization happens BEFORE
    `buildSearchCacheKey`, so (a) "no isActive" and "isActive=true" collapse to
    one key instead of duplicating entries, and (b) pre-fix entries keyed without
    `isActive` can never be served back to the storefront.
    `invalidateSearchCache` is prefix-based (`products:search:*`) so it clears
    both key shapes. The SCALE-04 gateway micro-cache (`gw:products:list:*`,
    TTL 10s) is keyed by query and invalidated by PATCH — unaffected.
  - **Blast radius (verified by grep, not assumed):** the gateway is the ONLY
    sender of `PRODUCT_FIND_ALL` / `PRODUCT_SEARCH` / `PRODUCT_FIND_BY_CATEGORY` /
    `PRODUCT_FIND_BY_BRAND` (`apps/gateway/src/product/product.service.ts:559,
    871, 887, 900`) — no other microservice consumes them. They back exactly five
    HTTP routes, all `@Public()`. `getProductRisks` (`@Get("admin/risk")`) is a
    separate method and keeps seeing hidden products.
  - **Functional self-test 7/7** (local, anon + shop): list, `with-inventory/all`,
    `search`, `category/:id` all hide the deactivated product while still listing
    the active one; `?userId=<seller>` still returns the seller's hidden product;
    `?isActive=false` still returns only deactivated products.
  - **Change-impact review 3/3** (the legs the self-test never reached): I1
    `brand/:id` hides it too; I2 the province/`userIds` leg hides it (required
    temporarily giving the shop account a default address —
    `getUserIdsByProvince` filters on `is_default = true` — then deleting it
    again; the GHN sandbox stub province "Hà Nội 02" with zero districts forced
    the probe to walk provinces→districts→wards until one resolved); I3 the admin
    risk queue is unaffected. Recorded as pre-existing, NOT regressions: `GET
/api/products/:id` still returns a deactivated product with 200, and
    `shop/stats` still counts hidden products.
  - **Regression guard:** `describe("ProductService.findAllProducts storefront
visibility (BUG-B)")` in `product.service.spec.ts` — 5 tests pinning the
    default, the `userIds` behaviour, the `userId` exception, the explicit
    override, and that the cache key carries `"isActive":true`.
  - **Residual, recorded in snapshot Known Issues:** `?userId=` remains an
    anonymous shop-page leak by design. Closing it needs the FE to migrate the
    seller dashboard onto a new authenticated route first (none exists today);
    storefront handoff entry written.
  - Validation: `tsc --noEmit` 0 errors, eslint 0 errors, Jest **197/197 across
    26 suites** (was 192). All test products deleted and the temporary address
    removed — nothing left behind on local.

- **BUG-D — `PATCH /api/order/:id/cancel` no longer returns 503 for a cancel that
  committed. Fixed and runtime-verified on LOCAL 2026-08-03 (5/5 + 4/4 + 3/3).**
  Seen once on prod 2026-08-01 (order `ord_HuypgIrmcskqq4Ny` / waybill `LAYGKP`):
  first call 503, the order was `canceled` afterwards, retry then 400 "Order
  cannot be canceled". Two independent defects compounded.
  - **D1 — GHN HTTP calls were unbounded.** `GhnModule` imported a bare
    `HttpModule`, so `GhnService`'s axios instance inherited the axios default
    timeout of `0` (infinite). Only the three master-data GETs passed a
    per-request `timeout: MASTER_DATA_TIMEOUT_MS` (10000); every mutation —
    `createShippingOrder`, `switchOrderStatus` (cancel/return), `updateOrderCod`,
    `updateOrderReceiver`, `getOrderDetail`, `previewShippingFee` — could hang
    until the socket died. `OrdersModule` registers
    `HttpModule.register({timeout:5000})` but that is a different dynamic-module
    instance and never reaches `GhnService` (module-scoped provider resolution).
    Fixed by registering `HttpModule.register({timeout:5000, maxRedirects:5})` in
    `GhnModule`. The master-data per-request `timeout: 10000` still wins (axios
    merges request config over instance config) — verified at runtime.
  - **D2 — the GHN cancel blocked the response after the commit.**
    `finalizeCancellation` ran `updateOrderStatus` + `releaseReservedItems` (both
    committed) and only THEN awaited `ghnService.cancelShippingOrder`. The
    gateway's `timeout(TCP_TIMEOUT_MS.WRITE)` = 10s then fired on an
    already-successful cancel. Fixed by detaching the GHN leg
    (`void this.cancelShippingOrderBestEffort(...)`) — the same best-effort shape
    the waybill-create leg already uses.
  - **Regression caught in the change-impact review (not by a test):** the new 5s
    cap meant a slow-but-alive GHN cancel would leave a live waybill on a canceled
    order, whereas the old infinite timeout eventually landed it (at the cost of
    the 503). Closed by retrying the detached call once — 2 attempts × 5s, both
    entirely off the response path. `cancelShippingOrderBestEffort` never rejects:
    a `void`-invoked rejecting promise becomes an unhandled rejection and can kill
    the process.
  - **Deliberately NOT changed:** the admin GHN cancel/return
    (`applyAdminGhnAction` → `switchOrderStatus`) stays awaited and re-throws on
    GHN rejection — its documented contract is 4xx/5xx to the caller plus a
    `success:false` `shipping_history` row with the local order untouched.
    `sweepStaleReservations` only selects `ghnOrderCode: null` orders, so the two
    `finalizeCancellation` callers stay symmetric.
  - **Runtime self-test (5/5)** — COD order `ord_h1rQ8uPBaIP9RMer` with waybill
    `L8Q6MY`: created 201 with a real `ghnOrderCode`; cancel **200 in 1530ms**
    with `status: canceled` (was 503); well inside the 10s TCP budget; the
    detached cancel still landed at GHN (`ghnDetail.status = cancel` on
    `GET /api/order/admin/ghn/orders/:id`); re-cancel still 400.
  - **Change-impact review — every other GHN call site the 5s cap now bounds
    (4/4 + 3/3):** master-data list 200/65 rows; free-text
    `POST /api/order/shipping-fee` 201 in 788ms (real resolution, not cached);
    awaited admin GHN cancel 201 in 1785ms → local order `canceled`;
    `update-cod` 201 in 744ms (58207 → 15000, persisted); `update-receiver` 201
    in 955ms (persisted into the pipe-delimited head, ward/district/province
    preserved). `readyToShip` reuses the `createShippingOrder` proven by the
    order-create leg.
  - **Files:** `apps/orders/src/ghn/ghn.module.ts`,
    `apps/orders/src/orders.service.ts`, `apps/orders/src/orders.service.spec.ts`
    (3 new tests: caller answers while the GHN promise is still pending; the
    detached call retries once; a rejected detached call is swallowed).
    Validation: tsc 0 errors, eslint clean, Jest **192/192** across 26 suites.

- **BUG-A — SKU edit reachable over HTTP again + the inventory leg that was
  missing behind it. Fixed and runtime-verified on LOCAL 2026-08-03 (9/9 + 5/5).**
  Found during the 2026-08-03 prod verification: `POST /api/products` accepted
  `variations` + `skuList` but the gateway `UpdateProductDto` declared neither,
  so the global `forbidNonWhitelisted` pipe rejected every SKU edit with 400
  `"property skuList should not exist"` before the service was reached. A seller
  could create a variant product and then never change its SKU prices/stock, and
  the whole P0-05 diff engine was dead code from the HTTP boundary.
  - **The fix (gateway):** `SkuItemDto`/`VariationItemDto` are now exported from
    `create-product.dto.ts` and reused as optional `variations?`/`skuList?`
    fields on `UpdateProductDto` (`@IsOptional() @IsArray() @ValidateNested
({each:true}) @Type(...)` + `@ApiPropertyOptional`). No new DTO classes — the
    create/update contract stays literally the same shape.
  - **Tier validation moved inside the transaction.** `validateSkuTiers
(product.variations, dto.skuList)` now runs in `applyProductUpdate`, after
    `Object.assign`, so a bad `tierIdx` is rejected against the variations the
    edit is actually establishing rather than the pre-edit ones — and it rolls
    back with the rest of the product fields instead of leaving a partial write.
  - **P0-05 assertions re-run on the now-reachable path (9/9):** matched
    `tierIdx` updated in place (id preserved), an UNREFERENCED dropped SKU
    hard-deleted, a REFERENCED one (present in `order_items`/`cart_items`)
    surviving as `isActive:false`, out-of-range `tierIdx` → 400, and a
    `{description}`-only PATCH leaving SKUs untouched. The A8 assertion was
    validated with a negative control (deliberate break → `8/9 passed (failed:
A8)`) after it was first found to pass spuriously off the SCALE-04 micro-cache;
    the suite now forces an invalidating no-op PATCH before asserting.
  - **Change-impact review found a second, deeper bug — the edit never reached
    inventory.** `upsertSkus` emits `sku.upserted`, whose consumer called
    `createForSku()`, which returned early when the row already existed. So a
    SKU stock edit only moved the `product_skus.stock_quantity` MIRROR while
    checkout kept reserving against the unchanged authoritative `inventory_v2`
    row (probe: mirror 99, inventory still 5). Fixed by making `createForSku` an
    upsert — but **only for SKUs whose stock the seller actually re-declared in
    that edit**. `upsertSkus` now collects `stockChangedSkuIds` (comparing the
    incoming value against the pre-mutation `match.stockQuantity`) and ships it
    in the fanout; the consumer passes `syncStock` per SKU. This guard is
    load-bearing: inventory drains as orders reserve while the product mirror is
    never decremented, so a plain price edit echoing the stale mirror back would
    otherwise silently restock the seller. Reserved stock is never rewritten —
    a restock sets `available_stock` and leaves committed units alone.
  - **Deliberately NOT done:** propagating soft-deactivated (still-referenced)
    SKUs to inventory as `is_active:false`. `transitionReservation` and
    `reserveStockWithLedger` both filter `inventory.isActive = true`, so that
    would break RELEASE of in-flight reservations on exactly the SKUs that have
    them. Only hard-deleted (by definition unreferenced) SKUs deactivate their
    inventory row, which the existing `softDeleteSkus(deletedSkuIds)` already did.
  - **Backward compatible mid-deploy:** `stockChangedSkuIds` is optional on the
    consumer (an old message ⇒ create-only, the previous behavior) and
    `syncStock` is optional on `createForSku`, whose only caller is that
    consumer. `createProduct` passes only new SKUs, so the list is empty there.
  - **Inventory leg verified 5/5** against local Postgres (per-SKU inventory has
    no HTTP read path — `findByProductId` returns only the base
    `productSkuId IS NULL` row): create seeds a row per SKU with the declared
    stock; a 5→99 edit now reaches `inventory_v2` (this is the exact assertion
    that failed before the fix); an untouched SKU keeps its stock; echoing a
    stale mirror after a simulated sale leaves inventory at 60 while the price
    change lands; a dropped SKU's row goes `is_active:false`.
  - **Follow-up found by re-running the suite (2026-08-03): the reference check
    was one stale socket away from downgrading a delete.** A re-run came back
    `8/9 (failed: A4)` — an UNREFERENCED SKU deactivated instead of
    hard-deleted — then went green again on the very next run. The orders handler
    (`findReferencedSkuIds`, `orders.service.ts:2501`) is correct and a
    seconds-old SKU cannot legitimately match `order_items`/`cart_items`, and
    `referencedIds.has(...)` is the only route to deactivation, so the cause was
    `getReferencedSkuIds`'s fail-safe catch firing on a transient TCP error:
    a NestJS `ClientProxy` fails the first send on a dropped socket and
    reconnects on the next. The seller saw a 200 with the variant still present
    but greyed out. Fixed with `retry({count:1, delay:200})` on the send — the
    fail-safe itself is unchanged (a sustained orders outage still deactivates
    rather than risking data loss). 2 new unit tests cover both legs
    deterministically: one transient failure ⇒ 2 attempts ⇒ hard delete, and a
    persistent failure ⇒ every candidate treated as referenced. Jest 189/189.
  - Validation: `tsc --noEmit` clean, eslint clean, prettier unchanged, jest
    `apps/product apps/inventory` 22/22. Files: gateway `create-product.dto.ts`
    (exports) + `update-product.dto.ts` (the fix), `apps/product/src/
product.service.ts` (`stockChangedSkuIds`), `apps/inventory/src/
inventory.controller.ts` + `inventory.service.ts` (the upsert). No migration.
  - FE impact recorded in `../.agent-local/frontend-handoff.md` — the storefront
    edit form can now send SKUs, and `skuList` is a FULL set, not a delta.
- **PROD runtime self-test of the never-tested backlog items — 2026-08-03.**
  Closed the "pending a full-stack run" debt on P0-03/P0-04/P0-05/P1-01/P1-02 by
  driving the real prod API (`https://<PROD_API_DOMAIN>`) with all five
  `.env.seed` accounts (shop / user / admin-less buyer / logistic / shipping).
  Test driver was a throwaway Node `fetch` script in the scratchpad (never
  committed); every object it created was cleaned up in a `finally` block.
  **Results — 36/37 assertions passed across two runs.**
  - **P0-03 (atomic product+inventory create) 3/3.** `POST /api/products` → 201
    `prod_rgw5qrBLI3xp71bP`; `GET /api/inventory/product/:id` → 200 with
    `availableStock` 40, i.e. the cross-service saga created the inventory row.
    The compensation branch is not forceable from outside — recorded as a
    ⏳ PENDING RUNTIME TEST note in `snapshot.md` with the exact local steps.
  - **P0-04 (create-order idempotency) 4/4.** Key K1 → 201 `ord_4Yi4Dat9L9LckKaH`;
    replaying K1 → the SAME order id, no second row; K2 → a new order
    `ord_sl7T1DRV6hm7gezL`; two concurrent K3 requests → one 201 + one 409 with a
    single resulting order `ord_5vjl2x4BBZFDbYvw` (the Redis `SET NX` in-flight
    lock behaving as designed).
  - **P0-05 (SKU diff + reference protection) — CANNOT BE TESTED; real gap
    found.** Both diff PATCHes returned 400. Root cause is not the test: the
    gateway `UpdateProductDto` declares no `skuList`/`variations`, so
    `forbidNonWhitelisted` rejects them (`"property skuList should not exist"`)
    before the service is reached — while a `{description}` control PATCH on the
    same product returned 200 and both SKUs stayed unchanged. The 2026-07-06
    unused-API sweep removed the standalone SKU routes assuming the product PATCH
    covered them; it never did. Logged as a 🔴 Known Issue with the fix and the
    assertions to re-run. `PERF-12`'s "canonical SKU edit path" note was corrected.
  - **P1-01 (seller order lifecycle) 7/7.** Buyer attempting confirm → 403; then
    confirm → `confirmed`, ready-to-ship → `processing`, ship → `shipped`,
    deliver → `delivering`, complete → `completed` (all 200); cancelling the
    completed order → 400.
  - **P1-02 (order enrichment + per-status counts) 6/6.** `status-counts` returned
    `{all:13, pending:4, processing:1, completed:1, canceled:7, …}` with the
    per-status values summing exactly to `all`; another user's counts → 403; order
    items came back enriched (`productName`, `productImage`, `skuLabel`,
    `skuTierIdx`, public `productId`/`sellerId`); the seller list paginated.
  - **Shipping RBAC 4/4** (not previously exercised): `logistics_operator` reads
    `GET /api/order/admin/ghn/orders` 200 but `update-cod` → 403;
    `shipping_manager` reads 200; a plain user → 403.
  - **ZaloPay payment-url leg 4/4**, under the user's ≤ 50 000 VND cap. First
    attempt breached it (goods 15 000 + GHN fee 46 207 = 61 207) so the leg was
    re-run without the GHN address ids (fee resolves to 0) → order total 15 000.
    `GET /api/order/:id/payment-url` → 200
    `{orderUrl:"https://qcgateway.zalopay.vn/openinapp?order=…"}`; foreign user →
    403. No payment was ever completed. Documented the contract asymmetry in
    `snapshot.md`: only the MULTI-seller create returns `paymentUrl`; single-seller
    callers must use this endpoint, whose key is `orderUrl`.
  - **Prod residue:** every test product was hard-deleted (204) and every order
    canceled (200) except `ord_4Yi4Dat9L9LckKaH`, which the P1-01 lifecycle test
    drove to COMPLETED — a terminal state that cannot be cancelled, so that one
    order remains on prod permanently.
- CD-01 + CD-02 — CI/CD pipeline, shipped 2026-08-03 (`/sweep tiep tuc CI/CD`).
  Deploy was fully manual before this (local push → on EC2 `git pull` +
  `npm run build` + `pm2 restart`).
  **CD-01 — `.github/workflows/deploy.yml` (new).** One `appleboy/ssh-action@v1`
  step with `script_stop: true` running the already-proven manual sequence:
  record `git rev-parse HEAD` → `~/.trybuy-deploy-prev-sha` → `git fetch --prune`
  + `git reset --hard origin/main` → `npm ci` → `npm run db:migrate:nodeA` +
  `:nodeB` → `npm run build` → `pm2 flush` → `pm2 restart ecosystem.config.js
--env production` → `pm2 save` → poll `http://127.0.0.1:3000/live` up to 10×5s
  (prints `pm2 status` and fails if it never answers). Migrations deliberately
  run BEFORE the restart: every project migration is additive and
  INFORMATION_SCHEMA-guarded, so the running old code tolerates the new columns
  while new code would crash on a missing one. Triggers: `workflow_run` on the
  `CI` workflow for `main` (guarded by `conclusion == 'success'`, since
  `workflow_run` also fires on failed runs) plus `workflow_dispatch`;
  `concurrency: deploy-production` (no cancel-in-progress) and
  `environment: production` so Required reviewers can hold a deploy while the
  EC2 is inside its scheduled stopped window. A second `if: failure()` step
  rolls back automatically: read `~/.trybuy-deploy-prev-sha` → reset → `npm ci`
  → build → `pm2 restart` → `/live`. No DB rollback (additive migrations).
  Two non-obvious details baked in: the script sources `~/.nvm/nvm.sh` (a
  non-interactive SSH shell never reads the login profile, so an nvm-installed
  node is otherwise off PATH), and it hard-fails if the box's Node major is not
  22 — which is CD-02(d). Secrets required, none of them application secrets:
  `EC2_HOST`, `EC2_USER`, `EC2_SSH_KEY`, `EC2_PATH`.
  **CD-02 — `.github/workflows/ci.yml`.** (a) `npx prettier --check
"apps/**/*.ts" "libs/**/*.ts"` before lint — the repo mandates format-on-change
  but CI only linted (verified locally: already clean). (b) audit gate, SPLIT
  from the original single-step plan because the assumption behind it had gone
  stale: a blanket `npm audit --audit-level=high` was **red**, not green — three
  new highs had landed since DEP-01 (`js-yaml` GHSA-pm4m-ph32-ghv5 via
  `@nestjs/swagger`, `brace-expansion` GHSA-mh99-v99m-4gvg via `typeorm` and
  several dev tools). Shipped instead: `npm audit --omit=dev --audit-level=high`
  as the BLOCKING gate (production dependencies, a real alarm) and the all-deps
  `--audit-level=high` run as `continue-on-error` reporting, so the permanently
  red `@nestjs/cli → @swc/cli → @xhmikosr` build-tool chain cannot fail an
  unrelated PR. To make the blocking gate green, two SCOPED `overrides` were
  added to `package.json` — `@nestjs/swagger` → `js-yaml 5.2.3` and `typeorm` →
  `brace-expansion ^2.1.3`. Scoped, not global, on purpose: `@nestjs/swagger`
  pins `js-yaml` to exactly `5.2.1` and its latest release (11.4.6, already
  installed) still does, so there is no upstream fix to wait for; and a global
  `brace-expansion` override would force v2 onto `minimatch@3` consumers. Result:
  production-scope high findings 1 → 0, total report 13 → 11 (10 moderate + 1
  dev-only high). (c) `actions/upload-artifact@v4` of `dist/` keyed by
  `github.sha` (7-day retention, `if-no-files-found: error`) so CD-03 can later
  ship the exact validated bits.
  **Validation.** Both YAML files parse (`js-yaml`), both embedded deploy scripts
  pass `bash -n`, and every CI step was executed locally against the new
  dependency tree: prettier check clean, `eslint` 0 errors (7 pre-existing
  warnings), `tsc --noEmit` 0, Jest **187/187 in 26 suites**, `npm run build`
  green with all 10 `dist/apps/<svc>/main.js` emitted, `node -c
ecosystem.config.js` OK, `npm audit --omit=dev --audit-level=high` exit 0.
  The override leg the build does NOT exercise was smoke-tested directly:
  `@nestjs/swagger` loads, resolves `js-yaml` **5.2.3** from its nested folder,
  and dump/load roundtrips an OpenAPI fragment; `typeorm` resolves
  `brace-expansion` **2.1.4**.
  **Change-impact review found one real gap, fixed before closing:** the
  `if: failure()` rollback originally read `~/.trybuy-deploy-prev-sha` that the
  deploy step wrote *after* the Node-major assertion — so a failure before that
  write (or a failed `cd`) would have rolled the box back to a **stale sha from
  an earlier deploy**. The marker is now `rm -f`'d before `cd` and written
  immediately after it, so an early failure leaves no marker and the rollback
  step aborts loudly ("no recorded previous sha") instead of resetting to the
  wrong commit. A second suspicion — that `[ -s nvm.sh ] && . nvm.sh` under
  `set -euo pipefail` would abort when nvm is absent — was tested and is NOT a
  bug (bash exempts the non-final command of an `&&` list); the script uses the
  explicit `if` form anyway for readability.
  **Not runtime-verified, and cannot be from here:** the deploy workflow has
  never executed. It needs the 4 repository secrets and the `production`
  Environment, and `workflow_run` only ever runs the copy of the file on the
  default branch — so the first real deploy happens after this merges to `main`.
  Recorded as such in `snapshot.md` Ops/Runtime. No application code, endpoint,
  or DB change — no FE impact, no handoff entry.

- BUG-404-01 — `GET /api/order/:id` returned **500 instead of 404** for an
  unknown-but-well-formed `ord_…` id. Fixed 2026-08-02 (`/sweep`, top 🔴 item).
  Root cause: `fetchOwnedOrder` (`apps/gateway/src/order/order.service.ts`) awaited
  its `firstValueFrom(GET_ORDER_BY_ID)` with **no** `MicroserviceErrorHandler`
  wrapper, so the orders-service `NotFoundException` thrown by `resolveOrderId`
  (`apps/orders/src/orders.service.ts:1914`, reached via the TCP handler at
  `apps/orders/src/orders.controller.ts:265`) arrived at Nest as a raw
  RpcException and was mapped to 500. Both callers were affected —
  `getOrderById` and `getPaymentUrl` (which calls the helper OUTSIDE its own
  try/catch). Fix: the `firstValueFrom` now sits in a try/catch whose catch calls
  `MicroserviceErrorHandler.handleError(error, "get order", "Orders Service")`
  (declared `: never`, so the `let order` stays definitely-assigned); the local
  `NotFound`/`Forbidden` throws deliberately stay OUTSIDE the catch so they are
  not re-wrapped. Minimal diff, no contract change beyond the status code.
  **Self-test 8/8** — run against PROD (still the pre-fix build = "before") and
  the fixed local build ("after") in one pass: PROD unknown order **500**, PROD
  unknown payment-url **500**; local unknown order **404** `"Order
ord_aaaaaaaaaaaaaaaa not found"`, local unknown payment-url **404** (same
  message), numeric id still **400** at `ParsePublicIdPipe`, own order list 200,
  own order detail 200 (payload intact), own payment-url 200, foreign order still
  **403**, unknown order as a second user **404**. tsc 0 errors, eslint clean.
  **Deployed and re-verified on PROD 2026-08-02** (commit `2cb3fbb`, build +
  `pm2 restart`): unknown order **404** `"Order ord_aaaaaaaaaaaaaaaa not found"`,
  unknown payment-url **404**, numeric id **400**, own order list 200, own order
  detail 200, and the admin branch intact (admin on an unknown id **404**, admin
  reading another user's order **200**). FE handoff written (storefront: 500→404
  on the two routes).

- Product optimistic locking — **runtime-verified on PROD 2026-08-02** after the
  deploy of the concurrent-`PATCH` fix below. Migration
  `nodeA-20260802-001-add-version-to-products` was applied to prod Aiven Node A
  through the manifest runner BEFORE the code deploy (prod forces
  `synchronize:false`); dev had auto-created the column via `synchronize:true`, so
  `db:migrate:status` still lists it `[pending]` on the DEV database — a cosmetic
  ledger gap only, the two Aiven databases are separate. Prod evidence (5/5 on
  `prod_J4m6khjmFy0s31xx`, all writes replayed the product's existing values so
  the final state matches the initial one apart from the expected `version`
  increments): detail read exposes `version`; a PATCH carrying the matching
  version → 200 and `version` advances; two concurrent `categoryIds` PATCHes →
  200 + 200 (the InnoDB S→X deadlock that used to surface as 502 is gone); a
  stale-but-DTO-valid `version` → **409** `"Product was modified by someone else
— reload it and apply your changes again"`; two racing writers sharing one read
  version → 200 + 409. Note `version` has `@Min(1)`, so `version - 1` on a
  version-1 product is a 400 (DTO bound), not a 409 — test against a product whose
  version has already grown.

- Concurrent `PATCH /api/products/:id` — races found and fixed 2026-08-02,
  runtime-verified (migration `nodeA-20260802-001-add-version-to-products`).
  **Investigation first:** local probe scripts (kept outside the repo in
  `C:\tmp\`: `lost-update-test.mjs`, `m2m-race.mjs`, `sku-race.mjs`,
  `innodb-status.mjs`) fired concurrent PATCHes at one product. `updateProduct`
  was an unguarded read-modify-write (`findProductById` → `Object.assign` →
  `save`) with no row lock, no version column and no transaction. Findings:
  - **No cross-field loss** — 7 parallel PATCHes each touching a DIFFERENT field
    all persisted, because TypeORM `save()` emits a diff-only `UPDATE`. This is
    why the bug stayed invisible in normal use.
  - **Lost update IS real when the client sends the whole form** — two racing
    full-payload saves (tab A edits price, tab B edits stock) → A's row wins
    entirely and B's edit vanishes behind an HTTP 200.
  - **Stale success bodies** — 8 concurrent PATCHes of the same field: 7/8
    callers got a 200 whose body echoes a price that is not the persisted one.
  - 🔴 **`categoryIds` races deadlocked InnoDB (5/5 rounds)** — writing the
    `product_categories` junction takes a shared FK lock on the parent `products`
    row, and the entity UPDATE that follows needs an exclusive one; two edits
    deadlocked on that S→X upgrade (`SHOW ENGINE INNODB STATUS` confirmed
    `WE ROLL BACK TRANSACTION (2)`). `ER_LOCK_DEADLOCK` escaped as **502**, and
    the surviving category set could be a merge nobody requested (callers sent
    `[17]`, `[20,21]`, `[15]`, `[17,20]` → DB ended `[15,17]`).
  - 🔴 **Unique-`sku` check-then-act race (3/3 rounds)** — two products claiming
    the same new sku concurrently both passed the `findOne({where:{sku}})` guard;
    the loser hit the unique index and got **502** instead of the intended 409.
    DB integrity itself was never at risk.
  **Fix** (`apps/product/src/product.service.ts`): `updateProduct` split into a
  transactional `applyProductUpdate` plus post-commit side effects. The
  transaction opens with `SELECT product.id … FOR UPDATE` (id-only projection so
  the eager `categories` relation is not locked) BEFORE the entity load, which
  serialises every writer of the row and converts the S→X deadlock into a plain
  wait; all validation (version, `approvalBlocked`, sku, brand, categories) and
  the save now run inside it against the same `manager`. `runProductUpdate`
  retries once on `ER_LOCK_DEADLOCK` (InnoDB can still pick us as the victim
  against an unrelated writer), and `isDuplicateEntryFor` maps `ER_DUP_ENTRY`
  naming the submitted sku to `ConflictException` — the message is checked so
  other unique indexes keep their own error. `upsertSkus`, `invalidateSearchCache`,
  `destroyDroppedImages` and `scheduleRiskRescore` deliberately stay outside the
  transaction (the first opens its own tx and does a TCP round-trip).
  **Optimistic locking:** `products.version` `@VersionColumn` on the entity + an
  optional `version` field on both the gateway and microservice update DTOs. Send
  it and a stale edit is rejected with 409
  `PRODUCT_MESSAGE.VERSION_CONFLICT`; omit it and the endpoint keeps its previous
  last-writer-wins behaviour, so the change is backward compatible.
  **Non-obvious detail worth keeping:** the old post-commit
  `productRepository.update(id, {riskScoringStatus:"pending", …})` had to be
  folded INTO the transactional save — TypeORM's `UpdateQueryBuilder`
  unconditionally appends `version = version + 1` to every entity UPDATE, so the
  separate risk reset bumped the version a second time and made the `version`
  returned to the caller instantly stale (isolated with a dedicated probe).
  Conversely `save()` never enforces a version WHERE guard (optimistic mismatch
  only comes from an explicit `setLock("optimistic")` on a SelectQueryBuilder),
  so adding the column cannot break any other writer — confirmed by reading
  `node_modules/typeorm/query-builder/UpdateQueryBuilder.js` +
  `persistence/SubjectExecutor.js`.
  **Verification:** tsc 0 errors, eslint 0 errors, prettier clean, Jest 26 suites
  / 187 tests green. Runtime: `m2m-race.mjs` 5 rounds × 4 concurrent PATCHes →
  20/20 HTTP 200 with the persisted category set always exactly one caller's
  request (was 502 in 5/5 rounds, plus phantom merges); `sku-race.mjs` 3/3 rounds
  → 409 + 200 (was 200 + 502); `version-race.mjs` → one 200 + one 409 per round
  with `version` sent, 409 on a stale replay, and 200|200 with the field omitted;
  the original `lost-update-test.mjs` re-run reports "junction consistent; price
  survived". Edge legs re-checked afterwards: unknown id 404, numeric id 400,
  `version:0` 400, unknown brand 404, unknown category 404, matching version 200
  with the incremented version echoed back, risk-relevant edit still returns
  `riskScoringStatus:"pending"` and the rescore worker still completes to
  `ready`. Test products restored.
- VNPay IPN response codes — fixed 2026-08-02, verified locally (`cef4981`, NO
  migration). Found while diagnosing PROD-PAY-02: the VNPay merchant portal's
  "Test call IPN" button kept answering `{"RspCode":"97","Message":"Checksum
  failed"}` even though the endpoint itself was healthy. The first hypothesis —
  the portal's `Kiểu mã hóa` dropdown (MD5) mismatching the SDK's SHA512 default
  — was **falsified**: the user switched it to SHA256 and 97 persisted. The real
  cause was in our code. `VNPayStrategy.verifyCallback` returned a single
  `success: result.isVerified && result.isSuccess`, collapsing two unrelated
  facts: whether the secure hash matched, and whether the transaction itself
  succeeded (`isSuccess` is just `vnp_ResponseCode === "00"` — confirmed by
  reading `node_modules/vnpay/dist/chunk-L7CUEWUR.cjs`). `handleVNPayCallback`
  then reported any declined transaction as a checksum failure. That is a spec
  deviation with a real consequence: VNPay treats every RspCode other than "00"
  as an undelivered notification and **retries the IPN**, so each failed payment
  produced a retry storm.
  **Fix:** `verifyCallback` now returns `isVerified` and `isSuccess` alongside
  the combined `success`, which is deliberately kept — the browser-return leg
  (`completeVNPayReturn`, `payments.controller.ts:164`) still wants the combined
  value, because for a user-facing result page a declined transaction genuinely
  is a failure. `handleVNPayCallback` answers `97` only on a hash mismatch, and
  logs + acknowledges a verified-but-declined callback with `00 Confirm Success`;
  nothing is persisted, so the order stays PENDING and the stale-reservation
  sweeper releases it. Blast radius is contained: all three inbound paths (gateway
  TCP, direct `POST`, direct `GET`) funnel through the same
  `handleVNPayCallback`, and the ZaloPay strategy has no equivalent conflation
  (its `success` is mac validity only — ZaloPay only calls back on success).
  **Verification:** tsc 0 errors, eslint clean, `jest apps/payments` 23/23
  (4 new callback-branch tests). Runtime-tested against the running local stack
  with payloads signed using the SDK's own algorithm: valid-signature/declined
  (`vnp_ResponseCode=24`) → `00` on gateway `GET`, gateway `POST`, and payments
  `:3007` `GET`/`POST` (this case returned `97` before the fix); tampered hash →
  `97`; valid+successful with an unknown `vnp_TxnRef` → `01 Order not found or DB
  error`. Not yet deployed to EC2 — see PROD-PAY-02 in `snapshot.md`.

- PROD-PAY-01 — CLOSED 2026-08-01, runtime-verified on prod (fix, NO migration).
  After the mitigation below was deployed, prod issued URLs again but VNPay
  rejected them: `vnp_ReturnUrl` was
  `http://localhost:5173/payment-result?order=N&method=vnpay`, which fails VNPay's
  merchant-domain check. So the mitigation's _predicted_ root cause was wrong in an
  instructive way — `buildFrontendPaymentResultUrl` was not throwing on an invalid
  `FRONTEND_URL`, it was reading the variable as **empty** and taking the silent
  `http://localhost:5173` default. **Why the env investigation dead-ended:** every
  probe contradicted the next. `VNP_TMN_CODE` from `local/nodeB/.env` provably
  reached the live process (an edited TmnCode showed up in generated URLs);
  `dotenv.parse` on that same file yielded the right `FRONTEND_URL`; a ConfigModule
  repro run from `/opt/trybuy/api` printed the correct value; the pm2 logs proved
  which PID served the request — yet `configuredOrigin` was falsy at runtime.
  `/proc/<pid>/environ` showed neither key, which is expected and therefore proves
  nothing (it only records spawn-time env, not what ConfigModule assigns later).
  Two hypotheses were falsified by reading code rather than guessing: webpack
  inlining `process.env.FRONTEND_URL` (the local bundle still contains the literal
  expression) and a second `ConfigModule.forRoot` pointing at a different env file
  (`libs/database/src/postgres-database.module.ts` uses the same
  `./local/nodeB/.env`). One lead was never resolved: the EC2 bundle was 122,551
  bytes against 139,257 locally for the same commit. **Fix shipped (`5387a63`)
  is correct under every surviving hypothesis:** (1) `ecosystem.config.js` injects
  `FRONTEND_URL` into the `payments` app's pm2 `env` — pm2-injected env wins
  structurally, because both `dotenv` and `@nestjs/config` only assign keys NOT
  already present in `process.env`, and unlike a `.env` file it is verifiable in
  `/proc/<pid>/environ`; (2) the localhost fallback now logs a `warn` on both the
  empty and the invalid-origin branch, so this failure can never again be silent.
  Validated: `tsc --noEmit` 0, eslint 0, `npx jest apps/payments` 3 suites /
  19 tests. **Prod self-test 2026-08-01, all green:** fresh VNPay order
  `ord_iwL4MdBlvXb8Ckm2` → `payment-url` 200 with
  `vnp_ReturnUrl=https://<PROD_API_DOMAIN>/payment-result?order=19&method=vnpay`
  (was localhost); fresh ZaloPay order `ord_l9caYNZDCGs6kl03` → 200 with a
  `qcgateway.zalopay.vn/openinapp?...` URL. Note `getPaymentUrl` returns the
  **stored** `orderUrl` once one exists, so every re-test of this needs a brand-new
  order. Cleanup: the 7 stale prod probe orders were canceled; the 2 fresh ones
  were left payable for the demo. Ops consequence recorded in `snapshot.md`:
  changing `FRONTEND_URL` now requires `pm2 delete payments` + `pm2 start`, since
  `pm2 restart` does not refresh the stored env snapshot. **Still unverified and
  tracked separately as PROD-PAY-02:** the inbound callback leg — whether a
  completed payment actually advances the order out of `pending` depends on
  `VNPAY_IPN_URL` being publicly reachable.
- PROD-PAY-01/mitigation — payment-URL issuance made non-fatal and self-healing
  (2026-07-31, fix, NO migration). Prod produced no gateway URL for EITHER
  provider: order create 201, but `GET /api/order/:id/payment-url` →
  `{"orderUrl":null,"status":"pending"}` forever, because `processPayment` threw
  between the row `save` and the `orderUrl` UPDATE, and every RabbitMQ redelivery
  then short-circuited on the duplicate guard and acked. Root cause narrowed
  **black-box, without SSH or log access**, by two probes that read config
  indirectly: a forged ZaloPay return (`GET /api/gateway/payment-result` → 200
  `{"gateway":"zalopay","status":"failed"}`) proved `ZALOPAY_*` are present, since
  `verifyZaloPayReturn` reads `getZaloPayConfig().key2` unguarded — which also
  proves `local/nodeB/.env` is loaded; and `VNPayStrategy` reading `getVNPayConfig()`
  in its **constructor** means the service could not have booted with `VNP_*`
  missing. With both env blocks and the factory/UPDATE eliminated, and VNPay's
  `createPayment` making no network call, the only throw site shared by both
  providers was `buildFrontendPaymentResultUrl`: `new URL("/payment-result", "")`
  raises `ERR_INVALID_URL` when `FRONTEND_URL` is empty or scheme-less (the `??`
  default only covered _undefined_). Changes, all in the payments service plus one
  gateway field: (1) the URL builder catches and falls back to a default origin
  with a warn — a misconfigured `FRONTEND_URL` can no longer abort payment
  creation; (2) `issueGatewayPaymentUrl` extracted from `processPayment` so the
  create→persist step is replayable; (3) the duplicate branch regenerates when the
  existing row has no `orderUrl` (it used to return `paymentUrl:""`, making the
  order permanently unpayable); (4) `getPaymentUrl(orderId, paymentMethod?)`
  re-issues on read for a PENDING row with no URL — this repairs orders already
  broken in production AND makes any other root cause surface synchronously in the
  HTTP body through `MicroserviceErrorHandler` instead of staying silent;
  (5) the gateway passes `order.paymentMethod` on the `get_payment_url` send
  (`OrderResponse.paymentMethod` added), since the payments row carries no method
  column. Multi-order rows (`order_id NULL`) are untouched — the JSONB fallback
  runs only when no single-order row matched, so they never enter the retry path.
  **FE contract change:** a genuine issuance failure now returns an error status
  instead of a silent 200 `{"orderUrl":null}`; COD still legitimately returns
  `{"orderUrl":null,"status":null}` (no payment row → no retry). Validated:
  `tsc --noEmit` 0, eslint 0, Jest **183/183** (3 new payments tests: fallback
  origin for `""` and a scheme-less host, retry-on-read issuing + persisting,
  stored-URL short-circuit). Prod env fix (`FRONTEND_URL` + `VNP_RETURN_URL`/
  `ZALOPAY_REDIRECT_URL`/`VNPAY_IPN_URL` in `local/nodeB/.env`) and the EC2 deploy
  remain with the user — tracked in `snapshot.md`. Cleanup: all 10 prod probe
  orders were canceled, so prod holds no leftover test data.
- DEPLOY-VERIFY-01 — 2026-07-30 prod deploy verified, after resolving PROD-INC-01
  (ops + one prod incident, NO code change). Commits `3f6e212..4d039cc` were
  verified live against `https://<PROD_API_DOMAIN>`.
  **PROD-INC-01 (prod outage, found + fixed same day):** right after the deploy every
  request that SELECTs the full `orders` entity failed — `GET /api/order/seller` 502,
  `GET /api/order/user/:id` 500, `POST /api/order` 502 — while partial-select routes
  stayed 200 (`status-counts` selects only `order.status`, `analytics` uses raw
  aggregates, `return-requests/mine` hits another table). Root cause: the prod
  `orders` table did not actually have `to_district_id`/`to_ward_code`, the only
  columns this deploy added, and prod runs `synchronize:false`. The PROD-01 entry
  below recorded the migration as applied, but that apply ran against the DEV Aiven
  MySQL — `scripts/migrate-database.mjs` resolves credentials from `local/nodeA/.env`
  RELATIVE TO THE MACHINE IT RUNS ON, and it was run from the dev workstation, not
  EC2. Fixed by executing the guarded SQL on EC2 against the service's own env
  (`INFORMATION_SCHEMA`-guarded, idempotent, additive) → both columns present in
  `defaultdb`; no pm2 restart needed and all failing routes recovered immediately.
  **V1 (5/5 PASS):** `/api/user/me`, `/api/order/user/:id/status-counts`,
  `/api/order/seller/analytics`, `/api/order/seller`, `/api/order/user/:publicId` all 200.
  **V2 (4/4 PASS — closes the GHN-ADDR-01 pending runtime test):** COD order with
  garbage free-text ward/district/province + `toDistrictId:3440`/`toWardCode:"13010"`
  → 201, `ghnOrderCode:"LARQ44"`, `shippingFee:46207`, ids persisted; the identical
  garbage address WITHOUT ids → 201 but `ghnOrderCode:null`/`shippingFee:0`, proving
  the waybill was built from the exact ids and not from name resolution;
  `PATCH /:id/ready-to-ship` → `processing` with the waybill intact; numeric-string
  `toDistrictId:"3440"` → 400 (`@IsInt()` without `@Type`, the documented FE contract).
  Both test orders were canceled afterwards (admin GHN cancel + buyer cancel) so prod
  holds no leftover test data. **V3 (4/4 PASS):** malformed VNPay callback POST and GET
  → 200 `{"RspCode":"99"}` (gateway shape guard), well-formed-bad-hash → 200
  `{"RspCode":"97"}` (payments TCP leg alive), malformed ZaloPay → 200
  `{"return_code":-1}`; no 502 on any form.
  **Found during verification, left open as BUG-404-01 in `snapshot.md`:**
  `GET /api/order/:id` answers 500 instead of 404 for an unknown order, because
  `fetchOwnedOrder` rethrows the raw RpcException without `MicroserviceErrorHandler`.
  **Prevention:** a pre-deploy migration smoke must hit a route that selects the FULL
  entity being altered (e.g. `GET /api/order/<well-formed id>` expecting 404), never
  only count/aggregate routes; and any migration apply must be run ON the target host,
  since the env file is resolved locally.
- PROD-01 — prod migration applied + catalog purge (2026-07-30, ops, NO code
  change): `nodeA-20260723-001-add-ghn-ids-to-orders` applied to the prod Aiven
  Node A ahead of the GHN-ADDR-01 code deploy. Order matters: prod forces
  `synchronize:false` (`resolveTypeOrmSynchronize`, `NODE_ENV=production`), so the
  columns can never auto-appear there; and because they are extra NULLABLE columns
  they are inert to the currently-deployed code, which makes migration-before-deploy
  a zero-downtime, no-restart step. Verified via the manifest runner: status
  `[pending]` (18 `[baseline-absorbed]` rows) → dry-run `runnable=1 blocked=0`
  (baseline sha256 `d71c77af…`, candidate `907f2f45…`) → apply → re-status
  `[applied]`. Post-migration smoke on prod: 4/4 order read paths 200
  (`GET /api/order/seller`, `/api/order/user/:id`, `/api/order/user/:id/status-counts`,
  `/api/order/seller/analytics`) — old code still SELECTs fine with the new columns
  present. Node B needed nothing: the manifest holds exactly ONE post-cutoff
  migration and it targets nodeA (verified statically, no DB connection needed —
  the dev Aiven PG host was un-resolvable at the time because the free-tier service
  had been powered off for days). Also completed the SEED-02 `--prune` cleanup by
  hard-deleting the two off-catalog leftovers (`prod_AGAo3Vq7gI6izTz1` "Nồi chiên
  không dầu TryBuy 5L", `prod_FOGcwfJmnx8PKO4A` "Áo thun TryBuy Basic") — hard
  DELETE was required because a rejected category only sets `isActive:false` and
  the product list still returns deactivated rows (see snapshot Known Issues);
  order history survives via the P2-02 order-item snapshot. Prod catalog is now 20
  products, all `active=true`, all tech, 0 `isActive:false` rows.

- VNPAY-IPN-01 — malformed VNPay callback returns a response code, not 502
  (2026-07-30, fix): `VNPayStrategy.verifyCallback` called
  `this.vnpay.verifyIpnCall(payload)` unguarded, and the SDK THROWS on a malformed
  payload (missing/garbled `vnp_*` fields) rather than returning
  `isVerified:false`. That throw propagated out of all three callers — the POST
  callback, the GET IPN, and the TCP return-url path — so a garbage or truncated
  provider callback surfaced as a 5xx. A provider callback must always answer with
  a response code, so the call is now wrapped: a throw is logged
  (`Logger.warn`) and reported as `{orderId:"", success:false}`, which the existing
  callback controller already maps to `RspCode 97` (checksum failed). No contract,
  schema, or happy-path change — a genuinely valid callback still verifies exactly
  as before. New `apps/payments/src/vnpay/vnpay.service.spec.ts` (3 tests) runs
  against the REAL SDK, not a mock, so a future SDK upgrade that throws on a new
  class of bad input still cannot turn a callback into a 5xx: no-`vnp_`-fields
  payload, `undefined` payload, and a well-shaped payload with a bad
  `vnp_SecureHash`. Validated: tsc 0 errors, `jest apps/payments` 3 suites / 15
  tests green (the run's own `WARN [VNPayStrategy] VNPay callback payload
rejected: …` lines prove the guard executes instead of throwing).

- SCALE-05b — timeout the three untimed inventory TCP calls (2026-07-30, fix):
  SCALE-05 reclassified all 172 gateway `timeout(10000)` sites into
  `TCP_TIMEOUT_MS.READ`/`WRITE`, but three inventory sends in
  `apps/gateway/src/product/product.service.ts` had NO timeout operator at all and
  were therefore missed — `INVENTORY_FIND_BY_PRODUCT_ID` (product detail),
  `INVENTORY_GET_BY_PRODUCT_IDS` (the `getAllProductsWithInventory` batch), and
  `INVENTORY_CHECK_STOCK`. Without one, a hung inventory service holds the gateway
  request open indefinitely instead of failing fast, which is precisely the
  overload failure mode SCALE-05 exists to bound. All three now
  `.pipe(timeout(TCP_TIMEOUT_MS.READ))` (5s — all are pure reads). Existing error
  semantics are unchanged: the detail call keeps its `.catch` → warn + `inventory:
null` fallback, the batch stays inside its try/catch that logs and rethrows, and
  check-stock keeps its `logger.error` path.

- SEED-02 — tech-only catalog (2026-07-30, tooling only, NO code/schema change):
  product decision — TryBuy sells consumer electronics plus the accessories and
  desk furniture around them (ốp lưng, lót chuột, bàn nâng hạ, ghế công thái học);
  no fashion/groceries/household. `scripts/seed/seed-products.mjs` now encodes
  that: `CATEGORY_SEED` = 9 tech categories (Điện thoại, Laptop, PC & Linh kiện,
  Phụ kiện, Gaming Gear, Bàn ghế Setup, Âm thanh, Thiết bị mạng, Thiết bị thông
  minh) and `PRODUCT_SEED` = 20 tech products. Script changes: `ensureCategories`
  no longer early-returns when active categories exist — it submits+approves any
  MISSING seed category, and only approves pending rows whose name is in the seed
  list (someone else's pending proposal is left alone); new `--prune` flag rejects
  every ACTIVE category absent from `CATEGORY_SEED` via
  `PATCH /api/products/categories/:id/review {action:"reject"}`, which cascades
  `approvalBlocked:true, isActive:false` onto that category's products — nothing
  is deleted, so re-approving the category restores them; `createProducts` now
  skips names already in the catalog (re-run tops up instead of duplicating) and
  `--count` defaults to the full seed list. Runtime-verified against prod
  2026-07-30: "Thời trang"(4) + "Gia dụng"(5) retired (their 2 products →
  `isActive:false, approvalBlocked:true`), 6 tech categories approved (ids 6–11),
  14 products created at stock 500, 6 skipped as existing, load-test prerequisite
  green. **Found during verification** → new Known Issue: the product list applies
  `isActive` only when the caller passes it, so deactivated/risk-blocked products
  are still returned by `GET /api/products` and
  `GET /api/products/with-inventory/all` (see snapshot Known Issues — a default
  flip needs a paired storefront ShopPage change).

- SEED-01 — catalog bootstrap script for a fresh environment (2026-07-29, tooling
  only, NO code/schema change): `scripts/seed/seed-products.mjs` unblocks
  `scripts/load/baseline.mjs`, which aborts with `No prod_ product found via
GET /api/products` on an empty catalog. Root cause chain on a fresh DB: the prod
  baseline SQL (`database/prod-baseline-20260717/nodeA-mysql-baseline.sql`) seeds
  only `resources` + `roles` — **no categories** — while `createProduct` rejects
  unknown categories (404 `CATEGORIES_NOT_FOUND`) and non-`active` ones (400
  `CATEGORIES_NOT_APPROVED`), and `createCategory` always saves `status:"pending"`.
  So a shop account alone cannot bootstrap a catalog; an admin must approve the
  categories first. The script does the whole chain: shop+admin login → POST 5
  categories (tolerates 409 duplicates) → admin `PATCH /api/products/categories/:id/review
{action:"approve"}` → POST N simple products (no `skuList`, so the gateway's
  create saga also creates the inventory row with `stockQuantity`) → re-runs
  `baseline.mjs`'s own `pickProduct` logic as a self-check. Products are created
  WITHOUT `imageUrls` — attaching images needs a real Cloudinary signed upload
  (`@IsCloudinaryUrl` + `assertCloudinaryUrlsOwnedBy`), so images are deferred to
  `PATCH /api/products/:id`. Credentials come from a gitignored `api/.env.seed`
  (template `.env.seed.example` is committed) via a dependency-free KEY=VALUE
  loader — real env vars win over the file and passwords are never logged.
  Flags: `--base` (overrides `SEED_BASE`), `--count` (≤10), `--dry-run`.
  Runtime-verified against prod 2026-07-29: 5 categories approved, 8 products
  created with stock 500, then a full `--profile smoke` baseline run passed 5/5
  scenarios incl. a 201 checkout probe.

- GHN-ADDR-01 — durable GHN address ids at checkout (2026-07-23, sweep): fixes the
  long-standing Known Issue where GHN free-text ward/district/province names could
  resolve to a wrong-but-valid GHN location (short master-data names match many
  free-text parts by containment). Root fix: capture the exact GHN ids at checkout
  instead of resolving free-text at ship time. **Contract (additive, backward-
  compatible):** `POST /api/order` and `POST /api/order/shipping-fee` now accept
  optional `toDistrictId` (GHN DistrictID, int ≥1) + `toWardCode` (GHN WardCode,
  string ≤20) — both picked from the existing `GET /api/shipping/districts|wards`
  proxy. When BOTH are present the waybill create + fee preview use the exact ids
  and skip `resolveAddressToGhnIds` name resolution entirely; a partial pair (one
  missing) is treated as absent → legacy free-text fallback, so existing callers
  are unaffected. **Wiring:** gateway DTOs `CreateOrderDto`/`ShippingFeeDto` →
  gateway `order.service.ts` forwards the two fields on all three TCP sends
  (`CREATE_ORDER`, `CREATE_MULTI_SELLER_ORDER`, `CALCULATE_SHIPPING_FEE`) →
  `orders.controller.ts` `toGhnResolvedAddress` guard builds a `GhnResolvedAddress`
  → `OrdersService.placeOrder`/`placeMultiSellerOrder` persist `orders.to_district_id`
  /`to_ward_code` and forward the resolved pair into the fee preview →
  `GhnService.buildShippingOrderBody`/`previewShippingFee`/`createShippingOrder`
  consume it (new optional `resolvedIds?: GhnResolvedAddress` param + `toResolvedAddress`
  entity→resolved guard). New `GhnResolvedAddress` interface in `ghn.types.ts`;
  new nullable columns on `order.entity.ts`. **Migration:**
  `database/migrations/nodeA/20260723-001-add-ghn-ids-to-orders.sql`
  (`nodeA-20260723-001-add-ghn-ids-to-orders` in the manifest — idempotent,
  INFORMATION_SCHEMA-guarded; orders runs `synchronize:true` so dev auto-adds the
  columns, SQL is for fresh/`synchronize:false` DBs). Validated: tsc 0, eslint 0,
  prettier clean; `db:migrate:dry-run --target=nodeA` lists it as the sole runnable
  candidate. **Runtime self-test (live gateway, user `canceltest1779978329`):**
  fee preview with valid ids → 201 (GHN responded); valid free-text no ids → 201
  (legacy path intact); **real street + GARBAGE ward/district/province names +
  valid ids → 201 (name resolution bypassed — the fix)**; SAME garbage names, no
  ids → 400 (`Cannot resolve province "wwwww"`); partial pair (district only) →
  201 free-text fallback; `toDistrictId:"abc"` → 400 validation. Full order-create
  persistence leg reached the authoritative stock-reserve step (new fields accepted
  - validated) but could not complete a 201 because this dev env's PG inventory has
    0 availableStock for all products (pre-existing seed gap, unrelated) — the GHN
    build-body core it would exercise at ship time is already proven by the fee-preview
    bypass test. FE handoff (storefront checkout) written to `frontend-handoff.md`.
    Follow-up (not scheduled): the GHN admin `update-receiver` path still rewrites
    only the free-text head and does not update the persisted ids.

- SCALE-07 — gateway inventory-read TCP timeouts (2026-07-22): added the missing
  `.pipe(timeout(TCP_TIMEOUT_MS.READ))` (5s, pure reads) to the three
  `inventoryClient.send(...)` calls in `apps/gateway/src/product/product.service.ts`
  that were shipped uncapped: `getProductWithInventoryById`
  (`INVENTORY_FIND_BY_PRODUCT_ID`, keeps its existing `.catch()` degradation),
  `getAllProductsWithInventory` (`INVENTORY_GET_BY_PRODUCT_IDS`), and
  `checkProductStock` (`INVENTORY_CHECK_STOCK`). These three were missed by
  SCALE-05's "all 172 timeout sites reclassified" pass because they never had a
  `timeout(10000)` to reclassify — a half-open / GC-stalled / deadlocked Node B
  inventory service (which never rejects, unlike a crash's fast ECONNREFUSED)
  would hang product-detail-with-inventory, product-list-with-inventory, and the
  checkout stock check with no cap, pinning the single gateway process under
  load. Audit-confirmed the other 4 inventory sends in the file (2 write-path
  `INVENTORY_CREATE`/`INVENTORY_REMOVE_BY_PRODUCT` → WRITE 10s, 2 other read
  batches) were already piped; all 7 inventory sends now carry a timeout.
  Single-file, no contract/response-shape change, no migration. Validated: tsc 0,
  eslint 0, prettier clean. Runtime self-tested 3/3 on the live stack —
  `GET /api/products/with-inventory/all?limit=2` → 200 (rows carry `inventory`),
  `GET /api/products/prod_ffc802c681d211f1/with-inventory` → 200,
  `GET /api/products/prod_ffc802c681d211f1/stock-check?quantity=1` → 200
  (`available:true, availableStock:99`) — happy-path behavior unchanged. No FE
  impact (internal resilience only).

- Snapshot hygiene (2026-07-22): closed the stale "database.md index/entity info
  is out of date" Known Issue (originally logged 2026-07-02). Verification —
  cross-checked all 33 live `@Entity` table names against the entity/service map
  in `ai-docs/agent-context/database.md`: 100% match, including the post-note
  additions (`order_return_requests`, `vouchers`, `voucher_redemptions`,
  `wishlist_items`, `product_risk_feedback`, `user_addresses`). The doc was
  rewritten lean at the 2026-07-17 baseline cutoff and no longer carries any
  index/uniques claims, so the "out of date" note no longer applied. No doc edit
  needed; removed the note from snapshot Known Issues.

- DEP-01 — npm audit triage + safe remediation (2026-07-22): swept the
  dependency-vulnerability backlog. Baseline `npm audit` = 28 findings (2
  critical, 12 high, 12 moderate, 2 low). Every finding was mapped to
  direct-vs-transitive and runtime-vs-dev exposure, then remediated with a
  plain `npm audit fix` (NON-force — only semver-compatible upgrades, 44
  packages changed, 6 added). Result: **28 → 10 findings; all 2 critical + 12
  high eliminated.** Runtime-exposed packages cleared: axios (prod HTTP client
  to GHN/ZaloPay/VNPay), typeorm 0.3.28→0.3.31 (SQL injection in
  UpdateQueryBuilder/SoftDeleteQueryBuilder `orderBy` on MySQL — directly
  relevant), ws 8.20.1→8.21.1 + engine.io/engine.io-client/socket.io-adapter
  (WS memory-DoS on chat/notification namespaces), form-data (CRLF injection),
  multer + @nestjs/platform-express 11.1.19→11.1.28 (upload DoS), @nestjs/swagger
  11.4.2→11.4.6 + js-yaml (merge-key DoS), qs + body-parser (express query/body
  DoS), fast-uri (path traversal), brace-expansion (DoS). Dev/build-only cleared:
  @babel/core, shell-quote (critical, under `concurrently`), and the critical
  `@xhmikosr/decompress` (zip-slip) + high `piscina` (prototype-pollution→RCE).
  Validation all green post-upgrade: `tsc --noEmit` 0 errors, `npm run build`
  10/10 services (webpack), `npm run lint` 0 errors (7 pre-existing e2e
  warnings), `npm test` 24 suites / 176 tests passed. Also removed the redundant
  direct `@swc/cli` devDependency (it duplicated the copy already pulled in
  transitively by `@nestjs/cli`). **Accepted residual (10 moderate):** all are
  `file-type`/`@xhmikosr/*` DoS reachable ONLY through the build chain
  `@nestjs/cli@11.0.21 → @swc/cli@0.6.0 → @xhmikosr/*` — build-time only, zero
  production runtime exposure. `npm audit fix --force` (which would force the
  breaking `@swc/cli@0.8.1` under @nestjs/cli's 0.6.x range and probably break
  `nest build`) was deliberately NOT run; these clear upstream when @nestjs/cli
  bumps @swc/cli. No API/response/contract change → no FE handoff. Execution note:
  the agent is denied npm install/uninstall/audit-fix, so the user ran the
  mutating commands via `!` while the agent did the triage, validation, and
  bookkeeping.

- SCALE-03 — nginx load-absorption layer (2026-07-20): rewrote
  `nginx/trybuy.conf` (+ `nginx/trybuy-local.conf` docker mirror pointing at
  `host.docker.internal:3000`). **(a) Rate limiting** — http-level
  `limit_req_zone` 30r/s per `$binary_remote_addr` (10m zone) applied with
  `burst=60 nodelay` on the API locations, `limit_conn 32`, both returning 429;
  `/zalopay/callback`, `/vnpay/callback`, and `/socket.io/` are exempt
  (providers retry on their own schedule; sockets are long-lived). **(b)
  Upstream keepalive** — `upstream trybuy_gateway { server 127.0.0.1:3000;
keepalive 32; }` + `proxy_http_version 1.1` + `Connection ""` on non-WS
  locations (the old conf forced `Connection "upgrade"` on `/`, which killed
  reuse); `/socket.io/` keeps upgrade headers + 300s read timeout. **(c)
  gzip** — JSON/text types, level 5, min 1024, `gzip_vary` (no Node
  compression middleware needed). **(d) 5s micro-cache** — `proxy_cache_path
/var/cache/nginx/trybuy` (10m keys, 100m max) with `proxy_cache_lock on`
  (stampede guard) + `proxy_cache_use_stale updating` on a regex matching
  EXACTLY the four @Public user-invariant catalog GETs: `GET /api/products`,
  `/api/products/prod_<id>`, `/api/products/brands`, `/api/products/categories`
  (verified all four are `@Public()` in `product.controller.ts` — never widen
  the regex to authenticated routes or nginx serves one user's response to
  everyone; POSTs on the same paths pass through since only GET/HEAD is
  cached, and Set-Cookie responses are never stored). `X-Cache-Status` header
  exposed. **(e) SCALE-05 remainder** — gateway
  `CustomRateLimitGuard` now supports `RATE_LIMIT_SKIP_PUBLIC_GET=true`
  (default off): skips the Redis counter for `@Public` GET/HEAD routes with NO
  explicit `@RateLimit` decorator (explicit limits like login/webhook always
  still enforced) — set ONLY in prod behind nginx `limit_req`; added to
  `local/nodeA/.env.production.example`. 5 new unit tests
  (`rate-limit.guard.spec.ts`). Verified: `nginx -t` green on the prod conf in
  a docker nginx:alpine (dummy certs mounted at the letsencrypt path); live
  docker nginx on :8088 against the running gateway → list MISS→HIT→HIT within
  TTL, `EXPIRED` after 5s, categories cached, gzip `Content-Encoding: gzip`,
  `/api/user/me` passes through uncached (401, no cache header), burst of 150
  concurrent → 65×200 / 85×429 served at nginx before Node. tsc/eslint clean.
  Deploy notes: `mkdir -p /var/cache/nginx/trybuy` (step added to conf
  header); tune rate/burst upward if legit FE fan-out trips 429 (OQ-6).
  Throughput attribution on the target VPS stays with SCALE-06.
- SCALE-05 — overload failure-mode tuning: timeout split + atomic throttle +
  backpressure shed (2026-07-19): three parts. **(a) TCP timeout split** —
  new `TCP_TIMEOUT_MS = { READ: 5000, WRITE: 10000 }` in
  `libs/constant/tcp-timeout.constant.ts`; a codemod reclassified all 172
  gateway `timeout(10000)` sites by enclosing method: read-only queries
  (get/find/list/search/check/resolve/validate…) → 5s so a slow service sheds
  stuck reads instead of parking sockets 10s; mutations AND any call whose
  downstream leg hits an external API (GHN admin/sync/webhook, shipping
  master-data, ZaloPay/VNPay callbacks + payment-url, invoice PDF) keep 10s.
  Ambiguous read-shaped helpers (enrichment/expose batch lookups) were left
  conservatively at WRITE. **(b) Atomic rate-limit window** — new
  `CachedService.incrementWithWindow(key, ttl)` (Lua: `INCR` + `EXPIRE` iff
  `TTL < 0`, one atomic script) replaces the guard's non-atomic
  `incr` → `expire if count===1` pair in
  `apps/gateway/src/common/guards/rate-limit.guard.ts`. Fixes the Known Issue
  where concurrent load lost the EXPIRE and left `throttle:*` keys at TTL -1
  → permanent 429; the TTL<0 condition also self-heals keys already stuck.
  Runtime-verified: seeded a TTL -1 key → one request re-armed it (TTL 59);
  10 rapid requests → 6×200 then 4×429 with TTL still positive. **(c)
  Backpressure shed** — `apps/gateway/src/common/backpressure.ts`
  (`monitorEventLoopDelay`, mean sampled each
  `BACKPRESSURE_SAMPLE_INTERVAL_MS`=1000) registered in `main.ts` right after
  security headers, BEFORE body parsing: when mean event-loop delay exceeds
  `BACKPRESSURE_MAX_EVENT_LOOP_DELAY_MS` (default 500) it answers 503 +
  `Retry-After` (default 2s) in the standard error envelope instead of letting
  every queued request time out at once. Exempt: `/zalopay/callback`,
  `/vnpay/callback`, `/ghn/webhook`, `/api/ghn/webhook`, `/live`, `/ready`,
  `/health` (providers retry on their own schedule; a shed callback could lose
  a payment confirmation). Kill switch `BACKPRESSURE_ENABLED=false`. 4/4 unit
  tests (`backpressure.spec.ts`: pass-through, shed shape, exemptions, sample
  caching). tsc/eslint clean; anon + auth reads (products list, cart, buyer
  order list) still 200 on the dev stack. Left for SCALE-03: skip the Redis
  rate-limit guard on `@Public` cacheable GETs once nginx `limit_req` owns L7
  flood control.

- SCALE-01b — env-gated gateway pm2 cluster mode (2026-07-19): closes SCALE-01
  (part a = Redis Socket.IO adapter, shipped earlier same week). Change:
  `ecosystem.config.js` gateway entry now reads `GATEWAY_INSTANCES` (default 1
  → fork, identical to before); >1 switches `exec_mode:"cluster"` with that
  instance count — `GATEWAY_INSTANCES=4 pm2 start ecosystem.config.js --env
production`. Safe because gateway HTTP is stateless (JWT cookie) and WS
  broadcast is cross-instance via the SCALE-01a Redis adapter; the gateway
  holds no SQL pool so the SCALE-02 per-service budget is unaffected.
  Verified with ×4 on the prod build: 4 workers online, 0 restarts, 0 non-2xx
  across all load probes, and a Socket.IO smoke (8/8 connects to `/chat`,
  `transports:["websocket"]`, token auth) proving websocket-only needs no
  sticky sessions across workers. Measurement (4th "Recorded baselines" entry
  in `scripts/load/baseline.mjs`; raw `scripts/load/results/2026-07-19-scale01b-*`):
  on the shared dev machine throughput showed NO stable gain (anon list
  428–923 req/s noisy vs 790 stable single-instance; auth cart ~92.6 vs 101.7
  req/s — DB-bound, unchanged as expected) because the load generator + 13
  Node processes + Redis share the same 12 cores. Decision: keep default 1;
  prod may raise it ONLY after (1) FE ships websocket-only transport on
  `/chat` + `/notifications` (storefront handoff entry written) and (2) a
  re-measure on the target VPS with an external load source shows a gain.

- SCALE-04 — gateway micro-cache for hot @Public product reads (2026-07-19):
  full-response Redis cache-aside (TTL 10s) added in
  `apps/gateway/src/product/product.service.ts` (+ `CachedModule` in
  `product.module.ts`) for `GET /api/products` (key
  `gw:products:list:<stable-sorted-query-json>`, same stable-key technique as
  the product service's `buildSearchCacheKey`) and `GET /api/products/:id`
  (key `gw:products:detail:<publicId>`). Rationale: the post-SCALE-02 61 req/s
  ceiling persisted on an identical URL even though the product service list is
  already cached 5s — the binding leg was the gateway's uncached per-request
  user-enrichment TCP (`GET_USERS_BY_IDS` → user MySQL, pool 16 ≈ 64 rps).
  Both routes are user-invariant (no `req.user` in the response), so caching
  the FINAL exposed payload (public ids applied) is safe and collapses product
  TCP + user TCP + expose into one local Redis GET. Details: warn-and-continue
  on any Redis failure (cache down ≠ request fails); not-found detail responses
  are never cached; `updateProduct`/`deleteProduct` best-effort invalidate the
  detail key + all list keys (10s TTL bounds staleness regardless). Validation:
  tsc/eslint clean; ownership spec 7/7 (mock gained a CachedService stub).
  Runtime self-test (dev stack): list cold 200/0.95s → warm 200/0.22s, detail
  cold 200/1.17s → warm 200/0.22s, bodies byte-identical except the per-request
  envelope `timestamp`; `gw:products:detail:*` key observed then expired ≤10s.
  No FE impact (response shape unchanged). Found during self-test: stale
  `throttle:*` Redis key with TTL -1 caused a permanent 429 — recorded in
  snapshot Known Issues (fix scoped to SCALE-05b). Prod-build re-measure done
  same day (3rd "Recorded baselines" entry in `scripts/load/baseline.mjs`;
  raw JSON in `scripts/load/results/2026-07-19-scale04-*.json`): anon product
  list 61 → 798 req/s at c=50 (p50 766ms → 51ms), detail 1692 req/s, and
  c=500 — previously total collapse — now completes 15132×2xx at 757 req/s
  with ~3.6% err/timeout; zero 500s, zero pm2 restarts. Cached anon reads are
  now bound by the single gateway Node process (SCALE-01b is the next lever);
  uncached auth paths keep their ~102 req/s ceiling from the SCALE-02 run.

- SCALE-02 — per-service DB pool budget under the Aiven-free connection caps
  (2026-07-19): `ecosystem.config.js` now sets `MYSQL_POOL_SIZE`/`PG_POOL_SIZE`
  per pm2 app (dotenv never overrides already-set env, so pm2 wins over the
  shared `local/node{A,B}/.env`). Budget: MySQL product 20 / user 16 / orders
  16 / social 6 / notification 4 / chat 6 = 68 < `max_connections` 76 (measured
  live on Aiven free); PG inventory 5 / payments 4 / rewards 3 = 12 < 20 (11
  already in use when measured). Why a budget instead of one big number: the
  user's flat `MYSQL_POOL_SIZE=50` across all 6 MySQL services exceeded the 76
  cap under load → ~35% of responses were HTTP 500 "Too many connections"
  (probe c=50: 1558×200 + 834×500). With the budget: zero 500s at c=50–500.
  Measured gains vs the pool=10 baseline (same prod build + pm2, Aiven India
  ~250ms roundtrip; full numbers in `scripts/load/baseline.mjs` header +
  `scripts/load/results/2026-07-19T11-23-51-388Z-500.json`): anon product-list
  ceiling 40 → 61 req/s (bound by the 16-conn user-enrichment pool ≈ 64 req/s
  theoretical); auth cart 59.6 → 101.7 req/s (0 err at c=500, 3051 completed
  vs 0 before); 500-profile completed responses S1 213→1314, S2 0→1389;
  order list (S4) still saturates at c=500 (client timeouts only, no non2xx).
  Verdict: ~200–300 concurrent degraded (was ≲100–150). Structural note:
  Aiven free's 76 conns × ~250ms ≈ 300 req/s TOTAL across all services —
  bigger pools cannot pass this wall; next levers are SCALE-01b (gateway
  cluster, divide pool budget by instances) and SCALE-03/04 (caching).
  Ops follow-up for the user: lower `.env` `MYSQL_POOL_SIZE` to ~10 and
  `PG_POOL_SIZE` to ~5 (dev watch mode reads `.env` directly; the pm2
  override only protects prod runs).

- SCALE-06 (evidence half) — official concurrency baseline recorded
  (2026-07-19): ran against a REAL prod build (`npm run build` + pm2 fork ×1
  per service on the dev machine, Aiven remote DBs, `RATE_LIMIT_DEFAULT_LIMIT`
  raised to 100000 by the user). Result: **500 concurrent = collapse** — S1
  completed 213/2000 (p50 9004ms), S2/S3/S4 completed ZERO requests; all
  failures were client-side connect/timeout errors (zero non2xx, zero
  service crashes — all 10 pm2 apps stayed online). Capacity probes found a
  hard **~40 req/s throughput ceiling** on the anon product-list path
  (identical at c=50/100/200 while p50 grew 1166→2338→4684ms — pure queue
  saturation), matching `MYSQL_POOL_SIZE=10` × ~250ms Aiven roundtrip; the
  auth cart path did ~60 req/s (p50 826ms, 0 err at c=50). Verdict recorded
  in the script header: current stack handles ≲100–150 concurrent with
  degraded latency; 1k/5k runs skipped as moot. Data directly implicates
  SCALE-02 (DB pool size) as the first lever, then SCALE-01b (gateway
  cluster). Raw JSON: `scripts/load/results/2026-07-19T09-53-45-278Z-500.json`.
  Checkout load (`--write`) intentionally not exercised (would flood Aiven
  with real orders); contract probe only.

- SCALE-06 (script half) — load-test baseline runner (2026-07-19, sweep): new
  `scripts/load/baseline.mjs`, an autocannon-based runner (autocannon CLI is
  the tool actually installed globally; k6 is not). Scenarios: S1 anon
  `GET /api/products?page=1&limit=20`, S2 anon product detail, S3 auth
  `GET /api/cart`, S4 auth `GET /api/order/user/:usrId` (cookie JWT from
  `LOAD_USER`/`LOAD_PASS` env — credentials never hardcoded), S5
  `POST /api/order` checkout (full load only under `--write`, which creates
  real COD orders auto-swept by the 24h stale-reservation sweeper; without
  `--write` a single contract probe runs). Profiles `smoke|500|1k|5k`; summary
  table (req/s, p50/p95/p99, error %, 429 count) + raw autocannon JSON saved
  to `scripts/load/results/`. Implementation notes: spawns the autocannon CLI
  via `node <resolved cli.js>` with NO shell — on Windows `shell:true` mangled
  the `-H "Cookie: …"` quoting and every auth request 401'd; error % =
  `(non2xx + socketErrors) / (completed + socketErrors)` since autocannon's
  `errors` counter is socket-level and can exceed `requests.total`; the
  checkout product is picked by scanning page 1 for the first product with
  `availableStock ≥ 1` via `GET /api/inventory/product/:id` (first listed
  product had no inventory row → "Unable to reserve stock" 400). Smoke-verified
  2026-07-19: 5/5 scenarios valid (S1/S2/S4 0% err, S3 one transient 502,
  checkout probe 201 `ord_yUc1wnH80EpxYkaF`). Smoke numbers are explicitly NOT
  recordable baselines (dev `nest --watch` target, 15 req/s cap). REMAINING:
  official 500→1k→5k runs against a prod build (pm2 + raised
  `RATE_LIMIT_DEFAULT_LIMIT`) — user-coordinated; record results in the script
  header. No FE impact, no migration, no runtime code touched.

- SCALE-01a — Socket.IO Redis adapter on the gateway (2026-07-19, sweep): new
  `RedisIoAdapter` (`apps/gateway/src/common/redis-io.adapter.ts`) extends
  NestJS `IoAdapter` and attaches `@socket.io/redis-adapter` (new dep,
  user-installed) built on two ioredis pub/sub clients using the same
  `REDIS_HOST/PORT/PASSWORD` env as `@app/cached`. Wired server-wide in gateway
  `main.ts` (`useWebSocketAdapter` before `listen`), so BOTH WS namespaces
  (`/chat`, `/notifications`) broadcast through Redis — prerequisite for
  multi-instance gateway (SCALE-01b). Boot behavior: 3s connect probe; if Redis
  is unreachable the adapter logs a warn and falls back to the default
  in-memory adapter (single-instance WS keeps working, gateway never fails to
  start because of Redis). Both clients carry `error` listeners so an idle
  Redis drop can't become an uncaught exception (nodeB-crash lesson); ioredis
  auto-reconnects after boot. No contract change for FE (same origin/port/
  namespaces/auth). Verified: `tsc --noEmit` + eslint clean; Redis
  `PUBSUB CHANNELS` shows `socket.io-request/response#/chat#` +
  `#/notifications#` subscriptions (adapter live); runtime self-test 6/6 —
  login×2, `POST /api/chat/conversations` (conv\_...), WS connect both
  namespaces, chat round-trip A→B via room broadcast (`msg_...` received),
  `/notifications` stays connected.

- Port-bind architecture alignment (2026-07-18): VPS `ss -lntp` audit showed two
  binds violating the "only Nginx is public" rule. (1) chat hardcoded
  `host: "0.0.0.0"` on TCP 3012 → now `TCP_HOST` (`127.0.0.1`) like every other
  internal service. (2) product had a stray HTTP `app.listen(PRODUCT_TCP_PORT +
100)` (= 3106, all interfaces, zero HTTP routes) → removed, replaced with
  `app.init()` (same fix as inventory 3002 below). (3) gateway `app.listen(port)`
  bound all interfaces → now `app.listen(port, process.env.GATEWAY_HOST ||
"0.0.0.0")`; dev behavior unchanged, VPS must set `GATEWAY_HOST=127.0.0.1`.
  Note: no listener on 3004 is CORRECT — rewards is RMQ-only, no TCP server.
  tsc/eslint clean; runtime-verified locally (chat on `127.0.0.1:3012`, 3106
  gone, gateway → product HTTP 200). No FE impact, no migration.

- Inventory double-bind on port 3002 fixed (2026-07-18): `apps/inventory/src/main.ts`
  bound port 3002 twice in the same process — the TCP microservice on
  `TCP_HOST:3002` and then an HTTP `app.listen(3002)`. Windows dev tolerated the
  specific+wildcard coexistence, but on the Linux PM2 deploy the HTTP bind hit
  EADDRINUSE while PM2 still showed the service online. Inventory has zero HTTP
  routes (controller is `@MessagePattern`/`@EventPattern` only), so the fix
  removes the HTTP listener entirely (`startAllMicroservices()` + `app.init()`,
  same pattern as rewards) instead of moving it to another port. tsc/eslint
  clean; runtime-verified locally: netstat shows a single `127.0.0.1:3002`
  listener, and gateway → TCP inventory reads return 200/404 correctly. No FE
  impact, no migration.

- UP-08 upload-signature PUBID compatibility (2026-07-17, sweep): the deprecated
  `userId` query param on `POST /api/upload/signature` no longer requires an
  integer — it is now an optional free-form string (still ignored; the JWT user
  is authoritative), so a client sending the opaque `usr_...` id can never break
  uploads with `400 "userId must be an integer number"` again. Swagger for
  `publicId` now states the numeric-owner-prefix contract (`<internalId>_...`,
  `usr_...` prefixes rejected 403, omit to get a server-generated id). No service
  logic change. 3 new DTO-validation unit tests (upload suites 22/22), tsc/eslint
  clean; runtime-verified 5/5 (usr* userId → 201, param-less → 201 with `20*...`
  id, foreign numeric userId ignored, usr\_-prefixed publicId → 403, unauth → 401).

- GHN shipping-history public-id boundary fix (2026-07-17):
  `GET /api/order/admin/ghn/orders/:orderId/history` now projects the validated
  `ord_...` path id onto every response row instead of exposing the raw numeric
  `shipping_history.order_id` bigint value. The Orders service and database keep
  numeric IDs internally. Added a gateway regression test for the former
  `"120"` leak. Prettier, ESLint, TypeScript, gateway build, and the targeted
  Jest suite (10/10) passed. Authenticated runtime checks returned 200 for GHN
  list/history; the first 20 local orders had no history rows, so the non-empty
  payload assertion is covered by the regression test.

- Database migration-history squash (2026-07-17): established the production
  baseline as the release cutoff, removed 74 standalone root/app-local/unused
  Docker-init SQL files whose final schema is already represented by the Node
  A/Node B baseline, removed 3 destructive/demo inventory setup scripts, and
  reset the incremental manifest to zero post-cutoff migrations. Manifest v2 now
  validates baseline hashes and classifies the 18 Node A / 3 Node B historical
  tracking IDs as `baseline-absorbed`, so existing databases keep their audit
  rows without requiring retired files. Updated database/deployment guidance;
  no Aiven connection or schema apply was performed.

- Production fresh-database baseline package (2026-07-17): audited the
  incremental-only migration manifest and generated reviewed, engine-specific
  schema imports for empty Aiven Node A MySQL and Node B PostgreSQL databases
  under `database/prod-baseline-20260717/`. The package creates the full current
  TypeORM schema, seeds only required roles/resources/payment methods, and
  baselines enabled manifest entries in `schema_migrations` using their current
  checksums. Added import gates, post-import verification queries, known schema
  caveats, and package-level SHA-256 checksums. No production connection or
  database apply was performed.

- PUBID-00-07 full regression audit and stable historical product references
  (2026-07-17, migration
  `nodeA-20260717-007-snapshot-product-public-id-on-order-items` APPLIED to
  Aiven): cross-domain runtime coverage found one real PUBID-05 regression:
  hard-deleting a product made historical order `items[].productId` become
  `null`, because the gateway resolved the public id from the live product row.
  Order items now persist the checkout-time product public id and use that
  snapshot for storefront and GHN order responses; the internal snapshot field
  is stripped at the HTTP boundary. Existing rows were backfilled where the
  product still existed; already-deleted legacy rows cannot be reconstructed.
  Validation passed across all PUBID domains: 22/22 Jest suites (163/163 tests),
  TypeScript, lint (0 errors; 7 pre-existing scaffold warnings), all 10 app
  builds, 25/25 broad runtime checks, 10/10 numeric-id/DTO rejection and
  mutation checks, chat REST/WS 23/23, plus a full product -> inventory -> cart
  -> COD order -> cancel -> product deletion lifecycle proving the historical
  order still returns its `prod_...` reference.

- PUBID-07 — cross-reference sweep and contract lock (2026-07-17): converted
  remaining HTTP/WS references for already-public domains, including user ids
  in orders/GHN, products, cart, chat participants/messages, notifications,
  addresses, and social follow/admin payloads; product ids in inventory; and
  post/comment references in social/notification shapes. Catalog `userId`
  filtering now accepts `usr_...` and resolves it internally. Internal DB/TCP
  FKs remain numeric. Gateway routes/DTOs now reject numeric forms for converted
  references. Added the invariant to `$review` and documented the design in the
  root README/API context. No PUBID-07 schema migration was required. Runtime
  verification covered authenticated storefront/GHN lists, social create/read/
  delete, inventory lookup, numeric 400 cases, and chat REST/WS; regression
  suite 73/73, chat scripts 23/23, tsc and full build passed. Separate
  storefront and GHN-console handoffs were written.

- PUBID-06 — post and comment opaque public ids (2026-07-17, migration
  `nodeA-20260717-006-add-public-id-to-posts-comments` APPLIED to Aiven): posts
  now expose/accept `post_<16 alnum>` and comments/replies `cmt_<16 alnum>` on
  feed/detail/create/edit/delete/like/report, comment/reply trees, follow feed,
  and admin moderation routes. Notification social metadata now carries
  `post_...` and `usr_...`. The guarded migration adds/backfills unique
  `public_id` columns on `posts` and `comments`; owning-service TCP handlers
  resolve public ids while preserving numeric internal callers. Runtime tests
  covered public feeds, authenticated post/comment/reply lifecycle, opaque
  nested references, and numeric route rejection.

- PUBID-05 — product opaque public ids (2026-07-17, migration
  `nodeA-20260717-005-add-public-id-to-products` APPLIED to Aiven): BREAKING API
  change — catalog product `id` and every HTTP product reference now use
  `prod_<16 alnum>`. Numeric product route params are rejected with 400. Product
  references were converted across SKU payloads, wishlist/reviews, risk tools,
  cart/checkout DTOs, orders, social, inventory-enriched responses, and
  `GET /api/order/admin/ghn/orders/:id` local-order items. Internal TCP, DB FKs,
  inventory, cart, order, and social persistence remain numeric. Runtime checks
  covered catalog list/detail, numeric rejection, and GHN detail product refs.
  Storefront and GHN-console handoffs were written separately.

- PUBID-04 — address, notification, and return-request opaque public ids
  (2026-07-17, migration
  `nodeA-20260717-004-add-public-id-to-addresses-notifications-returns` APPLIED
  to Aiven): `addr_`, `ntf_`, and `rr_` replace numeric ids at HTTP/WS
  boundaries. Address mutation params, notification mark-read, and return-review
  params accept only their matching prefix (numeric refs return 400).
  Notification list/push `orderId` now uses the parent `ord_` id; return-request
  list/create/review shapes expose their own `rr_` plus parent `ord_`. Internal
  DB/TCP identifiers remain numeric. Runtime checks covered non-empty address,
  notification, and managed-return lists plus all three numeric-param failures.
  Storefront handoff was written.

- PUBID-03 — chat opaque public ids (2026-07-17, migration
  `nodeA-20260717-003-add-public-id-to-chat` APPLIED to Aiven BEFORE code —
  chat runs `synchronize:false`, so the guarded SQL
  (`database/add_public_id_to_chat.sql`: `conversations.public_id` +
  `messages.public_id` VARCHAR(32), `conv_`/`msg_` UUID-hex backfill, guarded
  unique indexes, INPLACE/LOCK=NONE) is REQUIRED on any fresh DB before this
  code runs): BREAKING API change — every HTTP/WS chat id is now opaque.
  Conversations: `id: conv_<16 alnum>` on `POST/GET /api/chat/conversations`
  (+ `lastMessage.id: msg_...`); route params `GET .../:id/messages` and
  `POST .../:id/read` take ONLY `conv_` ids (numeric → 400 via
  `ParsePublicIdPipe(conv_)`; unknown → 404; non-member → 403). Messages:
  `id`/`parentMessageId` are `msg_...`, `conversationId` in message rows is the
  `conv_` string. WS `/chat`: `join`/`send_message` payloads take
  `conv_`/`msg_` strings; `new_message` emits the identical exposed shape via
  shared `exposeChatMessage` (gateway `chat.types.ts` — `ChatMessageTcp`/
  `ChatConversationTcp` TCP shapes + `exposeChatConversation`). Chat service:
  `publicId` columns on both entities, `generatePublicId` on create,
  `lookupConversationId`/`resolveConversationId` (`number | string` — internal
  numeric callers keep working), batched parent-public-id attach in
  `getMessages` (one `In(parentIds)` query per page), `sendMessage` resolves
  `msg_` parent refs and NOW VALIDATES the parent exists in the same
  conversation (400 `INVALID_PARENT_MESSAGE` — previously any numeric parent
  was accepted unvalidated); `SendMessageDto` replaced by `SendMessagePayload`
  (dto file deleted). `otherUserId`, `user1Id`/`user2Id`, `senderId` stay
  numeric until PUBID-07. Test scripts `scripts/test-chat-{ws,reply}.mjs`
  updated to the new contract (WS on gateway :3000, conv* arg, msg* assertions,
  new invalid-parent negative test). Runtime-verified: 7 REST checks (create/
  list/messages/400/404/403/mark-read) + 14 WS checks (9 + 14 script totals)
  all pass. FE handoff entry written to `../.agent-local/frontend-handoff.md`.

- PUBID-02 — users opaque public ids (2026-07-17, migration
  `nodeA-20260717-002-add-public-id-to-users` APPLIED to Aiven — guarded
  `users.public_id VARCHAR(32)` add + `usr_` UUID-hex backfill + guarded unique
  index; user service also runs `synchronize:true` so dev auto-syncs):
  BREAKING API change — every HTTP user id is now `usr_<16 base62>` (hex for
  backfilled rows). Converted surfaces: `POST /api/user/{login,register}` user
  object, `GET /api/user/me`, `GET/PATCH /api/user/:id` (numeric → 400 via
  `ParsePublicIdPipe(usr_)`), admin `GET /api/user?page=&limit=`,
  `GET /api/user/featured-sellers`, and ALL user embeds: product list/detail
  `user{id,...}` (`enrichProductWithUserInfo`/`enrichProductsWithUserInfo`),
  social `author`/follow `user` (`fetchAuthorMap` → new `UserInfoTcp`/`UserInfo`
  split in `social.types.ts`), order admin `buyer` + GHN admin list/detail
  `buyer`/`seller` (`exposeUserSummary` in gateway order service). User service:
  `publicId` column on the entity, `generatePublicId(usr_)` on register,
  `resolveUserId(number|string)` (public id → PK, numbers pass through so
  internal numeric callers — orders invoice buyer lookup, notification
  `emailUser` — keep working; malformed/unknown `usr_` → 404); PATCH ownership
  moved from the gateway int-equality check into the user TCP handler
  (`targetId` resolved then compared to JWT `userId` → 403
  "Cannot update another user"). JWT payload unchanged (numeric `userId`;
  gateway signs the token from the raw TCP user before `exposeUser` swaps the
  id). Enrichment maps keep numeric keys (matching `product.userId`/
  `post.userId`/`order.userId` FKs); only stored values carry the exposed
  string id — those embedded numeric FK fields themselves are PUBID-07 scope.
  tsc/eslint clean; jest 36/36 (user + gateway order + product suites; 5 user
  spec select-shape assertions updated for `publicId`). Runtime-verified 11/11:
  login/me/profile usr* + no `publicId` leak, numeric id 400, PATCH own 200 /
  foreign usr* 403, unknown usr* 404, admin list + featured-sellers +
  product/social/order embeds all usr*, register generates base62 usr\_,
  invoice PDF still 200 (internal numeric GET_USER_INFO path intact). FE
  handoff entries written to BOTH storefront and GHN files (login/me shared;
  buyer/seller embeds GHN; author/seller embeds storefront).

- PUBID-01 — orders opaque public ids, pilot domain (2026-07-17, migration
  `nodeA-20260717-001-add-public-id-to-orders` APPLIED to Aiven — guarded
  `orders.public_id VARCHAR(32)` add + `ord_` backfill for existing rows +
  guarded unique index; orders also runs `synchronize:true` so dev auto-syncs):
  BREAKING API change — every HTTP order id is now `ord_<16 base62>`; numeric
  ids on order `:id` routes → 400 via new
  `apps/gateway/src/common/pipes/parse-public-id.pipe.ts`. Orders service
  generates `publicId` in the create tx and carries it alongside the numeric
  `id` over TCP; controller handlers accept `orderId: number | string` +
  `resolveOrderId()` (public id → PK; numeric passes through for internal
  callers like notification). Gateway strips at the HTTP boundary:
  `exposeOrder` (replaces `id` with `publicId ?? String(id)`, drops `publicId`
  - each item's numeric `orderId` FK) and `exposeReturnRequest` (rows'
    `orderId` → parent order public id via `orderPublicId` attach) in
    `apps/gateway/src/order/order.service.ts`; admin GHN mappers in
    `apps/orders/src/orders.service.ts` emit public-id `orderId` directly, and
    `toAdminGhnLocalOrder` now strips item `orderId` (leak found+fixed during
    self-test). Internals stay numeric: GHN client*order_code, invoice number
    `INV-YYYYMM-<int id>`, payments TCP (`GET_PAYMENT_URL` gets the resolved
    PK), RMQ events, shipping_history, notifications.order_id (until PUBID-04);
    return-request own ids + voucher ids + `user/:id` stay numeric (PUBID-04/02).
    tsc/eslint clean, jest 53/53 (gateway order + orders suites).
    Runtime-verified 2026-07-17: buyer list/detail/create/cancel/payment-url/
    invoice(PDF), return-request create + mine/list, seller list/detail/confirm,
    admin reject, GHN list/detail/history/sync — all `ord*...`; numeric
`GET /api/order/123` → 400. FE handoff entries written to BOTH storefront
    and GHN files (id contract change, supersedes SEC-L1 integer-id notes for
    order routes).

- PUBID-00 — public-id foundation (2026-07-17, NO migration, NO API change):
  groundwork for the Stripe-style opaque external-id rollout (see snapshot
  "Public-ID backlog"). New `generatePublicId(prefix)` (crypto.randomBytes →
  rejection-sampled base62, 16 chars after `<prefix>_`, ~95 bits entropy, fits
  VARCHAR(32)) and `isPublicId(prefix, value)` type guard in
  `libs/common/src/public-id/public-id.util.ts` (exported from `@app/common`);
  `PUBLIC_ID_PREFIXES` (usr/ord/prod/post/cmt/conv/msg/addr/rr/ntf) +
  `PUBLIC_ID_RANDOM_LENGTH` in `libs/constant/public-id.constant.ts`. No new
  dependencies. 9 unit tests (format, VARCHAR(32) fit, 10k-collision,
  guard accept/reject incl. legacy numeric string). tsc + eslint clean.
  Discrepancy noted: CLAUDE.md documents an `@app/constant` alias but tsconfig
  has none — followed the existing `libs/constant/...` import convention.

- Fix: post create/edit 400 on string `productId` (2026-07-16, NO migration):
  `POST /api/social/posts` rejected `{productId: "35"}` with 400
  "productId must be an integer number" because the gateway `CreatePostDto`
  had `@IsInt() @Min(1)` without `@Type(() => Number)` (global ValidationPipe
  runs `transform:true` but no implicit conversion). Added the `@Type`
  transform; `UpdatePostDto` inherits via `PartialType` so PATCH is fixed too.
  Runtime-verified 5/5: string "35" → 201, numeric 35 → 201, "abc" → 400,
  0 → 400, PATCH with "36" → 200. File:
  `apps/gateway/src/social/dto/create-post.dto.ts`. tsc/eslint clean.

- Product list seller province + province filter (2026-07-16, backend-handoff,
  NO migration): every product row on `GET /api/products` and
  `GET /api/products/with-inventory/all` now carries additive
  `sellerProvince: {id,name} | null`, sourced from the seller's DEFAULT GHN
  address (`user_addresses.is_default=1`; null when absent). Both endpoints
  accept a `provinceId` filter (single or repeated key; scalar→array
  `@Transform` guard like categoryIds; non-numeric → 400). Implementation:
  gateway `fetchProductsPage` resolves provinces → seller ids via new user TCP
  `{cmd: user.get_user_ids_by_province}` (DISTINCT default-address user_ids;
  resolution failure throws — never silently unfiltered; zero match
  short-circuits to an empty page without a product hop), then forwards
  `userIds` to the product service, whose `findAllProducts` gained a
  `product.userId IN (...)` filter (`userIds` in the microservice DTO; search
  cache key already serializes the full query, so cache-safe). Enrichment:
  `getUsersByIds` gained an opt-in `includeProvince` flag (one extra
  `user_addresses` batch query; other callers unaffected) and the gateway's
  batched enrichment now emits row-level `sellerProvince` while leaving
  `user {id,name,avatar}` unchanged. Files: `libs/constant/
message-pattern.constant.ts`, user `user.types.ts`/`user.service.ts`/
  `user.controller.ts`, gateway product `dto/get-products-query.dto.ts`/
  `product.types.ts`/`product.service.ts`, product `dto/get-products-query.dto.ts`/
  `product.service.ts`. Validation: prettier/eslint clean, `tsc --noEmit` zero
  errors; runtime-verified 7/7 self-tests (rows carry `{id:201,name:"Hà Nội"}`
  after seeding techstore_demo's default address; single + repeated-key filter
  return only province-201 sellers; unknown province → empty; with-inventory
  keeps pagination + inventory; `provinceId=abc` → 400; seller without default
  address → `sellerProvince:null`). FE handoff entry written to
  `frontend-handoff.md` (storefront) same date.
- AI-02 follow-up hardening F1–F4 (2026-07-16): replaced product-risk
  fire-and-forget scoring with durable DB state (`pending|ready|failed`, scored
  timestamp, bounded attempts/backoff, next retry, safe last error) and a
  concurrency-3 cron worker. Create/update enqueue without blocking catalog
  mutations; admin risk reads opt into state metadata while public reads do not
  expose it. Added resumable admin batch enqueue
  `POST /api/products/admin/risk/backfill {cursor?,limit?}` (202), rate-limited
  seller advisory `POST /api/products/risk/duplicate-check {imageUrl}` with
  Cloudinary ownership enforcement and no hash leakage, and moderator audit
  `POST /api/products/admin/risk/:id/feedback` for
  `confirmed_duplicate|dismissed`. Duplicate-image scoring now requires an exact
  match or multiple near-match evidence pairs; it remains advisory and never
  auto-unlists. Added guarded migrations
  `add_product_risk_scoring_state.sql` and
  `create_product_risk_feedback_table.sql` to the enabled Node A manifest.
  Validation: targeted ESLint clean; `tsc --noEmit`; product Jest 21/21; full
  monorepo build; live backfill 202, risk state 200, duplicate owned/foreign
  200/403, feedback validation/auth 400/404/403. AI-02F5 remains evidence-gated
  near 10k catalog items.
- PDF invoice production-readiness rewrite (2026-07-15, backend-handoff): the
  `GET /api/order/:id/invoice` PDF was unusable in production — Helvetica has zero
  Vietnamese glyph coverage (every diacritic rendered blank/□), it showed only a
  raw total with no money breakdown, no seller block, no ship-to address, no
  invoice number, English/UTC dates, and no SKU labels; access was buyer-only so
  sellers/admin/support could not pull a customer's invoice. Fixed 9 of the 10
  audited gaps (VAT/tax #5 intentionally skipped — shops self-handle VAT or bake
  it into the product price). `apps/orders/src/invoice/invoice.generator.ts`
  rewritten: signature now `generateInvoicePdf(data: InvoiceData)` where
  `InvoiceData = {order, buyer, seller}` (typed `InvoiceParty`/`InvoiceLineItem`/
  `InvoiceOrder` interfaces). Embeds **Roboto** (Apache-2.0, `Roboto-Regular.ttf` +
  `Roboto-Bold.ttf` under `apps/orders/src/invoice/fonts/`) via `doc.registerFont`
  for full Vietnamese coverage; `resolveFontPath` probes dev-src, dist, and
  `process.cwd()` candidates so it works under both `nest --watch` and compiled
  prod. `nest-cli.json` orders project gained `"assets":[{"include":
"invoice/fonts/*.ttf"}]` so webpack copies the TTFs to
  `dist/apps/orders/invoice/fonts/`. Renders: header + invoice number
  (`buildInvoiceNumber` → `INV-YYYYMM-000108`), vi-VN date in `Asia/Ho_Chi_Minh`
  (`Intl.DateTimeFormat`), two-column Người bán / Khách hàng (name + email),
  Giao đến ship-to parsed from the pipe-delimited `shippingAddress`
  (`name|phone|addr|ward|district|province`), order info + `PAYMENT_METHOD_LABELS`
  (cod/vnpay/zalopay), a Chi tiết sản phẩm table with per-item SKU sub-line and a
  page-break guard, then a Tạm tính / Phí vận chuyển / Giảm giá(code) / Tổng cộng /
  Thu hộ(COD) breakdown (`formatVnd` = `Intl.NumberFormat("vi-VN")`,
  discount/COD lines omitted when absent). A4 page size + `bufferPages` page
  numbers (`Trang n/m`) — fixed a phantom blank page caused by default Letter
  height. Backend plumbing: `orders.service.generateInvoice` now fetches buyer +
  seller parties (`fetchInvoiceParty` via `GET_USER_INFO` with `includeEmail`) and
  enforces `isOwner || isSeller || isAdmin` (else `ForbiddenException`);
  `requestingUserRole` threaded through the orders controller, gateway
  `getOrderInvoice`, and the gateway route (`req.user?.role`). Validation:
  Prettier/ESLint clean, `tsc --noEmit` zero errors on orders + gateway,
  `nest build orders` green, fonts confirmed in dist. Self-test 4/4 against the
  live stack: admin (non-owner) → 200 `application/pdf`; non-owner user → 403;
  Vietnamese + full breakdown rendered on both a synthetic order and live order
  #119; single page. No migration.

- Order response explicit `shippingFee` + `subtotal` (2026-07-14, /sweep,
  backend-handoff): the FE OrderDetailPage price-breakdown footer ("Tạm tính /
  Phí vận chuyển / Giảm giá / Tổng cộng") could not be rendered exactly because
  order responses carried only the net `total` (shipping folded in) + nullable
  `discountAmount` — no explicit `shippingFee` guaranteed as a number and no line
  `subtotal`; the FE was deriving `shippingFee = max(0, total − subtotal +
discount)`, which misattributes rounding drift. Gateway-only fix (single
  service, no migration, no TCP contract change): added a `computeSubtotal(items)`
  helper in `apps/gateway/src/order/order.service.ts` that sums
  `Number(item.price) * Number(item.quantity)` — the `Number()` coercion is
  required because `OrderItem.price` has no DECIMAL transformer and serializes as
  a string (`"99.00"`) over TCP. Wired `subtotal` + a normalized numeric
  `shippingFee: Number(order.shippingFee ?? 0)` (legacy null-fee orders now return
  `0`, never `null`) onto all four order response paths: `getOrderById`
  (`GET /api/order/:id`), `getOrderByUser` (order list, per row), `getSellerOrderDetail`
  (`GET /api/order/seller/:id`), and the single-seller `createOrderInternal`
  branch (`POST /api/order`). Extended the `OrderResponse` interface in
  `order.types.ts` with `shippingFee?: number | null`, `discountAmount?: number |
null`, `subtotal?: number`. The money identity `total = subtotal −
discountAmount + shippingFee` now holds explicitly in the payload so the FE can
  drop its derivation. Validation: Prettier/ESLint clean, `tsc --noEmit -p
apps/gateway/tsconfig.app.json` zero errors. Self-test (3/3 read paths, gateway
  live): `GET /api/order/user/17` → orders 118/117 `subtotal` 99/299,
  `shippingFee` 0 (number); `GET /api/order/118` → `subtotal:99`,
  `shippingFee:0`, both `typeof "number"`; `GET /api/order/seller/118` (admin) →
  same, both numeric. Create path shares the identical helper wiring. FE impact:
  storefront handoff entry written; backend-handoff item moved Open→Done.

- AI-02F6 image-processing resource bounds (2026-07-14, /sweep): hardened
  `apps/product/src/product-image-hash.service.ts` so the risk-scoring image
  pipeline cannot spike memory/CPU. (1) Streaming byte cutoff — `downloadImage`
  no longer reads the whole `arrayBuffer()` before checking size; the new
  `readBodyWithCap` reads the response body chunk-by-chunk, throws the moment
  cumulative bytes exceed `MAX_IMAGE_BYTES` (10 MB), and `reader.cancel()`s to
  release the socket, so a missing/lying `Content-Length` can no longer force an
  oversized payload fully into memory (the up-front declared-length fast-reject
  is kept; a no-stream response falls back to a bounded full read). (2)
  Concurrency cap — `hashImageUrls` now runs its download+decode+hash work
  through a new order-preserving `mapWithConcurrency` worker pool capped at
  `MAX_CONCURRENT_HASHES=3` instead of an unbounded `Promise.all`, so a seller's
  10-image listing (or several products scored at once) bounds peak sharp decode
  count/RSS. No public API change, no migration, no response/route/status change
  (pure server-side side-effect path behind the fire-and-forget `rescoreProduct`).
  Added 2 unit tests: a concurrency counter asserting ≤3 fetches in flight over 6
  URLs, and an 11 MB no-`Content-Length` `ReadableStream` asserted skipped rather
  than buffered. Validation: Prettier/ESLint clean, `npx tsc --noEmit` zero
  errors, product Jest 17/17. No endpoint touched → endpoint self-test N/A; no FE
  impact → no handoff entry. Remaining AI-02 follow-ups: F1 (durable scoring
  state, blocked on the planned outbox path), F2–F5.

- AI-02 non-null risk response follow-up (2026-07-13, /sweep): fixed `GET
/api/products/admin/risk` so clean, legacy, and not-yet-scored products always
  follow the documented response contract. The product service now normalizes
  nullable stored values at the read boundary to `riskScore:0` and
  `riskFlags:[]`; scoring, persistence, filtering, sorting, pagination, and
  authorization remain unchanged, and no migration was needed. Added a
  regression test covering a fully null legacy row. Validation: targeted
  Prettier/ESLint clean, product-risk Jest 3/3, and `npx.cmd tsc --noEmit` zero
  errors. Live admin self-test: login `201`, risk list `200`, 20 rows, zero
  null/invalid risk fields, sample clean row `{riskScore:0,riskFlags:[]}`. The
  FE can restore non-null types and remove its temporary `normalizeRiskFields`
  workaround; this was reported in `frontend-handoff.md`.

- AI-02 advisory product risk / duplicate detection (2026-07-13, /sweep):
  product create and risk-relevant updates now schedule post-commit,
  fire-and-forget scoring that can never fail the seller mutation. The product
  service downloads only images from the configured Cloudinary cloud (HTTPS,
  10 MB cap, 8s timeout), normalizes them with `sharp`, and stores 64-bit
  `blockhash-core` perceptual hashes. Three cross-seller signals contribute to
  the capped 0-100 score: image Hamming distance <=6 (60), price below 40% of
  the conservative AI-01 category median (25), and normalized trigram name
  similarity >=0.8 in a shared category (15). New admin-only endpoints:
  `GET /api/products/admin/risk?minScore=&page=&limit=` (`product read:any`)
  returns the paginated queue sorted by score; `POST
/api/products/admin/risk/:id/rescore` (`product update:any`) recomputes one
  item. Scores are advisory only--no auto-unlist--and internal hashes are
  `select:false`/not exposed by HTTP. Added `products.image_phashes`,
  `risk_score` (indexed), and `risk_flags` through guarded migration
  `database/add_risk_columns_to_products.sql` plus manifest entry
  `nodeA-20260713-001-add-product-risk-columns`; added `sharp` and
  `blockhash-core`. Validation: targeted Prettier/ESLint clean, `npx.cmd tsc
--noEmit` zero errors, product Jest 14/14, Node A migration dry-run includes
  the candidate, and the full 10-service `npm.cmd run build` passed. Runtime
  HTTP self-test: login 201, unauthenticated queue 401,
  invalid `minScore=101` 400, admin queue 200, rescore product 38 returned 200
  with `{riskScore:0,riskFlags:[]}`; test Node A process tree stopped cleanly.

- AI-01 catalog price suggestion (2026-07-13, /sweep): added authenticated
  `GET /api/products/price-suggestion?categoryId=&brandId=&condition=` backed by
  TCP `product.price_suggestion`. The product service runs one MySQL 8
  window-function query over active, approval-eligible products and active SKU
  prices (`COALESCE(sku.price, product.price)`), returning integer-VND
  `{sufficientData,sampleSize,median,p25,p75,min,max}`. Samples below three
  return `sufficientData:false` with null price statistics. No migration or
  external API. Validation: targeted Prettier/ESLint clean, `npx.cmd tsc
--noEmit` zero errors, product Jest 10/10. Runtime self-test: unauthenticated
  `401`; category 16 `200` with sample size 3 and numeric stats; category 18
  `200` with sample size 2 and suppressed stats; empty category `200` with
  sample size 0; missing category and invalid condition `400`.

- SEC-L4 cookie/CSRF posture documentation (2026-07-13, /sweep): recorded the
  current browser-auth posture in `ai-docs/agent-context/security.md`: sessions
  use an HttpOnly `access_token` cookie, default `sameSite:lax`, production
  `secure=true`, and no standalone CSRF token today. The guidance now explicitly
  requires state-changing operations to stay on non-safe methods (`POST`,
  `PUT`, `PATCH`, `DELETE`), bans mutations behind `GET`/`HEAD`, and says not to
  set `AUTH_COOKIE_SAME_SITE=none` without a CSRF-token strategy. `$review`
  checklist now includes a security rule to flag new `@Get()` / `@Head()` routes
  that call mutating service methods. Docs-only; no runtime or FE contract
  change.

- F7 email notifications for order lifecycle (2026-07-12, /sweep): the
  notification service now mirrors order in-app notifications to email,
  best-effort, reusing the shared dependency-free `MailerService`
  (`libs/common/src/mailer/`, imported via `MailerModule` from `@app/common` —
  no nodemailer added). New `NotificationService.emailUser(userId, subject,
text)` resolves the recipient address over user TCP (`{cmd:
user.get_user_info}` with `{userId, includeEmail:true}`, new USER*SERVICE
  TCP client in `notification.module.ts`) and never throws — TCP/mail failures
  log a warn so the RMQ ack/nack outcome of the triggering handler is
  unchanged. Handlers wired: NEW `order_created` consumer (queue was already
  bound to the orders fanout exchange; saves an in-app `order_created`
  notification for the buyer + emails), plus email mirrors on the existing
  `payment_completed` (buyer), `order_canceled` (buyer),
  `order.return_requested` (seller), `order.return_approved` /
  `order.return_rejected` (buyer) handlers. SMTP*\* unset → MailerService dev
  fallback logs the mail and returns false (matches forgot-password
  precedent); real delivery needs `SMTP_HOST/PORT/USER/PASS/FROM` in
  `local/nodeA/.env`. No migration. Files: `apps/notification/src/
notification.module.ts|notification.service.ts|notification.controller.ts`.
  Validation: prettier/eslint clean, `npx.cmd tsc --noEmit` zero errors.
  Runtime self-test (buyer canceltest1779978329/user 17): COD order 118
  created → new notification id 89 `{type:"order_created", orderId:118,
message:"Đơn hàng #118 đã được đặt thành công"}`; cancel → id 90
  `order_canceled`; buyer has an email on file so the email path reached
  `sendMail` (dev fallback, SMTP unset); handlers ack'd exactly once (no
  requeue duplicates). FOLLOW-UP recorded in snapshot: shipping-milestone
  emails (SHIPPED/DELIVERING/DELIVERED) need new orders-service events — the
  GHN webhook path updates order status without emitting per-status events.

- SEC-L3 duplicate brand/category proposal conflicts (2026-07-12, /sweep):
  `POST /api/products/brands` and `POST /api/products/categories` now reject
  submitted names that case-insensitively match an existing active or pending
  brand/category. Product service trims the proposal name, checks
  `LOWER(TRIM(name))` over active+pending rows, and throws 409 before saving;
  successful proposals still save as `pending` and invalidate the catalog lookup
  caches. Gateway `createBrand`/`createCategory` now use
  `MicroserviceErrorHandler`, so product-service conflicts propagate as HTTP 409
  instead of an opaque 500. Validation: prettier/eslint clean on touched TS
  files; `npx.cmd jest apps/product/src/product.service.spec.ts --runInBand` ->
  8/8 pass; `npx.cmd tsc --noEmit` clean. Runtime self-test with an existing
  user account: duplicate active brand name with different casing/extra spaces
  returned 409, and duplicate active category name with different casing/extra
  spaces returned 409.

- SEC-L2 login response shaping (2026-07-12, /sweep): `POST /api/user/login`
  no longer relies on gateway-side clone/delete logic to hide the password
  hash. `apps/user/src/user.service.ts` `login()` now returns `SafeUser`
  through the existing `toSafeUser()` helper after password verification, so
  the hash never leaves the user microservice over TCP. Gateway login now
  simply sets the auth cookie and returns that safe user payload. Also removed
  the user TCP controller log of the raw login payload, which could include the
  plaintext password. Contract is unchanged externally: login still returns the
  same safe user fields and sets the HttpOnly `access_token` cookie. Validation:
  prettier/eslint clean on touched TS files; `npx.cmd jest
apps/user/src/user.service.spec.ts --runInBand` -> 7/7 pass; `npx.cmd tsc
--noEmit` clean. Runtime self-test: login 201, auth cookie present, login
  response omits `password` and keeps `role`, `/api/user/me` with the cookie
  returns 200 and omits `password`.

- SEC-L1 order numeric path-param validation (2026-07-11, /sweep): gateway
  order routes now use `ParseIntPipe` uniformly for numeric `:id` path params.
  Removed the remaining controller-side `+id` coercions and updated
  `OrderService` method signatures/tests to pass numeric ids directly for
  `GET /api/order/:id`, `GET /api/order/user/:id`, status-counts, cancel,
  invoice, and payment-url paths. Admin GHN order detail/history/sync and
  existing seller/return/voucher/action paths are covered by the same pipe.
  Focused validation: `npx.cmd jest apps/gateway/src/order/order.service.spec.ts
--runInBand` -> 8/8 pass; `npx.cmd tsc --noEmit` clean; prettier/eslint
  clean on touched TS files. Runtime self-test: authenticated malformed ids now
  return 400 for storefront order routes (`/api/order/abc`,
  `/api/order/user/abc`, `/status-counts`, `/cancel`, `/payment-url`,
  `/invoice`) and GHN console routes (`/api/order/admin/ghn/orders/abc`,
  `/history`, `/sync`); valid `GET /api/order/user/<own numeric id>` still
  returns 200.

- Product create without SKU fallback (2026-07-11, /sweep `$debug`): fixed the
  pre-existing 502 when `POST /api/products/` omitted optional `sku` for a
  base-price product. Root cause: the gateway creates the product in MySQL, then
  auto-creates its base inventory row in the PostgreSQL inventory service; that
  payload used `sku: dto.sku`, so omitted/blank SKU became `undefined` against
  `inventory_v2.sku NOT NULL UNIQUE`, causing a DB error and saga compensation
  deleted the product. Fix: gateway `ProductService.createProduct` now sends
  `sku: dto.sku.trim()` when present, otherwise deterministic fallback
  `PROD-<productId>` after the product service returns the new id. Explicit SKU
  behavior is unchanged, and SKU-matrix products still skip base auto-inventory.
  Tests: `npx.cmd jest apps/gateway/src/product/product-ownership.service.spec.ts
--runInBand` -> 7/7 pass (new explicit-SKU and fallback-SKU cases);
  `npx.cmd tsc --noEmit` clean. Runtime self-test: before fix, shop create
  without `sku` returned 502; after fix, login 201, create 201 for product #56,
  `GET /api/inventory/product/56` returned `sku:"PROD-56"` and stock 2, cleanup
  `DELETE /api/products/56` returned 204. Storefront FE handoff written because
  the create-product contract now truly supports omitted `sku`.

- SEC-M8 signed upload format constraints (2026-07-11, /sweep):
  `POST /api/upload/signature` now returns and signs Cloudinary
  `allowed_formats` so direct browser uploads cannot bypass the backend's
  allowed media-format contract. Folder-specific values: `trybuy/products` and
  `avatars` -> `jpg,png,webp`; `trybuy/posts` -> `jpg,png,webp,mp4`.
  `UploadService.generateSignature` includes `allowed_formats` in the SHA1
  string before `folder/public_id/timestamp`, matching Cloudinary signed upload
  rules that all signed upload params must be sent with the request. Storefront
  FE must include the returned `allowed_formats` field in the direct Cloudinary
  upload form along with `folder`, `public_id`, `timestamp`, `api_key`, and
  `signature`; otherwise Cloudinary will reject the request because the signed
  param set no longer matches. Focused tests: `npx.cmd jest
apps/gateway/src/upload` -> 15/15 pass. Validation: `npx.cmd tsc --noEmit`
  clean; live gateway self-test with user account returned 201 and response
  `data.allowed_formats:"jpg,png,webp"` for `trybuy/products`; direct
  Cloudinary upload using that returned signature rejected a temporary `.txt`
  file with HTTP 400 (`Raw file format txt not allowed`).

- SEC-M7 server-side Cloudinary orphan cleanup (2026-07-11, /sweep): dropped
  media assets are now destroyed on entity update/delete instead of orphaning
  forever. New dependency-free `CloudinaryService` in
  `libs/common/src/cloudinary/` (`CloudinaryModule` exported from
  `@app/common`): `destroyAssets(urls)` dedupes, parses each delivery URL into
  a `public_id` with strict ownership guards (https + `res.cloudinary.com`
  host + our `CLOUDINARY_CLOUD_NAME` + resource type `image|video` + `upload`
  segment + folder allowlist `trybuy/products|trybuy/posts|avatars`; transform
  segments with `,` and `/^v\d+$/` version skipped, extension stripped), then
  SHA1-signs and POSTs `https://api.cloudinary.com/v1_1/{cloud}/{type}/destroy`
  via native fetch (10s abort). NEVER throws — per-asset failures are logged;
  missing `CLOUDINARY_*` env → warn + no-op (mirrors MailerService). Wired
  fire-and-forget (`void destroyAssets(...)`) strictly POST-COMMIT into:
  social `updatePost` (diff old vs kept imageUrls+videoUrl) / `deletePost` /
  `adminDeletePost` (after the tx commits); product `updateProduct` (diff,
  captured before `Object.assign`) / `deleteProduct`; user `updateUser`
  (previous avatar destroyed when replaced or cleared). Cleanup can never fail
  the business mutation. 7 unit tests (`cloudinary.service.spec.ts`) + 2
  existing product spec constructions updated. tsc/eslint clean; jest 13/13.
  Runtime self-test 5/5 with REAL Cloudinary destruction (delivery-URL checks):
  post edit dropping an image → 404; post delete → 404; avatar replace → old
  404 + new 200; avatar clear → 404; product delete → 404. Code-reviewer agent:
  pass, zero blockers. Found (pre-existing, recorded in Known Issues): product
  create WITHOUT `sku` always 502s — gateway auto-inventory sends
  `sku: undefined` into `inventory.sku NOT NULL` → PG violation → saga
  compensation rolls the product back.
- SEC-M1 GHN webhook hardening (2026-07-11, /sweep): `POST /ghn/webhook` +
  `/api/ghn/webhook` (`apps/gateway/src/ghn/ghn-webhook.controller.ts`).
  (1) Runtime body validation via new `GhnWebhookDto`
  (`apps/gateway/src/ghn/dto/ghn-webhook.dto.ts` — `OrderCode`/`Status`/
  `order_code`/`status`, each optional string ≤64). Validation is done
  MANUALLY inside the handler (`validateKnownFields`: pick known keys →
  `plainToInstance` → `validate`) because typing `@Body()` as the DTO class
  triggers the GLOBAL `forbidNonWhitelisted` ValidationPipe, which would 400
  every real GHN callback (they carry extra fields: `Time`, `Type`,
  `CODAmount`, `Warehouse`, …) — discovered live during self-test. Wrong-typed
  known field → 400 + warn; missing orderCode/status still → 200 + warn
  (unchanged ack semantics). (2) Header token `x-ghn-webhook-token` is the
  supported auth path; `?token=` still accepted (removal gated by OQ-2) but
  now logs a deprecation warn (query strings leak into access logs).
  (3) Explicit `@RateLimit({limit:300, ttl:60})` so GHN status-burst
  deliveries are never throttled by a lower global default. tsc/eslint clean.
  Runtime self-test 7/7: no token → 401; wrong token → 401; object-typed
  `Status` → 400 "Status must be a string"; valid header token + extra GHN
  fields (`Time`/`Type`/`CODAmount`/`Warehouse`) → 200 `{success:true}`;
  deprecated `?token=` auth → 200; missing order code → 200; post-refactor
  401 re-check → 401. No FE impact (webhook is GHN→backend only; no contract
  change — query token kept working).

- Forgot-password API with emailed verification code (2026-07-11, /sweep, user
  request "thêm api quên mật khẩu, cần mã xác nhận gửi qua email đăng ký"):
  two new public gateway routes — `POST /api/user/forgot-password`
  (`{email}`, rate-limit 5/60s, ALWAYS returns the generic 201
  `{message:"If the email exists, a verification code has been sent"}` so
  email existence is never revealed) and `POST /api/user/reset-password`
  (`{email, code, newPassword}`, 10/60s, → `{success:true}`; every failure
  mode is the same 400 "Invalid or expired verification code"). Flow: user
  service (`{cmd: user.forgot_password|user.reset_password}` TCP patterns in
  `USER_MESSAGE_PATTERN`) finds the user by email, generates a 6-digit crypto
  `randomInt` code, stores it in Redis (`user:pwreset:code:<userId>`, TTL
  10 min) with a 5-attempt verify cap (`user:pwreset:attempts:<userId>`,
  exceeded → code invalidated) and a 60s resend cooldown
  (`user:pwreset:cooldown:<userId>` via `setNx`); on success the new password
  is bcrypt-hashed (10 rounds) and all three keys are deleted. Email is sent
  by a NEW dependency-free `MailerService` + `MailerModule` in
  `libs/common/src/mailer/` (raw SMTP dialogue over Node `tls` — implicit-TLS
  SMTPS :465, AUTH LOGIN, RFC 2047 UTF-8 subjects, dot-stuffing, 15s timeout;
  built without nodemailer because `npm install` is user-denied). SMTP env
  keys added to `local/nodeA/.env.example` (SMTP_HOST/PORT/USER/PASS/FROM);
  unconfigured → graceful dev fallback: the code is logged by the user service
  and the endpoint still returns the generic 201. Gateway: `ForgotPasswordDto`
  / `ResetPasswordDto` (email + `@Matches(/^\d{6}$/)` code + `@MinLength(6)`
  newPassword, full Swagger), routes in `user.controller.ts` before logout,
  standard `MicroserviceErrorHandler` + `timeout(10000)` service methods. User
  service: `CachedModule` + `MailerModule` imported; `forgotPassword`/
  `resetPassword` in `user.service.ts` + `@MessagePattern({cmd:…})` handlers.
  Files: `libs/constant/message-pattern.constant.ts`,
  `libs/common/src/mailer/{mailer.service.ts,mailer.module.ts}`,
  `libs/common/src/index.ts`, `apps/user/src/{user.module.ts,user.service.ts,
user.controller.ts}`, `apps/gateway/src/user/{dto/user.dto.ts,
user.controller.ts,user.service.ts}`, `local/nodeA/.env.example`.
  Validation: tsc/prettier/eslint clean. Runtime self-test 12/12: unknown
  email → generic 201; real email (user 23) → code in Redis; wrong code →
  400; correct code → 201 `{success:true}`; new password login 201 / old 401
  / code reuse 400; DTO rejects bad email, non-digit code, short password
  (400×3); 5 wrong attempts → correct code afterwards also 400 (invalidated);
  original password restored via a fresh code, final login 201. FE handoff
  entry written (`../.agent-local/frontend-handoff.md`).

- Login "remember me" — optional `rememberMe` extends the auth session to 7 days
  (2026-07-10, user request; FE storefront added a remember-me checkbox): the
  `access_token` cookie `maxAge` was hardcoded to 5h in
  `apps/gateway/src/common/auth-cookie.ts`, capping every session at 5h even
  though `JWT_EXPIRES_IN=7d`. Added optional `rememberMe?: boolean`
  (`@IsOptional @IsBoolean` + `@ApiPropertyOptional`) to the gateway
  `LoginUserDto`; `getAuthCookieOptions(maxAgeMs?)` now takes an override with
  `DEFAULT_AUTH_COOKIE_MAX_AGE_MS` (5h) / `REMEMBER_ME_AUTH_COOKIE_MAX_AGE_MS`
  (7d) constants; login controller picks the 7d options when
  `rememberMe === true`. `generateJwtToken(user, isRememberMe)` signs
  remember-me tokens with an explicit `expiresIn:"7d"` so the JWT can never
  expire before its cookie regardless of env; gateway login now forwards only
  `{username,password}` over TCP (rememberMe never reaches the user service —
  contract unchanged). Decision recorded: **no refresh token added** — single
  7d HttpOnly access token is acceptable at this scale; revisit
  refresh-token rotation only if token revocation or long-lived mobile
  sessions become requirements. Validation: tsc/prettier/eslint clean.
  Runtime self-test 5/5: plain login → `Max-Age=18000`; `rememberMe:true` →
  `Max-Age=604800` + JWT `exp-iat` = 7d exactly; `rememberMe:"abc"` → 400;
  remember cookie accepted on `GET /api/user/me` → 200. FE handoff entry
  written (`../.agent-local/frontend-handoff.md`).

- PERF-11 — `getPaymentUrl` ownership check no longer runs product enrichment
  (2026-07-10, sweep; closes the last open perf-audit item): the gateway
  `GET /api/order/:id/payment-url` previously called the full `getOrderById`,
  which batch-fetches live products (`buildProductMap`) and decorates every
  order item purely to verify the caller owns the order. Extracted a private
  `fetchOwnedOrder(orderId, callerId, callerRole)` helper in
  `apps/gateway/src/order/order.service.ts` — one `GET_ORDER_BY_ID` TCP send +
  404-on-missing + owner-or-admin 403, no enrichment — used by `getPaymentUrl`;
  `getOrderById` now reuses the same helper before its enrichment pass, so
  error semantics stay identical (single code path). No contract change.
  Validation: tsc/prettier/eslint clean. Runtime self-test 4/4 on the live
  gateway: owner (user 17, order 116) → 200 `{orderUrl:"https://qcgateway.
zalopay.vn/...", status:"pending"}`; foreign user (user 18) → 403; unknown
  order 999999 → 404; unauth → 401. No FE impact — no handoff entry. This
  empties the perf-audit backlog (0 remaining); future perf work is the
  SCALE-01..06 scalability backlog.

- CHANGELOG housekeeping (2026-07-10, user request): condensed all completed
  entries dated 2026-07-06 and earlier into the one-line-per-task
  "Archive — condensed history" section below; entries from 2026-07-07 onward
  keep full detail. Full historical detail remains in the git history of this
  file (pre-2026-07-10 revisions).

- SEC-M5 + SEC-M6 closed as stale items — already implemented, now
  runtime-verified (2026-07-10, sweep): both were found fully implemented in
  `apps/gateway/src/common/security.ts` (commit ed7a838), so no code change was
  made. SEC-M5: `securityHeadersMiddleware()` is registered first in gateway
  `main.ts` and sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `X-DNS-Prefetch-Control: off`, COOP/CORP
  `same-origin`, `Origin-Agent-Cluster`, a restrictive `Permissions-Policy`,
  and — only in production — `Strict-Transport-Security: max-age=15552000;
includeSubDomains`. SEC-M6: Swagger setup is wrapped in `isSwaggerEnabled()`
  (`SWAGGER_ENABLED` boolean env, defaulting to enabled only when
  `NODE_ENV !== "production"`); when disabled the bootstrap logs and skips
  `SwaggerModule.setup`. Runtime verification: dev gateway (:3000) → `/doc` 200
  and all non-HSTS headers present on API responses, HSTS correctly absent;
  fresh `nest build gateway` + compiled boot with `NODE_ENV=production` on
  :3099 → `/doc` 404 (standard error envelope), HSTS + nosniff + frame DENY
  present on `/health`; temp prod process stopped after the check. OQ-3 (nginx
  header ownership) no longer gates anything — headers are enforced in-app;
  nginx remains relevant only for SCALE-03 load absorption. No FE impact
  (headers additive, Swagger is a dev tool) — no handoff entries.

- Low-stock rows now carry `productName` (2026-07-10, sweep; closes the
  backend-handoff 2026-07-09 FE entry): `GET /api/inventory/low-stock` rows are
  enriched at the gateway with a denormalized `productName: string | null`.
  `InventoryService.getLowStock` (apps/gateway/src/inventory/inventory.service.ts)
  now feeds the inventory rows through a new `attachProductNames` helper — one
  batched `PRODUCT_FIND_BY_IDS` send over the deduped `productId` set (bigint
  string ids normalized via `Number()`), mapped back per row. Best-effort:
  product-service failure logs a warn and returns rows with `productName: null`
  (never breaks the read); deleted/orphaned products also resolve to null.
  Shape otherwise unchanged (additive field only). Validation: tsc/prettier/
  eslint clean. Runtime self-test 5/5: admin → 200, 4 rows all carrying the
  key, product 28 resolved "iPhone 15 Pro 256GB", products 10/17 confirmed
  deleted (404) so their null is the correct orphan fallback; shop
  (techstore_demo) → 200 `[]` (empty path intact); user role → 403; unauth → 401. FE handoff entry written (storefront `frontend-handoff.md`) — FE can
  drop the client-side product-list join + SKU fallback in
  `buildLowStockRows`.

- SEC-H4 — payment callback duplicate-delivery runtime test PASSED, item closed
  (2026-07-10, sweep): the last open piece of the callback hardening was proving
  at runtime that a valid provider callback applied twice causes no second
  transition and no duplicate `payment_completed` emit. No code change needed —
  `PaymentsService.completePayment` (apps/payments/src/payments.service.ts)
  already short-circuits COMPLETED payments before the emit loop and guards the
  pending→completed flip with a conditional
  `UPDATE … WHERE id=? AND status='pending'`. Runtime self-test 8/8 on the live
  stack (fresh ZaloPay order #117, forged HMAC-SHA256 callback via the gateway
  facade `POST :3000/zalopay/callback`): bad MAC → `return_code:-1`, payment
  stays `pending`; valid callback #1 → `return_code:1`, payment `completed`,
  order → `processing` (payment*completed consumed); identical callback #2 →
  `return_code:1` (provider-friendly ack) with payment status/transaction_id/row
  count AND order status/updatedAt all bit-identical — no re-transition, no
  re-emit side effect. VNPay shares the same `completePayment` core (both
  `handleVNPayCallback` and the ZaloPay path call it), so the idempotency proof
  covers both providers. No FE impact (verification only, no contract change). / input bounds on raw-input gateway routes
  (2026-07-09, sweep): (a) `GET /api/products/:id/reviews` swapped raw
  `@Query("page")/@Query("limit")` (+`+page/+limit` coercion, no upper bound)
  for a new `ReviewQueryDto` (`apps/gateway/src/product/dto/review.dto.ts`,
  mirrors `WishlistQueryDto`: optional page `@Min(1)`, limit `@Min(1)@Max(100)`,
  `@Type(()=>Number)`; controller defaults `page ?? 1` / `limit ?? 10`).
  (b) `GET /api/gateway/payment-result` KEEPS the raw `Record<string,string>`
  query — deliberate: VNPay signature verification hashes ALL `vnp*\*`params, so
a whitelisted DTO would strip unknown fields and break the checksum — but now
bounds it via`assertBoundedPaymentQuery` (`apps/gateway/src/gateway.controller.ts`):
max 40 keys, max 512 chars per value, string-only values (rejects Express
repeated-key arrays). All violations → 400. Validation: tsc/prettier/eslint
clean. Runtime self-test 8/8 on the live gateway: reviews `?page=1&limit=10`→
200, no params → 200 (defaults, paginated shape),`?limit=100000`→ 400
"limit must not be greater than 100",`?limit=0`→ 400,`?page=abc` → 400;
  payment-result no query → 400 "Missing transaction reference" (unchanged),
  46 keys → 400 "Too many query parameters", 600-char value → 400 "Query
  parameter too long", duplicated key → 400 "Invalid query parameter". FE
  impact: only abusive inputs rejected; normal storefront paging (≤100)
  unaffected — no handoff entry needed.

- SEC-H3 — closed as stale, runtime-verified (2026-07-09, sweep): the backlog
  item described an old state. Code inspection showed `login`/`register` already
  carry explicit `@RateLimit({limit:10,ttl:60})`
  (`apps/gateway/src/user/user.controller.ts`), and `CustomRateLimitGuard`
  (`apps/gateway/src/common/guards/rate-limit.guard.ts`) already uses NestJS
  `Logger` (no `console.warn`), a 500ms Redis timeout, and **fails closed in
  production** (`ServiceUnavailableException` 503) while failing open only in
  dev — which also resolves OQ-4. Live self-test: 12 rapid logins → 10× 401
  then 2× 429 with retryAfter. No code change.

- SEC-H2 — bounded/validated body on the public batch product endpoint
  (2026-07-09, sweep): `POST /api/products/with-inventory/multiple` previously
  took an inline `{productIds:number[]}` body with no DTO, so the global
  `ValidationPipe({whitelist:true})` never ran — any shape, any size, any type
  reached the gateway service and the batch TCP fan-out. New
  `GetProductsWithInventoryDto` (`apps/gateway/src/product/dto/product.dto.ts`,
  exported via the dto barrel) enforces `@IsArray` + `@ArrayMaxSize(50)` +
  `@IsInt({each:true})` + `@Type(()=>Number)`; the controller dedupes ids via
  `Set` before calling `getProductsWithInventory`. Swagger `@ApiBody` now points
  at the DTO instead of an inline schema. Response shape unchanged; success
  status stays 201 (POST default, pre-existing). Validation: `tsc --noEmit`
  clean, prettier/eslint clean. Runtime self-test 5/5 on the live gateway:
  51 ids → 400 "no more than 50 elements"; `[1,"abc"]` → 400 "must be an
  integer"; `{}` → 400; `[50,50,52]` → 201 with one product 50 (dedupe + missing
  id skipped); `["50"]` → 201 (string coerced). FE handoff entry written for the
  new 50-id cap (chunk requests if a basket ever exceeds 50 distinct products).

- Brand/category lookup cache-aside (PERF-09 / SEC-M2, 2026-07-09, sweep):
  closed the final unbounded-list performance remainder without changing the
  public API contract. Product service now caches `findAllBrands` and
  `findAllCategories` by status (`products:brands:<active|pending|rejected>` and
  `products:categories:<active|pending|rejected>`) for 300 seconds, with Redis
  read/write failures logged and treated as cache misses so catalog reads still
  fall back to MySQL. Brand/category create and review paths invalidate all list
  variants, covering pending submissions plus approve/reject transitions. Gateway
  response shape remains the existing `Brand[]` / `Category[]` arrays, so no FE
  handoff was needed. Validation: prettier/eslint clean on touched product files,
  `npx.cmd jest apps/product/src/product.service.spec.ts --runInBand` passed 6/6,
  and `npx.cmd tsc --noEmit` passed.

- Upload delete ownership enforcement (backend-handoff Upload/media lifecycle
  item **a**, 2026-07-08, sweep): closed the FE-flagged 🔴 hole where any
  authenticated user could delete another user's Cloudinary media (post images /
  product images / avatars) by guessing/scraping a `public_id`. Enforcement is
  server-side in `UploadService.generateDeleteSignature` →
  `normalizeOwnedDeletePublicId`: the `public_id` must be `<allowed-folder>/${userId}_…`
  (leaf prefixed with the caller's JWT user id) unless the caller's `role` is
  `admin`; disallowed folder or malformed path → 400; foreign-owned leaf → 403 —
  all thrown **before** any Cloudinary `destroy` call (controller unit test proves
  Cloudinary is not hit on rejection). Ownership is authoritative because uploads
  are always named `${userId}_…` at signature time (`normalizeOwnedUploadPublicId`),
  so a user can neither sign nor delete media outside their own namespace. JWT
  `role` = `user.role?.rol_name ?? "user"` (admin = `"admin"`), so the admin bypass
  and the safe `"user"` default both hold. No migration; no response-shape change.
  Verified: `jest apps/gateway/src/upload` 14/14; live gateway (user 17) —
  DELETE `trybuy/posts/18_someoneelse` → 403, `trybuy/private/17_x` → 400,
  `17_nofolder` → 400, unauthenticated → 401. FE-facing result recorded in
  `frontend-handoff.md`. Follow-ups from the same handoff entry later closed
  backend-side: SEC-M7 server-side orphan cleanup and SEC-M8 signed upload-format
  constraints.
- Chat/payments performance indexes (PERF-06, 2026-07-07, sweep): completed the
  pending live Aiven apply for the chat and payments lookup indexes. Node A MySQL
  applied `nodeA-20260707-003-add-chat-message-performance-indexes`
  (`database/add_chat_message_performance_indexes.sql`) for
  `messages(conversation_id, created_at)` using online
  `ALGORITHM=INPLACE, LOCK=NONE`. Node B PostgreSQL applied
  `nodeB-20260707-001-add-payments-order-id-index`
  (`database/add_payments_order_id_index.sql`) and
  `nodeB-20260707-002-add-payments-app-trans-id-index`
  (`database/add_payments_app_trans_id_index.sql`) using
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS` on `payments(order_id)` and
  `payments(app_trans_id)`, each scoped to non-null values. The broad live status
  check showed unrelated pending manifest candidates, so the final dry-run,
  apply, and status verification used `--only` for the three PERF-06 ids. Validation:
  exact-ID dry-runs were clean (`runnable=1` for Node A, `runnable=2` for Node B),
  approved live applies completed, exact status checks report all three as applied,
  and `npx.cmd tsc --noEmit` passed. No API contract change and no FE handoff
  needed.

- Social performance indexes (PERF-05, 2026-07-07, sweep): added an idempotent
  Node A MySQL migration `database/add_social_performance_indexes.sql` for social
  read hot paths: `comments(post_id, created_at)`, `posts(is_hidden, created_at)`,
  and `posts(user_id, is_hidden, created_at)`, all using online
  `ALGORITHM=INPLACE, LOCK=NONE`. Added matching TypeORM `@Index` metadata to the
  `Post` and `Comment` entities. The migration is enabled in
  `database/migrations.manifest.json` as
  `nodeA-20260707-002-add-social-performance-indexes`. Also added
  `--only=<migration-id>` support to `scripts/migrate-database.mjs` so a single
  reviewed migration can be dry-run, status-checked, or applied without applying
  unrelated pending candidates. Validation: prettier/eslint clean on touched TS,
  `npx.cmd tsc --noEmit` clean, filtered dry-run showed exactly one runnable
  migration, and the approved live apply to Aiven Node A completed; filtered status
  now reports the migration as applied. No API contract change and no FE handoff
  needed.

- Wishlist / favorites (F6, 2026-07-07, sweep): added product-owned wishlist support
  for the storefront. New `wishlist_items` table/entity stores `{ user_id,
product_id, created_at }` with unique `(user_id, product_id)` and cascade cleanup
  when a product is deleted; SQL migration `database/create_wishlist_items_table.sql`
  is enabled in `database/migrations.manifest.json` as
  `nodeA-20260707-001-create-wishlist-items`. Product TCP patterns added:
  `product.wishlist.add`, `product.wishlist.remove`, and `product.wishlist.list`.
  Gateway endpoints added under `/api/products`: `GET /wishlist?page=&limit=`,
  `POST /wishlist/:productId`, and `DELETE /wishlist/:productId`. Add is
  idempotent (duplicate add still returns `isWishlisted:true`), delete is
  idempotent 204, missing/inactive product add returns 404, and list returns the
  standard paginated envelope with hydrated product cards plus `categoryIds` and
  `wishlistedAt`. Validation: prettier/eslint clean on touched TS, `npx.cmd tsc
--noEmit` clean, product service Jest spec passed 3/3, Node A migration dry-run
  includes the new enabled schema candidate, and live gateway self-test passed:
  login 201, cleanup delete 204, add 201, duplicate add 201, list 200 with product
  35 + `wishlistedAt` + `categoryIds`, remove 204, list no longer contains product
  35, missing product add 404. Storefront FE handoff recorded.
- Public profile email privacy (2026-07-07, sweep - closes SEC-H1): `GET /api/user/:id`
  and default `GET_USER_INFO` / `GET_USERS_BY_IDS` TCP calls now return only the
  public profile projection (`id`, `username`, `name`, `avatar`, `isActive`) and no
  `email`. Email is preserved only on private/admin paths that explicitly opt in:
  `GET /api/user/me`, admin user pagination, admin/GHN order buyer enrichment, and
  invoice generation. Product seller enrichment and social author decoration now use
  the public projection, and product enrichment no longer debug-logs the raw user
  object. Added focused regression coverage for user-service select shapes and
  gateway product seller enrichment dropping `email` even if an upstream user object
  contains it. Validation: prettier/eslint clean on touched TS files,
  `npx.cmd jest apps/user/src/user.service.spec.ts apps/gateway/src/product/product-ownership.service.spec.ts --runInBand`
  passed 11/11, and `npx.cmd tsc --noEmit` passed. Runtime self-test on the running
  gateway verified `GET /api/user/:id` omits email and social author enrichment omits
  email; admin orders returned no rows to assert buyer-email compatibility. Product
  list runtime verification was blocked because `product:3006` was offline
  (`502 connect ECONNREFUSED`), and starting the product service unsandboxed was not
  approved because it would connect a new process to shared Aiven infrastructure; the
  product enrichment behavior is covered by the new gateway regression tests. API
  context updated and storefront FE handoff recorded.
- Uploaded-media URL validation + upload rate limits + delete error codes (2026-07-07, upload API audit follow-up): closed the consumer-side gap that made the upload-signing hardening bypassable — every field storing an uploaded media URL was previously accepted as any string (`imageUrls` was only `@IsString`, post `imageUrls`/`videoUrl` were `@IsUrl` any-host, `avatar` was `@IsUrl` any-host), so a client could skip the upload flow entirely and persist an external/arbitrary URL (hotlink, dead link, or a non-image file rendered as media). Added a shared `@IsCloudinaryUrl({ folder, media }, { each? })` class-validator (`apps/gateway/src/common/validators/is-cloudinary-url.validator.ts`) that requires: `https:` + host exactly `res.cloudinary.com` (URL-parsed, so `res.cloudinary.com.evil.com` is rejected), our cloud name prefix when `CLOUDINARY_CLOUD_NAME` is set, the expected folder segment (`trybuy/products` / `trybuy/posts` / `avatars`), and a media-type file extension (images `jpg/jpeg/png/webp/gif/avif/bmp/heic/heif` — **svg excluded** as a script vector; video `mp4/mov/webm/mkv/avi/m4v`; extension-less Cloudinary auto-format URLs allowed). Applied to `create-product.dto.ts`/`update-product.dto.ts` (`imageUrls`, products folder), `social/dto/create-post.dto.ts` (`imageUrls` image + `videoUrl` video, posts folder), and `user/dto/user.dto.ts` (`avatar`, avatars folder). Also: `POST /api/upload/signature` gained `@RateLimit({ limit:60, ttl:60 })` and `DELETE /api/upload/media` `@RateLimit({ limit:30, ttl:60 })` (per-user via the existing Redis guard); and `deleteMedia` no longer swallows a non-ok Cloudinary response as `{ result:"not found" }` — an auth/quota/5xx now throws `BadGatewayException` (502) and a network failure `ServiceUnavailableException` (503), logged via `Logger` (Cloudinary returns HTTP 200 + `{result:"not found"}` for a genuinely missing asset, so a non-ok status is always a real upstream failure). Added `is-cloudinary-url.validator.spec.ts` (11 cases: valid, extension-less, wrong host, subdomain spoof, wrong folder, `.exe`, `.svg`, cloud-name enforcement, video field) and 2 new upload-controller specs (delete 502 on non-ok, 503 on network error). Validation: prettier/eslint clean on all touched files, `npx tsc --noEmit` clean, `npx jest apps/gateway` green (47/47 incl. the new specs), and live gateway self-test (shop `techstore_demo`): product create with non-Cloudinary `imageUrl` → 400; `.exe` under the right folder → 400; valid `trybuy/products/*.jpg` → no `imageUrls` error (passes validator); avatar in `trybuy/products` → 400; avatar in `avatars` → no `avatar` error. FE-facing result recorded in `../.agent-local/frontend-handoff.md` (Open).
- Upload signature/delete ownership hardening (2026-07-07, sweep - closes SEC-C2): `POST /api/upload/signature` now signs only allowlisted folders (`trybuy/products`, `trybuy/posts`, plus the existing storefront avatar folder `avatars`) and requires any client-supplied `publicId` to be a caller-owned basename (`${userId}_...`, no path); if omitted, the server still generates an owned id. The legacy storefront `userId` query param is still accepted but ignored; the JWT user id is authoritative. `DELETE /api/upload/media` now validates `public_id` as `<allowed-folder>/${userId}_...` before creating a Cloudinary destroy signature, with admin exempt from the owner-prefix check. Invalid folders/path-shaped IDs return 400; foreign prefixes return 403 before Cloudinary is called. Added focused upload controller/service tests for allowed folders, foreign upload IDs, delete ownership, admin delete bypass, and no-Cloudinary-call on rejected delete. Validation: prettier/eslint clean on upload TS files, `npx.cmd jest apps/gateway/src/upload/upload.controller.spec.ts apps/gateway/src/upload/upload.service.spec.ts --runInBand` passed 12/12, `npx.cmd tsc --noEmit` clean, and live gateway self-test passed: valid product/avatar signatures returned 201 with owned public IDs; legacy `userId` query still returned 201; disallowed folder 400; foreign upload publicId 403; path publicId 400; foreign delete 403; malformed delete public_id 400.
- Cart item ownership binding (2026-07-07, sweep - closes SEC-C1): `PATCH /api/cart/items/:id` and `DELETE /api/cart/items/:id` now bind the mutation to the authenticated user. Gateway cart routes pass `req.user.id` through the TCP payload, and Orders `CartService` loads `cartItem -> cart` before update/delete, returning `NotFoundException` when the item is missing or belongs to another user. Non-positive quantity updates now use the same owned removal path. Added focused unit coverage in `apps/orders/src/cart.service.spec.ts` for foreign update/delete rejection, owned update/delete success, and the `quantity <= 0` path. Validation: prettier/eslint clean on touched cart TS files, `npx.cmd jest apps/orders/src/cart.service.spec.ts --runInBand` passed 5/5, `npx.cmd tsc --noEmit` clean, and live gateway self-test passed: user B PATCH/DELETE against user A cart item returned 404 while quantity stayed 1; user A PATCH returned 200 and set quantity 2; user A DELETE returned 200 and removed the item.
- Notification preview length fix (2026-07-07, sweep - closes backend-handoff "Notification `preview` truncated to 20 chars"): social comment/reply events now send `preview` as the first 255 chars instead of `slice(0, 20)` (`apps/social/src/social.service.ts`), matching the storefront notification contract. `NotificationService.saveNotification` defensively caps persisted `message` and `preview` at 255 chars to match the existing `notifications` varchar columns, and the comment/reply notification `message` is kept generic so a full 255-char preview cannot overflow `message`. No schema change. Validation: prettier/eslint clean on touched TS files, `npx.cmd tsc --noEmit` clean, and live gateway/RabbitMQ self-test passed end-to-end: created post #13, comment #17, reply #18; `GET /api/notifications` returned exact full previews of 141 chars for `type:"comment"` and 134 chars for `type:"reply"` (both >20, both matching source text). FE-facing result recorded in `../.agent-local/frontend-handoff.md`; backend-handoff entry moved to Done.

## Archive — condensed history (2026-07-06 and earlier)

> Old completed tasks condensed to one line each for traceability.
> Full detail lives in the git history of this file (before 2026-07-10).

- Unused-API sweep (2026-07-06).
- VPS first-deploy runbook (2026-07-06).
- GitHub Actions CI for backend monorepo (2026-07-06).
- Gateway payment callback facade hardening (2026-07-06).
- Gateway-owned payment callback facade (2026-07-06).
- Social-notification metadata for deep-linkable comment/reply notifications (2026-07-06, sweep — closes backend-handoff "Notification comment/reply thiếu postId" + FE P-item).
- Production VPS runtime support (2026-07-05).
- Gateway production security hardening (2026-07-05).
- Migration manifest safety tightening (2026-07-05).
- Explicit SQL migration runner (2026-07-05).
- Gateway health endpoints (2026-07-04).
- Socket.IO websocket upgrade confirmation (2026-07-04, backend-handoff sweep).
- Social legacy post image cleanup (2026-07-04).
- Featured sellers endpoint + F2 status-counts confirmation (2026-07-03, backend-handoff sweep).
- PERF-10 — product `findAllProducts` split-query pagination (2026-07-03).
- PERF-08 — checkout `enrichOrderItems` parallelized + deduped (2026-07-03).
- GAP-02 + PERF-03 — social feed Redis/DB N+1 fixed (2026-07-03).
- PERF-04 — orders MySQL hot-path indexes (2026-07-03).
- GAP-01 + PERF-02 + PERF-07 — batch product-by-ids TCP pattern + gateway N+1 fixes (2026-07-02).
- PERF-01 — gateway product-list user-enrichment N+1 fixed (2026-07-02).
- F5 — Post moderation actions (2026-07-02).
- F4 — Seller analytics dashboard (2026-07-01, read-only, NO migration).
- Structured GHN address — master-data proxy + per-user address book + numeric order money fields (2026-07-01).
- Gateway CORS — single delegate, dev allows any localhost/127.0.0.1 origin, prod stays strict (2026-07-01).
- Product money fields serialize as numbers — fix & runtime-verified (2026-07-01).
- F3 Voucher / coupon / discount codes — implemented & runtime-verified (2026-06-30).
- F2 Buyer-initiated return/refund request — implemented & runtime-verified (2026-06-30).
- F1 Product reviews & ratings — verified & closed (2026-06-30).
- GHN detail reflects demo-driven status in demo mode — acts like a webhook (2026-06-30).
- GHN demo-status endpoint — drive the local lifecycle end-to-end for demos (roadmap #6) (2026-06-29).
- GHN manual sync no longer returns an opaque 502 (2026-06-28).
- Deploy gate G4+G5 — backend now fully DEPLOY-READY (2026-06-28).
- Deploy gate G1+G2+G3 — production build/run pipeline fixed (2026-06-28).
- GHN admin actions — update COD + update receiver (Phase 2 / "Hướng B", B2) (2026-06-28).
- GHN webhook now served at both `/ghn/webhook` and `/api/ghn/webhook` (2026-06-28).
- GHN admin actions — manual cancel + return (Phase 2 / "Hướng B", B1) (2026-06-28).
- ready-to-ship now resolves the free-text address server-side and gates the PROCESSING transition on a real GHN waybill (2026-06-28).
- GHN list/detail `lastGhnStatus`/`lastSyncedAt` no longer always null (2026-06-28).
- GHN cancel/return status now syncs to local CANCELED (2026-06-28).
- `GET /api/user/me` now returns `role` (2026-06-27).
- GHN Web Step 2 — dedicated shipping roles (2026-06-27).
- GHN Shipping Admin Phase 1.1 hardening.
- GHN Shipping Admin Phase 1 backend foundation.
- Auth + RBAC: JWT cookie, accesscontrol library, RoleAuthGuard, @CheckPermission decorator.
- Payments: ZaloPay + VNPay strategy pattern; verified callbacks; idempotency (UNIQUE order_id); payment-result endpoint; payment_methods table.
- Orders: create/cancel/paginate/admin-list; owner-or-admin guard; PDF invoice; PaginatedResponse
- GHN + COD: full shipping flow — COD order → GHN push → webhook status transitions → payment_completed emit.
- Inventory: atomic reserveStock (conditional UPDATE); stock sync via RabbitMQ FANOUT.
- Product: multi-category ManyToMany; search indexes (7); cache-aside 5s TTL + invalidation; imageUrls JSON column
- Product SKU matrix: product_skus table, variations JSON, transactional upsertSkus, gateway SKU routes.
- Cart: Cart + CartItem entities (orders service); 5 TCP patterns; gateway fetches authoritative price before forwarding; snapshot columns removed; createOrder() price-injection fix
- User: GET /api/user/me + PATCH /api/user/:id; JWT claim fix (req.user.id); GET_ME + UPDATE_USER patterns
- Social: Post CRUD, Like/Unlike (Redis cache), Comment + Reply tree (materialized-path depth 5), Follow/Feed, isLiked (OptionalJwtAuthGuard)
- Notification: RabbitMQ consumers (payment/order/social events) → DB → paginated REST + WS push.
- Real-time Chat: TCP service (3012), WS via gateway /chat namespace, 1-1 + reply, cleanup cron.
- WebSocket: notification push gateway, JWT auth, per-user rooms.
- Cloudinary: signed upload/delete signature endpoints; image_urls JSON on products + posts.
- Infrastructure: nginx (TLS, WS upgrade, payment callbacks), PM2 ecosystem.config.js, trust proxy.
- MicroserviceErrorHandler 2-layer: HttpToRpcExceptionFilter on all microservice controllers.
- PaginatedResponse.of() factory in @app/common; PaymentMethod enum in @app/common
- api.md fully updated: 14 controllers, all TCP patterns, RabbitMQ events table.
- Product imageUrls fix: gateway DTOs + FE aligned on camelCase imageUrls.
- RewardPoint entity camelCase property names with @Column({ name }) aliases.
- Brand/Category approval flow (Phase 1): pending/active/rejected status + admin review endpoints + RBAC grants.
- Brand/Category approval flow (Phase 2 — notifications).
- Brand/Category approval flow (Phase 2b — Admin UI).
- Brand/Category approval flow (Phase 2c — Product form).
- CheckoutPage: authoritative product name/image via getMultipleWithInventory (FE).
- ProductDetail: variant selection guard on add-to-cart (FE).
- ShopPage: product Edit/Delete row actions (FE).
- useAuth: migrated to GET /api/user/me via react-query; no localStorage reads for display data
- tsc: zero errors, clean build across all services
- Per-SKU inventory Phase 2+3 complete.
- Notification WS moved to gateway.
- Product search by creator + SKU.
- Per-SKU inventory Phase 4 complete.

## Recently Completed

- Payment browser-return completion / NEW (2026-06-26).
- Payment browser return URL (2026-06-26).
- Order snapshot / P2-02 (2026-06-26).
- Chat conversation metadata / P1-06 (2026-06-26).
- nodeB idle-crash root-cause fix + gateway inventory resilience (2026-06-26).
- Pagination / stat endpoints / P2-05 (2026-06-26).
- Multi-category hydrate / P1-04 (2026-06-25).
- Social↔commerce relation / P1-03 (2026-06-25).
- Order item enrichment + per-status counts / P1-02 (2026-06-25).
- Seller order lifecycle / P1-01 (2026-06-25).
- SKU diff + reference protection on product edit / P0-05 (2026-06-25).
- Create-order idempotency / P0-04 (2026-06-25).
- Atomic product+inventory create & orphan cleanup / P0-03 (2026-06-25).
- Stale-reservation sweeper (2026-06-25).
- SKU tierIdx integrity guard (2026-06-24).
- Distributed order creation compensation.
- Inventory reservation idempotency.
- Successful one-click e-commerce Postman automation.
- Full one-click e-commerce Postman automation.
- Product image upload automation.
- Gateway dead endpoint cleanup.
- RabbitMQ acknowledgement + public-route auth alignment.
- Payment completion idempotency.
- Multi-seller payment deduplication.
- Reserve stock before order commit.
- Inventory write authorization.
- Product ownership enforcement.
- Order IDOR fixes.
- Removed obsolete `scripts/health-check-nodeA.sh` and `scripts/health-check-nodeB.sh`.
- Critical user API security fixes.
- GHN webhook security + transition integrity.
- Postman MCP workflow documented in `AGENTS.md`.
- AI documentation directory renamed from `docs/` to `ai-docs/` so repository documentation is clearly distinguished from agent context; all Codex/Claude entry points, skills, permissions, and internal references now…
- Agent context consolidation.
- GHN webhook PascalCase fix + Postman collection.
- Payment gateway selected by user's paymentMethod (env decoupled).
- GHN shipping fee + cancel integration.
- Reserved-stock consume on delivery.
- Stock double-decrement fix.
- Multi-seller stock pre-check.
- Multi-order payment-url lookup fix.
- Multi-order payment gateway wiring.
- Multi-order payment support.
- Product Review feature (Phases 0–4 complete).

## Resolved Audit (2026-06-19)

Static review across gateway, user, product, inventory, orders, payments, rewards, notification, social, and chat. Critical findings were resolved. Validation at audit time: `npx tsc --noEmit` passed with zero errors; ESLint had 6 formatting errors + 7 warnings in files not touched by the read-only audit; runtime flows were not executed (stack not started). Remaining unresolved medium-severity gaps were promoted into `snapshot.md` → Known Issues.
