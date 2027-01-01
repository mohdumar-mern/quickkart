# Three-day MVP roadmap

Phase 01 covers documentation only. The time boxes are planning estimates for one developer familiar with the stack. The three days are a stretch target. Carry an unfinished essential check forward and keep the release marked incomplete.

**P0** covers the minimum working demonstration and correctness evidence. **P1** improves usability and operations after the relevant P0 checks pass. **P2** is deferred beyond the three days. Check a box only when its evidence exists.

## Day 1 · Foundation and catalog

### P0 — Essential MVP

- [x] Document product requirements, business decisions, data model, contracts, failure handling and the test plan.
- [x] First two hours — inspect the workspace, select the active Node.js LTS, configure strict TypeScript, Express, test tooling and local Docker Compose. Initialize a MongoDB replica set and Redis. Verify a real transaction can commit and roll back.
- [x] Add configuration validation, Pino redaction, request IDs, Zod environment parsing, error envelopes, liveness and dependency readiness.
- [x] Validate registration and login bodies and initialize the account, session and refresh-token indexes. Check their definitions in integration tests.
- [x] Implement registration, login, rotating refresh sessions, current user, logout, logout-all, role guards and operator provisioning. Test replay, invalid credentials, role changes and duplicate-account refusal.
- [x] Add interactive administrator password reset with atomic session revocation and rollback tests.
- [x] Phase 04 — implement product schemas, indexes, creation, edits, archival, restore, public and admin search, detail and pagination. Test visibility and duplicate SKUs.
- [x] Phase 05 — implement [general inventory](INVENTORY.md), transactional creation, explicit backfill, guarded adjustments, permanent replay, ledger, reconciliation, development seed and concurrency tests.
- [ ] Add order request schemas and required indexes alongside orders.

**Exit evidence** — documented working setup, a passing replica-set transaction check, auth tests and an admin-created product with zero stock.

### P1 — Important improvements

- [x] Add a GitHub Actions quality workflow using verified local commands. Remote execution remains unverified.
- [ ] Tune password hashing and authentication limits against the intended host.

## Day 2 · Inventory and order reliability

### P0 — Essential MVP

- [x] Phase 06 — implement [flash sales](FLASH_SALES.md), paired transfers, price snapshots, protected archival, overlap rejection, cancellation, automatic settlement, recovery and race tests.
- [ ] Next three hours — create the partial entitlement index and key bindings. Implement atomic reservation, price snapshots, bounded retries and replay. Race multiple clients for one unit.
- [ ] Next hour — share the guarded confirm, cancel and expire transitions. Cover the decision table including equality and confirmation after sale end.
- [ ] Final two hours — wire BullMQ delayed jobs, retries, failed-job diagnostics, startup and periodic scans, direct order expiration and integration with the sale return scanner. Stop Redis and verify recovery and conservation.

**Exit evidence** — one durable outcome per successful key, one terminal movement per resolved order and passing rollback, contention and recovery tests against real services.

### P1 — Important improvements

- [ ] Add bounded Redis caching for public product metadata and measure the benefit.
- [ ] Add automated reconciliation reports and overdue-age alerts beyond basic logs and assertions.

## Day 3 · Demonstration and evidence

### P0 — Essential MVP

- [ ] First three hours — build a minimal React client with Vite, Tailwind CSS and TanStack Query. Cover authentication, catalog, reservation, countdown, confirmation, cancellation and history. Add compact admin forms, bucket views, movement history, order filters and confirmed totals.
- [ ] Next two hours — complete Supertest integration coverage, retry and outage cases. Assemble API, worker, static UI and Nginx in Compose and verify a clean local deployment.
- [ ] Next two hours — prepare isolated customers and the 100-unit fixture. Run the [k6 plan](TESTING.md), inspect the database and save the actual environment, throughput, p95 and outcome counts. Investigate any mismatch before claiming success.
- [ ] Final hour — rehearse the [release demonstration](PRD.md), review documentation against the deployed contract and record reproducible commands, limitations and measured results.

**Exit evidence** — a runnable local demo, documented test results and a reconciled load run. If infrastructure prevents a clean run, record the failures and leave that criterion open.

### P1 — Important improvements

- [ ] Improve accessibility, loading and recovery states, and add a second load profile comparison.
- [ ] Validate the extracted OpenAPI contract in CI and rehearse TLS, backup and restore on a modest Linux VPS.

## P2 — Future enhancements

- [ ] Evaluate a multi-host database topology and scale worker scans if evidence warrants it.
- [ ] Explore notification delivery, richer analytics and an outbox if new effects cannot be recovered from order state.
- [ ] Scope real payments and reconciliation separately, including a revised order lifecycle and refund policy.

Defer P1 and visual polish first. Preserve the transaction, authorization and inventory checks even if the implementation needs another day.
