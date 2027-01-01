# Inventory management · Phases 05–06

MongoDB owns stock and the audit trail. The [inventory module](../backend/src/modules/inventory) shares the API's Mongoose connection and uses typed driver collections for conditional updates, sessions, aggregation and cursor reads. Redis only participates in existing authentication rate limits. See [database definitions](DATABASE.md#inventory), [business rules](BUSINESS_RULES.md) and [OpenAPI](API.md).

## Balances and initialization

Every product needs one GENERAL bucket in `inventory`. An explicit null saleId denotes general stock. A non-null saleId identifies a FLASH_SALE bucket. A unique productId and saleId pair prevents duplicate initialization. A partial unique saleId index also prevents assigning one sale to two products. Product creation and product seeding share this path.

```mermaid
sequenceDiagram
    participant A as Product service
    participant M as MongoDB
    A->>M: Start transaction and insert validated product
    alt Product accepted
        A->>M: Insert zero general bucket in same session
        alt Bucket accepted
            A->>M: Commit both writes
            M-->>A: Created
        else Inventory error
            A->>M: Abort both writes
        end
    else Product error
        A->>M: Abort transaction
    end
```

All counters and revisions are integers from 0 through 2,147,483,647. General reserved and sold stay zero. Zero initialization has revision 0 and no movement because it changes no units. Never infer an opening balance from a price, product state or missing data.

- Within a bucket, `available + reserved + sold = additions − removals + incoming transfers − outgoing transfers`.
- Across all buckets of one product, `sum(available + reserved + sold) = sum(signed ADJUST units)`. Product supply also fits int32. Adding the same equation across products gives global supply. Transfers cancel and sold units remain accounted for.
- One successful mutation advances its bucket revision by one and inserts a row into `inventoryMovements`. Reconstruct by revision from zero. Never edit history. Record a correction as a new justified adjustment after investigating the discrepancy.

## Adjustments and concurrency

```mermaid
flowchart TD
    A[Validate ADMIN session, key and payload] --> B[Start snapshot transaction]
    B --> C{Receipt exists?}
    C -->|Yes| D[Compare and replay or reject]
    C -->|No| E[Increment active product revision]
    E --> F[Check product capacity on addition]
    F --> G[Conditionally increment general stock and revision]
    G --> H[Insert movement and key digest]
    H --> I[Majority commit]
    I --> J[Return original movement]
    E -->|Guard failed| K[Abort]
    F -->|Overflow| K
    G -->|Insufficient units or invalid bucket| K
    H -->|Write failure| K
```

1. Authenticate and authorize before disclosing inventory. Validate the path, query, key and exact body. Convert STOCK_OUT to negative units. Derive the actor, timestamps, references, revision and both balances on the server.
2. For a new adjustment, increment the ACTIVE product's revision in the transaction. This real write conflicts with concurrent archive and prevents a stale active read from authorizing a later adjustment. If archive wins, reject with PRODUCT_ARCHIVED. If adjustment wins, archive preserves the new balance. Edits may need a reload. Product edit time and author stay unchanged.
3. Check total supply across buckets for additions. Use `findOneAndUpdate` with product, general bucket, available bounds, zero reserved and sold, and remaining revision capacity. Apply `$inc` and set updatedAt. Classify a missed predicate using the same snapshot. Only a genuine shortage yields INSUFFICIENT_STOCK.
4. Compute both balances from the returned preimage and deltas. Insert the movement before commit. Server validators check arithmetic. The API exposes a projected movement and provides no history edits or deletes.

`adjustStock` owns the transaction. Composing services can instead use `prepareAdjustment(...).apply(session)` and its `recover()` lookup. The caller owns commit, rollback and recovery in that case. All writes are sequential on one session. Keep HTTP, logging and external work outside retries. A per-router limit of four active adjustments protects the connection pool. Up to 256 additional requests wait in arrival order for at most 15 seconds. Excess work returns 503. MongoDB predicates and indexes remain necessary across instances.

## Replay and failure recovery

```mermaid
flowchart TD
    A[Look up admin, ADJUST and SHA-256 key digest] --> B{Committed movement?}
    B -->|Yes| C{Same product, signed units and trimmed reason?}
    C -->|Yes| D[Return original 201 movement]
    C -->|No| E[409 IDEMPOTENCY_CONFLICT]
    B -->|No| F[Attempt transaction]
    F -->|Success| G[201 with new movement]
    F -->|Duplicate key after abort| H[Bounded majority lookup]
    F -->|Commit still uncertain| H
    H -->|Found| C
    H -->|Unresolved| I[503 retry same request]
```

