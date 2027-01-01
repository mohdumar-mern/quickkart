# Testing and evidence plan

**Status** — Foundation, authentication, catalog, inventory and Phase 06 flash sale checks have run locally. Order, worker and k6 scenarios remain planned. No throughput or latency result is claimed.

## Foundation checks

From `backend/` run `npm run test:unit` for configuration, startup failure, HTTP responses, deadlines, log filtering and redaction. Start the [Compose data services](../README.md) before `npm run test:integration`. It verifies a writable rs0 primary and Redis using the actual readiness probes, then checks transaction commit and rollback in `quickkart_test`. Test collections are unique and cleaned up in finally blocks. Run `npm test` for both suites or `npm run test:coverage` for a local coverage report.

Local outage verification also covered a Redis stop (200 degraded), a MongoDB stop (503 unavailable with healthy liveness), automatic recovery and a clean SIGTERM exit. Use an isolated QuickKart stack for these checks.

## Authentication checks

Run the same Jest commands above. The auth integration suite creates a unique `quickkart_test_<random>` database on the local replica set, enforces the exact generated name before cleanup and uses a separate Redis key prefix with expiring keys. It never uses the runtime signing key. The tests inspect real unique and TTL indexes and use the actual Argon2id library.

| Group | Evidence to check |
|---|---|
| Input and identity | Normalized duplicate registration has one winner. Role injection fails. Password characters survive validation. The admin CLI refuses an existing customer. |
| Authentication and access | Invalid signature, issuer, audience, claims and expiry fail. Profiles omit credentials. Disabled users and revoked sessions fail. Role edits take effect on the next request. |
| Admin reset | Verify hidden prompts, cancellation, confirmation, redirected input refusal, ADMIN-only updates, invalidation of old sessions and stale concurrent logins, preservation of other accounts and products, and rollback when revocation fails. Use only the disposable test replica-set database. |
| Rotation and failure | Race two requests with the same cookie. Expect one 200 and one 401, two token rows and persistent REUSE revocation. A test-only unique constraint forces a successor insert failure. Verify rollback and retry with the original cookie. |
| Logout and browser behavior | Check trusted origins, matching secure cookie attributes, repeated logout, invalidation of access and refresh credentials and logout-all isolation. |
| Limits and outage | Share a limit across two routers with real Redis. Change forwarded IP headers and verify the limit holds. Disconnect the test client and verify the independent fallback still throttles. |

The [manual collection](AUTHENTICATION.md) exercises the running HTTP API. Use disposable accounts only. The original ten requests are in folders 01 and 02. Order ownership checks remain planned.

## Product checks

Use the same commands for [unit](../backend/tests/unit/products.test.ts) and [integration](../backend/tests/integration/products.test.ts) tests. Each catalog suite run creates a random database on the test replica set, guards its name and uses temporary customer and admin fixtures. It removes only that generated database. The seeder runs as a child process with an explicit fixture URI. Jest coverage does not instrument those child processes.

| Criteria | Checks |
|---|---|
| FR-003, BR-006, BR-025 | Strict JSON, integer boundaries, normalized distinct images, immutable SKU and slug, audit references, real unique indexes and collection validation |
| FR-003, BR-008 | Race duplicate SKUs and archive versus edit. Require one SKU winner, no edits after archive and read-only repeated transitions. Check SKU ownership and restored visibility |
| FR-004 | Active-only projections, literal punctuation, prefix behavior, combined filters, stable ties, empty pages, metadata and bounds |
| FR-002, BR-010, BR-024 | Missing, invalid, expired and revoked grants, disabled admins, customer denial and live admin access |
| Development seed | Refuse production and non-admin identity. Run twice and preserve a pre-existing product |

