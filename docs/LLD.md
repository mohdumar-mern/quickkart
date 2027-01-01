# Low-level design

This is a proposed implementation for the [business rules](BUSINESS_RULES.md). The [database design](DATABASE.md) supplies the indexes and the [API](API.md) defines the public outcomes.

## Modules and ownership

Under `backend/src/modules`, colocate routes, Zod schemas, controllers, services, Mongoose models and feature tests. Export small service functions. Separate a query or repository only when it removes repeated persistence logic. Inject the clock and queue producer for deterministic tests. Use a shared transaction helper that passes one explicit session to each operation.

| Module | Owns | Calls |
|---|---|---|
| users | Accounts, Argon2id hashes, active profiles and role types | User model |
| auth | Families, opaque refresh token history, access JWTs and route guards | User services, Redis limiter and token libraries |
| products | Catalog reads, product creation, price changes, archive and restore | General bucket initialization and availability, sale dependencies for archival and pricing |
| inventory | Buckets, guarded counter changes, movements, audit queries | Typed driver collections on the Mongoose connection |
| flash-sales | Immutable sale configuration, derived window state, allocation and returns | Product write guard, inventory transfers |
| orders | Order state machine, idempotency records, ownership, simulation | Sale lookup, inventory, post-commit producer |
| jobs | BullMQ adapter, delayed deliveries, recovery scans | Orders expiration, sales returns |
| admin | Read-only dashboard projections | Feature query functions |

Keep product and sale cross-feature queries in small exported data functions to avoid mutually constructing services. Admin writes use the same feature services behind ADMIN guards. HTTP and worker entry points share the domain functions. Workers never call a public controller.

## Transaction policy