The adjustment row doubles as the successful binding. The unique partial index scopes it to one administrator and operation. Compare normalized product ID, signed units and case-sensitive trimmed reason across both POST forms. A different admin has independent keys. Keep successful keys indefinitely with history. This grows the index but prevents an old delivery from applying again. No raw key, key digest or credentials appear in the DTO. The original movement, including its old balance, survives later adjustments or archival. Every response has a new requestId.

Retry labeled transient failures with fresh reads and time, bounded by the [transaction policy](LLD.md#transaction-policy). Retry an unknown commit on the same transaction, then use a fresh majority read by binding or preallocated product ID. Resolve a duplicate binding outside the aborted transaction, with extra waits of 25, 75 and 200 ms if needed. A definite abort consumes no key. On timeout, UNAVAILABLE or OUTCOME_UNKNOWN, keep the same key and body. Never use a fresh key to settle an uncertain write. Investigate persistent 500 errors by request ID and reconciliation. For uncertain product creation check the SKU before repeating.

## HTTP reference

All paths below are relative to `/api/v1` and require an active ADMIN bearer session.

| Method | Path | Success |
|---|---|---|
| GET | /admin/inventory | 200 initialized general buckets with product name, SKU, status, counts and revision |
| GET | /admin/inventory/{productId} | 200 general bucket, including archived products |
| POST | /admin/inventory/{productId}/adjustments | 201 committed movement |
| GET | /admin/inventory/{productId}/movements | 200 product history |
| GET | /inventory | 200 buckets, optionally filtered by saleId |
| POST | /inventory/adjustments | 201 same operation using productId, signed units and reason |
| GET | /inventory/movements | 200 history across products or filtered by productId |

Use page 1–1000 and limit 1–100, default 1 and 20. Lists fetch one extra record for meta.hasNext. Page contents can shift between requests.

- Bucket filters include productId, status (ALL by default, ACTIVE or ARCHIVED), search (literal product or SKU prefix, including words), stock (OUT = 0, LOW = 1–5, IN > 0). Sort by id (default), available, updatedAt, name or sku, ascending by default. Use sortOrder=desc to reverse. ID breaks ties. A projected product lookup joins the catalog before paging. Broad joins and name sorts can scan many rows.
- History accepts type, saleId and inclusive ISO UTC from and to with a Z suffix. Sort newest first by createdAt and ID. For reconstruction use revision. See [index choices](DATABASE.md#inventorymovements).
- Public product list and detail add only `available` for stock. A single projected batch read per nonempty page reports true for positive general units, false for zero and null before backfill. Archived products stay hidden. This observation cannot authorize a purchase.

Send a fresh key per logical operation, 16–128 ASCII letters, digits, underscores or hyphens. Use a positive int32 quantity and a trimmed reason of 1–200 characters without control characters.

```http
POST /api/v1/admin/inventory/000000000000000000000003/adjustments
Content-Type: application/json
Idempotency-Key: warehouse-receipt-0001

{"type":"STOCK_IN","quantity":10,"reason":"Opening delivery"}
```

The first 201 has `Idempotency-Replayed: false`. An identical retry sets it to true.

```json
{
  "data": {
    "id": "000000000000000000000009",
    "inventoryId": "000000000000000000000005",
    "productId": "000000000000000000000003",
    "saleId": null,
    "orderId": null,
    "adminId": "00000000000000000000000a",
    "kind": "ADJUST",
    "units": 10,
    "type": "STOCK_IN",
    "quantity": 10,
    "reason": "Opening delivery",
    "revision": 1,
    "balanceBefore": {"available": 0, "reserved": 0, "sold": 0},
    "balanceAfter": {"available": 10, "reserved": 0, "sold": 0},
    "createdAt": "2027-01-01T10:00:00.000Z"
  },
  "requestId": "example-adjustment"
}
```

A separate removal uses a new key.

```json
{"type":"STOCK_OUT","quantity":5,"reason":"Damaged warehouse items"}
```

Invalid input returns 400. Authentication and role failures return 401 and 403. Missing product or bucket returns 404. Business conflicts return 409. See [error codes](API.md#errors).

## Backfill

Use PowerShell from the repository root with dependencies installed. Check [host configuration](DEVELOPMENT.md#environment) and the intended database before running a write. The API establishes validators and indexes on startup. It never automatically migrates or seeds existing products.

```powershell
Set-Location E:\quickkart\backend
npm.cmd run inventory:backfill -- --dry-run
```

Review scanned, missing, skipped, created, failed and failures. The preview is read-only. If the target and counts are correct, apply and verify.

```powershell
npm.cmd run inventory:backfill
npm.cmd run inventory:backfill -- --dry-run
npm.cmd run inventory:reconcile
```

The cursor reads 100 product IDs per batch, including archived products. Each missing bucket needs only a single majority insert. A competing initializer can win once. Repeated runs skip existing balances. If history survives without a bucket, ORPHAN_HISTORY requires investigation. Review up to 100 reported failures and rerun after addressing the cause. No automatic repair occurs.

## Development seed

Use an existing active ADMIN in development. Run product seeding first only if you want new catalog demos. Backfill older products before seeding inventory.

```powershell
$env:ADMIN_EMAIL = Read-Host 'Existing administrator email'
try {
    npm.cmd run seed:inventory
} finally {
    Remove-Item Env:ADMIN_EMAIL -ErrorAction SilentlyContinue
}
npm.cmd run inventory:reconcile
```

Only new demo products created by `npm.cmd run seed:products` carry the trusted marker. Phase 04 products lack provenance. Identify verified demo IDs via the admin catalog. For an older demo, replace the seed invocation above with the following, repeating the flag for each verified product.

```powershell
$demoId = Read-Host 'Verified legacy demo product ID'
npm.cmd run seed:inventory -- "--legacy-id=$demoId"
```

Unmarked records also need matching original SKU, name, brand, category and price. The command skips inactive or unrelated products. Target quantities repeat 0, 3, 12, 45 and 100. Zero stays untouched. Positive quantities use stable product keys and the normal adjustment transaction guarded by revision zero and zero available. A later depletion never triggers replenishment. Check inserted, skipped and failed counts. No administrator is created.

## Reconciliation

Run `npm.cmd run inventory:reconcile` from backend. The read-only command streams products, buckets and movements in one snapshot, in batches of 100. It checks missing and orphaned records, applies deltas by contiguous revision from zero, compares before and after values and validates counters, references and per-product supply. A server-side grouping detects duplicate references and can spill to disk. Global stored and adjusted totals are exact integers serialized as strings. Report counts include all findings, with up to 100 details for investigation.

| Exit | Action |
|---|---|
| 0 | Snapshot reconciled |
| 1 | Incomplete verification. Check the replica set and configuration, then retry. A stale or unavailable snapshot retries twice before giving up |
| 2 | Investigate discrepancies by productId, inventoryId and revision. Preserve evidence, pause affected writes and review the ledger before any manual intervention |

A snapshot excludes later commits. Large scans can outlive snapshot history. Repeat after recovery. Never delete movements or reset counters to silence an alert.

## Postman workflow

1. Import the [collection](postman/QuickKart.postman_collection.json) and [local environment](postman/QuickKart.local.postman_environment.json). Use a disposable local database, an existing admin, fresh customer email and password, baseUrl, trusted origin and the cookie jar. Keep credentials and tokens local. Allow the login limits to reset between runs.
2. Run folders 01–05 in the [product sequence](PRODUCTS.md#manual-verification). Then run 06 — Inventory Management with adjustmentQuantity set to 10. It logs in, creates an isolated product, captures inventoryProductId and inventoryId and checks zero stock.
3. The addition saves adjustmentKey. Removal uses another key. Replay the original addition unchanged. Check the same movement ID and original balance 10, current balance 5, two movements, LOW and public availability. The folder logs out.
4. Run 07 — Inventory Negative Tests using those saved variables. Expect a changed payload to conflict, insufficient stock to fail, invalid quantities to return 400 and the balance to remain 5. Check anonymous denial and separate customer denials for adjustment and history. The runner logs out and leaves the test product and its history intact. Start a new sequence with a new product for another run.

## Internal reservation operations and limits

```mermaid
stateDiagram-v2
    [*] --> Available
    Available --> Reserved: RESERVE
    Reserved --> Available: CANCEL or EXPIRE
    Reserved --> Sold: CONFIRM
    Sold --> [*]
```

`applyReservation(db, session, kind, input)` requires a caller-owned active transaction, positive quantity and product, sale and order IDs. A reserve debits available and credits reserved. Release and confirmation require one open RESERVE for the same order, sale, product, bucket and quantity. Only one terminal movement may consume it. An aggregate reserved count alone proves no ownership.

[Flash sales](FLASH_SALES.md) use paired ALLOCATE and RETURN movements. Each leg has a transferId, peerInventoryId and transferSaleId. The bucket's own saleId stays null on the general side. Signed units are negative at source and positive at destination. The administrator owns allocation and cancellation. Automatic returns use a null adminId. Both types can filter movement history.

Reconciliation walks transfer pairs in ID order, verifies opposite deltas and matching references, and checks every allocation against available, reserved, sold and cumulative returns. Only ADJUST changes external supply. A pending settlement is reported separately from corruption. A late release clears finalizedAt in the same transaction and the next pass returns available units.

Phase 07 must supply authoritative order identity, one-unit policy, ownership, window, deadline and guarded order transition in the same transaction. These primitives have no HTTP routes. Checkout and order workers remain planned. See [verification results](TESTING.md#inventory-checks).