Follow the [Postman sequence](PRODUCTS.md#manual-verification) for HTTP smoke tests. A local Newman run against a disposable fixture completed 94 requests and 304 assertions including the [inventory workflow](INVENTORY.md#postman-workflow) and [sale workflow](FLASH_SALES.md#postman-workflow). To inspect plans on a seeded test database use mongosh after selecting that database.

```javascript
db.products.getIndexes()
db.products.find({status:"ACTIVE"}).sort({nameKey:1,_id:1}).limit(21).explain("executionStats")
db.products.find({status:"ACTIVE",searchKeys:/^iph/}).sort({nameKey:1,_id:1}).limit(21).explain("executionStats")
```

With 30 demo products the default sort examined 21 keys and 21 documents for 21 rows. The search examined two keys and one document for one row. These observations verify plan selection on a small fixture. They provide no throughput estimate. Sale availability and archival checks now run against the replica set.

## Inventory checks

Run `npm.cmd test -- tests/integration/inventory.test.ts` from backend with the local replica set. The suite uses random isolated databases, real indexes, HTTP requests and concurrent promises. It reuses authenticated sessions to keep login limits out of the measurements. The first unbounded 200-request run yielded 100 successes, 43 shortages and 57 HTTP 503 responses. Bounded admission and retry changes retained the original assertions. The final run on a local single-member MongoDB 8 replica set observed the following results.

| Scenario | Observed result |
|---|---|
| A · 200 distinct one-unit debits from 100 | 100 successes, 100 insufficient-stock conflicts, 0 infrastructure failures, 0 left, 100 outgoing movements |
| B · 50 identical ten-unit additions | 1 write, 49 replays, 50 HTTP 201, balance 10 |
| C · forced ledger insert failure | Balance 12 and revision 1 preserved, no new movement or binding. Same-key retry reached 10 at revision 2 |
| D · 100 distinct one-unit additions | 100 successes, 100 movements, balance 100 |
| E · 10 simultaneous backfills | 1 new zero bucket, no opening movement, other balance 12 preserved |

Additional checks cover product rollback, an explicit caller abort, lost acknowledgment simulated after a real commit, one terminal outcome per hold, archive contention, replay across actors, access control, corrupted fixtures and a concurrent snapshot audit. Command monitoring observed one product find and one inventory find for a populated public page.

On a fresh 30-product fixture the first seed inserted 24 events and skipped six empty products. Rerunning skipped all 30. Reconciliation found 960 units and no discrepancies. With `explain("executionStats")`, general detail, one-product history, receipt lookup and revision scan each examined one key and one document for one result. LOW sorted by available and ID examined six keys and six documents for six matches. These checks establish local behavior only.

## Flash sale checks

Run `npm.cmd test -- flash-sales` from backend. The [integration suite](../backend/tests/integration/flash-sales.test.ts) uses real sessions, indexes, authenticated requests and a controlled clock. No time-based sleeps are required. Each generated database name is checked before cleanup. The API test instance does not run the periodic scanner, so tests control each transition. The following local outcomes were verified.

| Scenario | Observed result |
|---|---|
| A · 20 overlapping creates | 1 created, 19 overlap conflicts, general 90, sale 10 |
| B · 50 identical creates | 1 allocation, 49 replays, general 70, sale 30 |
| C · 20 settlements | 1 return of 18, general 88, available 0, reserved 5, sold 7 |
| D · 20 identical cancellations | 1 return of 25, 19 replays, general 100 |
| E · 2 adjacent allocations of 70 | 1 creation, 1 shortage, general 30 |
| F · unique test index rejects the second movement | All writes rolled back, general 100, same-key retry succeeded with 70 remaining |
| G · exact start | Activation won, cancellation rejected, no return. A separate prior cancellation survived activation processing |

The seed preview found three regular slots. First execution created three and the repeat skipped all three. One short sale brought the isolated fixture to four transfers and 32 movements, with 960 stored and adjusted units. A separate startup recovery check with Redis disconnected observed one activation and one settlement with all 100 units accounted for. The complete Postman workflow finished with 975 units and no discrepancies.

On that four-sale fixture, execution statistics for overlap, upcoming, due activation and settlement respectively showed keys/documents/results of 2/1/1, 4/4/4, 2/2/1 and 2/2/2. The optimizer chose the general startsAt index for activation at this size. These are plan checks on local data.

## Test environments

- Use Jest for deterministic service logic. Inject a clock, token issuer and queue adapter. Advance time explicitly, including one millisecond either side of each boundary.
- Use Supertest against Express with real MongoDB configured as a replica set. Exercise actual Mongoose sessions, collection validators and indexes. Fail setup if a writable primary, transactions or the partial unique index are unavailable. A standalone server or mocked database cannot validate races.
- For queue tests use real Redis, BullMQ and a separately restartable worker. Use isolated database names, queue prefixes and unique fixture IDs per suite. Wait for durable outcomes with bounded polling. Clean up only disposable test data after collecting evidence.
- Run the smallest deterministic tests first, then integration and race tests in CI. Run destructive fault injection and k6 only on an isolated local stack. Record commit, configuration and component versions with results.

## Functional and security coverage

| Suite | Scenario | Required observations |
|---|---|---|
| Unit, BR-006–009 | Sale window start −1 ms, start, end −1 ms and end. Edit product after allocation. | Correct time states and cancellation precedence, immutable discounted price, no floating-point or invalid amount accepted |
| Unit, BR-013–017 | Enumerate every source and target pair and every command in the [decision table](BUSINESS_RULES.md) | Correct status, HTTP outcome, delta and no-op behavior |
| Authentication, BR-024 | Register, normalized duplicate, login failure, refresh twice, stale token, logout, expired session still present | No plaintext storage or secret in responses or logs. One rotation wins, replay revokes session. Logout invalidates access. |
| Authorization, BR-010 | Self-assigned role, wrong audience, missing bearer token, foreign order, disallowed origin, customer admin request, admin purchase | 400, 401, 401, 404, 403, 403, 403 respectively. No writes |
| Catalog, BR-008 | Prefix with regex punctuation, visible and archived products, identical sort names, page edges, availability before and after sellout | Literal search, stable tie order, accurate filter and metadata, hidden archived product |
| Admin, BR-001–006 | Adjust up and down with reason, overdraw, counter overflow, concurrent allocations, archive versus allocation | No negative or excess supply, ledger matches changes, no sale created on an archived product |
| Reporting, BR-023 | Mix all order states and change catalog prices | Counts and gross reflect only confirmed order snapshots |

## Transactions and concurrency

Use independent clients and sessions with a start barrier. Repeat races with both completion orders. Assert both HTTP results and the persisted effects after all participants finish. Include a control test that sends a deliberately invalid direct write to each critical database constraint.

| Injection or race | Expected result |
|---|---|
| Abort after debit, order insert, movement insert or binding insert before commit | No orphan, stock change or key. Same request can succeed later |
| Abort after order transition but before movement | Order still pending and unit still reserved |
| Inject a transient write conflict, then advance time across cutoff | Retry uses fresh time. No late reservation or late confirmation |
| Drop acknowledgment after commit and repeat key | One order, one RESERVE, one binding, stable 201 data |
| Many distinct customers contend for one available unit | Exactly one committed pending order. Other valid completed attempts return SOLD_OUT |
| One customer uses different keys for the same active sale with ample stock | One success, remaining RESERVATION_EXISTS. After confirmation use ALREADY_PURCHASED |
| Same customer, key and body submitted concurrently | Successful responses agree on one order ID, initial status and deadline. One debit |
| Same key and customer, different valid sales | One binding wins. Other request returns IDEMPOTENCY_CONFLICT. No debit on losing sale |
| Same key for different customers with adequate stock | Independent bindings and orders |
| Replay after cancellation, expiration, confirmation or sale end | Original 201 data unchanged. GET shows actual status. Only a fresh eligible key can create another order after release |
| Confirm and cancel at the same time before deadline | One terminal movement. Loser sees ORDER_FINAL. Duplicate winning command returns 200 |
| Confirm, cancel and worker compete across deadline | Exactly one terminal decision under BR-017. A decision sampled at equality can only expire |
| Sale ends with pending holds | Early sale return leaves reserved units intact. Timely confirmation after end succeeds. Later releases return on a subsequent pass |
| Two return sweeps race a release | Net return equals available units reclaimed. No double transfer or stranded stock after another pass |
| Corrupt a reserved counter in an isolated fixture | Guard aborts transition and reports integrity error. No automatic fabricated adjustment |

## Queue and outage checks

1. Kill the API after commit before enqueue. Restart with a future hold and confirm that a scan creates a delayed job. Repeat with an overdue hold and observe direct expiration.
2. Deliver early, on time, twice and after cancellation or confirmation. Early work stays pending until due. Only a pending due order emits EXPIRE. Terminate a worker after commit before acknowledgment, redeliver and verify one release.
3. Start with Redis down. Reserve via MongoDB, confirm one order and let another lapse. Check cache bypass, direct sweep and correct stock. Restore Redis and verify repair of future jobs. Repeat after losing the isolated queue contents.
4. Stop the worker through the deadline. A late owner action must commit EXPIRED and return 409. A fresh reservation can clean up a stale hold. Restart and verify all remaining overdue rows drain.
5. Force processor failures through the retry budget. Inspect retained failures, backoff, request correlation and alerts. Check direct reconciliation, including more than one page and a failed row before healthy rows.
6. Interrupt MongoDB during a transaction and during commit. Verify bounded retries, 503 on unresolved outcome and successful reconciliation by the same key. Never classify this as sold out.

## Reproducible local k6 scenario

### Fixture and controls

Use one local k6 process and one scenario against the Compose stack through Nginx. Record host CPU, RAM, OS, resource limits, replica-set topology, API processes, connection pools, worker concurrency, Redis settings, component versions, test revision and proxy limits. Keep these fixed across comparisons.

1. Start with a new isolated fixture. Create an unarchived product at 15,000 paise, adjust general stock by +100 and allocate all 100 to one active sale at 9,900 paise. Confirm general is zero and sale counters are `(100, 0, 0)` in available, reserved, sold order. The sale must remain active beyond verification.
2. Provision 10,000 different CUSTOMER accounts and live sessions outside the measured interval. Prepare an indexed token dataset in memory or a private temporary fixture. Validate unique subjects, token lifetimes and role. Require at least 10 minutes of remaining access life at start. No login or refresh traffic belongs in the measurement.
3. Verify the proxy allows the planned local rate. Warm up using a separate product and users. Reset workload counters. Leave the worker running. Issue no cancellations, confirmations, adjustments or other purchases against the target sale.
4. Map `scenario.iterationInTest` to one distinct token and a unique key such as `run-000001-00000001`. One iteration sends one `POST /api/v1/orders` with that sale ID and quantity one. Disable redirects and automatic retries. Never select the customer by virtual user ID, as a virtual user serves many iterations.

### Two configurable profiles

Each profile is a separate run with a fresh fixture. The following are proposed settings for a future script.

| Profile | Executor and starting settings | Change control |
|---|---|---|
| Fixed attempts | `shared-iterations`, 10,000 iterations, 100 VUs, max duration 6 minutes | Adjust VUs for concurrency. Measure achieved arrival rate |
| Paced arrivals | `constant-arrival-rate`, 100 iterations per second for 100 seconds, 100 preallocated VUs, max 300 | Choose rate × duration = 10,000 scheduled iterations. Adjust VU ceiling independently. Report dropped iterations |

Use a 10-second request timeout and 15-second graceful stop. Keep the scheduled phase at most six minutes. Stop and collect a consistent database snapshot within eight minutes of the first attempt. Verify snapshot time precedes the earliest deadline. Invalidate the run if a reservation expires, the sale closes, the attempted count differs from 10,000 or iterations are dropped or interrupted. Reduce offered load within these limits and repeat on fresh data. Do not extend the ten-minute rule for testing.

See [k6 iteration identity](https://grafana.com/docs/k6/latest/javascript-api/k6-execution/) and [arrival-rate scheduling](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/).

### Measurement and acceptance

Classify every attempt exactly once. Validate response bodies as well as status. Use low-cardinality outcome tags and custom counters. Preserve raw HTTP status counts. Mark only expected 201 and 409 statuses as expected in k6, then use the body-aware checks to detect other 409s.

| Outcome | Classification |
|---|---|
| 201 with correct customer, sale, price, quantity, pending state and ID | Reservation success |
| 409 with SOLD_OUT | Expected business rejection |
| Any other 4xx, wrong response schema or unexpected status | Unexpected response, split by code, including auth and rate limits |
| 5xx | Server failure, separate dependency and unknown-commit codes |
| Timeout, connection or transport failure | Infrastructure failure without usable response |
| Dropped or interrupted iterations | Generator shortfall, tracked outside completed outcomes |

Report offered rate, attempts started and completed, completed attempts per elapsed second, reservations per second, business rejection count, unexpected response rate, 5xx rate and transport failure rate. Divide failure counts by attempts started and account separately for incomplete attempts. Report p95 HTTP duration overall and by success and sold-out outcome, plus timeout counts. Retain raw summaries without tokens. Correlate unmatched commits by key after the measurement window. Never rewrite observed failure counts.

**Clean run target** — 10,000 valid completed attempts, 100 distinct 201 reservations, 9,900 SOLD_OUT, zero unexpected responses, infrastructure failures, dropped iterations or deadline crossings. A degraded run can demonstrate conservation but cannot establish this clean result. No numeric throughput or latency promise precedes measurement.

## Database audit

Read all assertions from one consistent snapshot scoped to the fixture. Perform the same checks after race and recovery suites with their expected quantities.

- Verify the required indexes, nonnegative integer counters and zero negative values throughout. Replay movement deltas by operation and reconcile net changes. Final counters alone cannot establish that intermediate writes were safe. Verify guarded writes and database validation independently.
- For each product sum signed ADJUST units. Compare with general available plus the sum of available, reserved and sold in all sale buckets. Per sale add cumulative RETURN units to current bucket counters and compare with allocation.
- Compare reserved with pending count and sold with confirmed count. Group pending and confirmed together by customer and sale. No group may exceed one.
- Require one binding and RESERVE per order, no terminal movement on pending orders and one matching movement per terminal order. Reject orphan movements, dangling references and mismatched prices or customers.
- For the clean test expect general 0, sale `(0, 100, 0)`, 100 pending orders, 100 distinct customers, 100 bindings, 100 RESERVE events, zero terminal events and exactly the same order IDs as the 201 responses. Confirm total supply remains 100.
- Save a redacted run summary, fixture identifiers, timestamps, audit results and failure samples. Record a failed assertion as a failure even when latency looks good.