1. Validate the principal, route and body before opening a session. Normalize IDs. Generate stable candidate IDs once per request. Avoid password hashing, HTTP calls, cache reads, queue work and externally visible side effects inside callbacks.
2. Use a primary, snapshot reads and majority writes. Execute session operations sequentially. Return a domain result from the transaction, and send the HTTP response only after commit. Throw to abort partial writes. A due order that must be expired before returning 409 needs a **committed** expiration result.
3. Use the driver transaction API with bounded retries (Phase 05 permits up to 60 callback retries within a 15-second retry window, jitter capped at 500 ms and up to three explicit commit calls with a 3-second server limit each). Retry the whole callback on labeled transient transaction failures, including write conflicts. Refresh time and reads. For an unknown commit result retry commit on that transaction. Avoid nested unbounded retry loops. See [MongoDB transaction error handling](https://www.mongodb.com/docs/drivers/node/current/crud/transactions/).
4. On retry exhaustion or lost acknowledgment, do a fresh majority read by binding or order ID. Return a determinable result. Use 503 `UNAVAILABLE` for a known abort after retry exhaustion and 503 `OUTCOME_UNKNOWN` for unresolved commits. Clients retry order creation with the same key. Retry an ambiguous adjustment, sale creation or cancellation with the original key and input. Inspect the product by SKU before repeating an ambiguous product create.
5. Treat duplicate keys by index name after abort. Resolve an order binding first, then the active entitlement, then retry a fresh attempt within budget if a race has already cleared. Map duplicate email and SKU to their named conflicts. Unexpected uniqueness errors are faults.

## Product and sale transactions

- Product edits and lifecycle changes use atomic single-document writes. Validate edits against the merged product, then guard by ACTIVE and the observed revision. Update search keys, audit fields and revision together. Archive and restore require the opposite state and update status and timestamp together. Repeated transitions read the unchanged result. See [products](PRODUCTS.md).
- Create a product and its zero general bucket in one transaction. For older products use the explicit [inventory backfill](INVENTORY.md). No movement is due until a quantity changes.
- Check for a committed ADJUST receipt before guarding the ACTIVE product by incrementing its revision. Check product supply for additions, then conditionally increment the bucket counters and revision. Append the ledger receipt from the preimage. An overdraw returns INSUFFICIENT_STOCK and a cap violation returns INVENTORY_LIMIT_EXCEEDED, both 409. Resolve duplicate receipts outside the aborted transaction.

### Sale integration

- Resolve committed create and cancellation keys before mutable state checks. See [receipts and lifecycle](FLASH_SALES.md).
- Guard the ACTIVE product by incrementing revision. Capture its price and reject a non-cancelled interval where `existing.startsAt < endsAt && existing.endsAt > startsAt`. This write serializes concurrent attempts even when the overlap query initially finds no documents.
- Archive writes the product and checks sale dependencies in the same transaction. Refuse future-ending non-cancelled sales or pending settlement. A price change checks ongoing promotion dependencies and uses the product revision to detect an intervening allocation.
- Insert the sale and zero sale bucket. Conditionally debit general available, credit dedicated available and append both signed ALLOCATE legs with a common transfer ID. All writes use one session. Overdraw returns FLASH_SALE_INSUFFICIENT_STOCK.
- A scheduled cancellation or due settlement guards the sale revision, updates the returned count and finalization timestamp, and moves positive available units back using paired RETURN entries. A release reopens settlement. The sale scanner processes up to 50 due rows per transition type on startup and ten seconds after each pass.

## Create order and reserve inventory

Phase 07 will guard authoritative order state and invoke the [internal stock primitives](INVENTORY.md) in its transaction. The following order and worker algorithms are planned.

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as Orders service
    participant M as MongoDB
    participant Q as BullMQ
    C->>A: POST orders with key and sale ID
    A->>M: Read scoped binding
    alt Binding exists
        M-->>A: Fingerprint and order ID
        A-->>C: Replay 201 or conflict 409
    else Fresh attempt
        A->>M: Begin transaction and recheck key, sale and entitlement
        A->>M: Conditional debit of one available unit
        alt Debit matched
            A->>M: Insert order, movement and binding
            A->>M: Commit
            M-->>A: Acknowledged
            A->>Q: Best effort delayed job
            A-->>C: 201 reservation
        else No units available
            A->>M: Abort and check for concurrent binding
            A-->>C: Replay, conflict or sold out
        end
    end
```

1. Require a validated `saleId` and `quantity: 1`. Resolve customer from the access token. Canonicalize to `v1/<lowercase saleId>/1`. Field order and ObjectId letter case cannot create different fingerprints.
2. Look up `(customerId, CREATE_ORDER, key)`. On match, compare fingerprints. A mismatch returns `IDEMPOTENCY_CONFLICT`. Otherwise load the referenced order and construct its initial representation using original timestamps, ID, owner, sale, quantity and price, `PENDING_PAYMENT` and `resolvedAt: null`. A missing order is an integrity fault. Do this before checking today's sale or stock.
3. For a new attempt, check sale existence and window. If the customer's earlier hold is due, invoke the separate expiration transaction. This frees the unique slot even if the new attempt subsequently fails. Limit retries to the request budget.
4. Within the creation transaction, recheck the binding, immutable sale and combined pending-or-confirmed entitlement. Sample UTC immediately before the guarded reservation and evaluate the window first. Reject an existing confirmation or live hold. On a newly due hold, abort, clean up separately and start again.
5. Match inventory by product ID, sale ID and `available >= 1`. Atomically increment available by −1 and reserved by +1. Do not upsert. Zero matches with a present, empty bucket means `SOLD_OUT`. Missing bucket or impossible counters mean an integrity fault. This predicate arbitrates the last unit even across API processes.
6. Insert the pending order using the sampled time and a deadline exactly ten minutes later. Copy the sale price. Insert RESERVE and the unique binding. Commit all four mutations together. A losing unique insert rolls back the debit. Before emitting a business rejection after a race, check for a winning scoped key again.
7. After a known commit, attempt a bounded enqueue. Send 201 even when Redis is down. A crash before either action is recoverable by scanning pending rows and replaying the key. No intermediate processing record can remain stuck.

## Confirm, cancel and expire

```mermaid
sequenceDiagram
    participant U as Owner
    participant S as Order transition service
    participant M as MongoDB
    participant W as Expiration worker
    par Owner action
        U->>S: Confirm or cancel
    and Deadline delivery
        W->>S: Expire order ID
    end
    S->>M: Per attempt read order and apply time guard
    alt Pending transition won
        S->>M: Update order and one reserved unit
        S->>M: Append one movement and commit
        M-->>S: Durable outcome
    else Conflict or terminal order
        S->>M: Re-read committed state after abort
        M-->>S: Apply terminal decision table
    end
    S-->>U: Current order or domain conflict
    S-->>W: Acknowledge or retry transient failure
```

Use one transition function with an internal expiration action. Scope owner reads and writes by `customerId`. A missing or foreign order returns 404 to a customer. A missing worker target is logged and acknowledged. For terminal rows use BR-016 without updates.

| Requested action | Additional predicate on pending order | Winning writes in one transaction |
|---|---|---|
| Simulated confirmation | `expiresAt > now` | Set CONFIRMED, reserved −1, sold +1, append CONFIRM |
| Owner cancellation | `expiresAt > now` | Set CANCELLED, reserved −1, available +1, append CANCEL |
| Expiration | `expiresAt <= now` | Set EXPIRED, reserved −1, available +1, append EXPIRE |

Sample time immediately before the order update. For a late owner action use the expiration branch, commit, then return `ORDER_EXPIRED`. Never query sale activity to confirm. For an early delivery leave the row pending for repair. Set `resolvedAt` to the decision time on each winning write. Use the order's sale to find its bucket, require `reserved >= 1` and abort on failure. A zero-match order update or conflict requires a fresh read outside the old snapshot. Never change inventory for a losing action.

## Queue and reconciliation

- Use queue `order-expiration` with payload containing only `orderId`, job ID `expire-<orderId>` and delay `max(0, expiresAt - now)`. A duplicate ID helps while retained. Removal permits another delivery. [BullMQ job IDs](https://docs.bullmq.io/guide/jobs/job-ids) and [delay semantics](https://docs.bullmq.io/guide/jobs/delayed) explain why database checks are essential.
- On startup and every 30 seconds, run a non-overlapping MongoDB-driven pass independent of Redis scheduling. Page 100 pending orders at a time ordered by deadline and ID using a seek cursor. Process overdue rows directly through the same service first. For future rows ensure a delayed job exists. Cap Redis wait time and skip the enqueue phase during an outage. A fresh pass restarts at the earliest deadline.
- Process ended-sale returns independently in pages by end time and ID. Continue past individual faults, record IDs and retry on the next pass. Keep scans running if the queue connection fails at startup. A delayed queue delivery can race the sweep safely.
- For transient worker errors allow five attempts with exponential backoff starting at one second. Retain the latest 100 failed jobs for inspection, log the final error and alert on growing oldest-overdue age. Investigate persistent invariant failures before retrying. Retry or remove a failed job before re-adding its ID. The direct sweep still handles due rows.
- A crash after commit but before acknowledgment leads to a terminal no-op. A crash before commit leaves pending work. Rebuilding from orders avoids a second durable work ledger for a single event. The 30-second interval is a scheduling target, never a guarantee of physical release by that time.

## Session flow

The [implemented authentication design](AUTHENTICATION.md) uses a 15-minute access JWT and an opaque refresh cookie. The family ID is stable for the absolute seven-day session. A transaction consumes one digest, advances the family's current token pointer and inserts a successor with the same deadline. Presenting a consumed credential commits family revocation before the service reports 401. A failed insert rolls back the full rotation.

Protected routes verify the JWT and load the active family and current user role from MongoDB. Clients serialize refresh calls. Logout revokes one family and logout-all revokes the authenticated account's live families.
