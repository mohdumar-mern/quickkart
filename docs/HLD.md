# High-level design

QuickKart will use a modular monolith with API and worker entry points built from the same backend. A single MongoDB transaction can protect all durable effects of a purchase. The worker can restart independently without introducing a second implementation of order rules.

## Runtime architecture

This diagram includes planned components. Phase 06 runs the API, the in-process sale scanner, MongoDB and Redis for rate limiting. Inventory operations and the [operator commands](INVENTORY.md) use MongoDB directly. Caching, orders, workers and the browser client remain planned.

```mermaid
flowchart LR
    B[Customer or admin browser] --> N[Nginx]
    N --> U[React static assets]
    N --> A[Express API]
    subgraph Backend
        A --> D[Feature services]
        S[API sale scanner] --> D
        W[BullMQ worker] --> D
        R[Recovery timer] --> D
    end
    D --> M[(MongoDB replica set)]
    A --> C[(Redis catalog cache)]
    A --> Q[(Redis BullMQ queue)]
    Q --> W
    R --> Q
```

The two Redis nodes in the diagram are logical uses of one local instance. The recovery timer runs in the worker process and can operate while Redis is unreachable.

| Component | Responsibility and limits |
|---|---|
| React, Vite, Tailwind CSS, TanStack Query | Serve a small catalog, reservation countdown, order history and admin forms. Refresh server state after writes. Disable duplicate clicks and retain the same key for uncertain submissions. |
| Nginx | Serve the built frontend, terminate TLS on the VPS, forward `/api/v1` and limit request size and authentication traffic. |
| Express and strict TypeScript | Assign request IDs, authenticate, enforce roles, validate with Zod and map domain results to HTTP. Thin controllers call feature services. |
| Mongoose and MongoDB | Store users, sessions, catalog, inventory, orders, bindings and audit movements. Use unique indexes and conditional writes inside replica-set transactions. |
| Redis and BullMQ | Cache selected catalog fields and deliver delayed expiration jobs. Neither owns stock or customer entitlements. |
| Worker and recovery timer | Process due reservations, rebuild jobs, return unused sale units and report backlog. Reuse the same transition code as the API. |
| Pino and GitHub Actions | Emit structured diagnostics at runtime. In CI, run configured quality checks against disposable services and build deployable artifacts. |

## Request paths

**Browse.** Read projected ACTIVE products and fetch general availability in one additional query per nonempty page. An uninitialized product has unknown availability. A separate flash sale projection joins product and inventory once per request. Availability requires an active window and positive sale stock.

**Adjust.** After live session and ADMIN checks, a transaction guards the active product, conditionally updates general inventory and inserts an immutable movement. Its unique actor, operation and key digest also identify the original success. Read-only reconciliation checks the ledger and stored balances at one snapshot. Redis does not participate in stock decisions.

**Schedule and settle.** [Flash sales](FLASH_SALES.md) use a shared product write to serialize campaign decisions. Creation freezes the list price and transfers general units into a dedicated bucket. Cancellation and end-of-sale processing return available units. A periodic API task discovers outstanding work from MongoDB after restarts. Reads derive effective status immediately from server time.

### Planned order paths

**Reserve.** Authenticate, validate the request and identify a previously committed key before checking the window. For a fresh attempt the service checks eligibility, conditionally debits stock, inserts an order, records RESERVE and binds the key in one transaction. After commit, submit a delayed job with a bounded wait. Response loss can be resolved using the same key.

**Resolve.** Customer requests and background deliveries share one guarded transition. Only a pending order can move a reserved unit. The order, bucket and movement change together. A stored deadline is enforceable even if every background process is offline.

**Observe.** Admin reads use MongoDB projections. Count confirmed orders and sum their price snapshots. Keep statistics off the purchase transaction. An operator-triggered audit compares counters with movements and order counts in a consistent snapshot.

## Architecture decisions

| Decision | Reason | Consequence |
|---|---|---|
| One sale per order, one unit | Makes a last-unit race and the customer limit explicit | No cart, split orders or partial payment |
| Allocate physical units at sale creation | Two campaigns cannot promise the same units | Scheduled sales tie up stock until it is sold or returned |
| One bucket per sale | A conditional write is easy to audit | Popular sales can create write conflicts on one document |
| Store UTC windows and derive states | No scheduled activation job can be missed | API and worker clocks must stay synchronized |
| Use the pending order as durable work | The only delayed effect is reconstructible from ID and deadline | Schedule a database sweep even when deliveries look healthy |
| Separate API and worker processes, one codebase | Isolate job concurrency while sharing transactional logic | Both deployments must understand the same schema |

## Cache and queue

Use cache-aside for public product detail metadata only. Key by product ID and revision after checking visibility, expire after 60 seconds and invalidate old entries after writes on a best-effort basis. Do not cache authorization, sale decisions, order state or bucket balances. On a miss or slow connection bypass Redis. Keep the MVP cache small and bound client retries.

Use separate clients and key prefixes for cache and BullMQ. Configure Redis with [BullMQ's recommended noeviction policy](https://docs.bullmq.io/guide/going-to-production) and monitor memory and rejected writes. Disable cache fills under pressure. Redis persistence can reduce recovery work. MongoDB remains sufficient to rebuild all required expiration jobs.

## Failure handling

| Failure | Observable result | Recovery |
|---|---|---|
| API exits before commit | No partial reservation | Repeat with original key |
| Commit succeeds before response or enqueue | Pending order exists | Replay key and scan pending deadlines |
| Redis unavailable or full | Cache bypass and delayed queue publication | Run direct overdue processing, repair future jobs after recovery |
| Worker exits after release | A delivery may recur | Terminal state makes subsequent delivery a no-op |
| MongoDB primary unavailable | Writes fail closed or have unknown outcomes | Bound retries, reconcile committed records and return 503 if uncertain |
| Inventory discrepancy | Transition aborts | Alert with resource IDs, inspect ledger and correct only through reviewed recovery |
| Worker and timer stopped | Physical release lags, deadline still enforced | Restart, drain overdue rows first and inspect oldest overdue age |

Log request or job ID, operation, duration, outcome, retries and relevant resource IDs. Track API latency and status by route, business rejection codes, transaction conflicts, queue failures, oldest overdue age and conservation mismatches. Exclude credentials and raw request bodies.

## Deployment and scale

```mermaid
flowchart TB
    CI[GitHub Actions] --> Images[Versioned builds]
    Images --> Host
    Client[Browser] --> Proxy
    subgraph Host[Docker Compose on local machine or Linux VPS]
        Proxy[Nginx and static frontend] --> API[API process]
        API --> DB[(MongoDB replica set)]
        API --> Redis[(Redis)]
        Worker[Worker and timer] --> DB
        Worker --> Redis
        DB --> Disk[Persistent volume]
    end
```

Start locally with Compose, initialize a single-member replica set, wait for an elected primary, verify indexes and then mark database-dependent paths ready. Redis failure should signal degradation without blocking database recovery. Keep data ports private. On a modest VPS expose only the proxy for application traffic, inject secrets at runtime, enforce HTTPS, synchronize UTC clocks and test backup restoration before using persistent data.

A single host and single voting member do not provide failover. Start with bounded HTTP and worker concurrency and database connection pools. Measure contention and sweep lag before adding API replicas. Additional workers can share the queue because the state guard handles duplicates. Revisit scan coordination, index costs and multi-host replica-set availability only with measured demand. Throwing more connections at a hot sale bucket may increase retries.

See the [low-level design](LLD.md) for transaction algorithms, [data model](DATABASE.md) for constraints and [test plan](TESTING.md) for failure injection.
