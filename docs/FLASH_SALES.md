# Flash sales · Phase 06

The [sale module](../backend/src/modules/flash-sales) implements one immutable promotion per campaign. An administrator allocates physical stock when scheduling. Public users can inspect offers. Checkout, payment, orders and reservation expiration workers belong to later phases.

## Lifecycle and time

Use UTC timestamps with seconds and a Z suffix. Fractional seconds are optional with one to three digits. The decision clock belongs to the server and is resampled on transaction retry. A new sale must start strictly in the future, within 180 days. End must follow start by at most 30 days. These limits bound advance commitments and campaign duration. A day is 86,400,000 ms.

```mermaid
stateDiagram-v2
    [*] --> SCHEDULED: Commit allocation
    SCHEDULED --> ACTIVE: Start reached
    ACTIVE --> ENDED: End reached
    SCHEDULED --> CANCELLED: Admin cancels before start
    CANCELLED --> [*]
    ENDED --> [*]
```

| Priority | Effective status | Can reserve | Settlement |
|---|---|---|---|
| cancelledAt exists | CANCELLED | No | Full return committed with cancellation |
| now < startsAt | SCHEDULED | No | OPEN |
| startsAt ≤ now < endsAt | ACTIVE | Only if available > 0 | OPEN |
| now ≥ endsAt | ENDED | No | PENDING until the return commits, then SETTLED |

The sale stores its schedule, optional activation observation, explicit cancellation and latest settlement timestamp. It has no mutable time-based status flag. A scan can miss an entire short window without changing the correct status. Sold-out sales remain ACTIVE until end. The public countdown can use serverTime but cannot authorize an order. Keep application hosts synchronized to UTC.

## Creation and overlap prevention

1. Authenticate the current ADMIN and validate exact Zod inputs. Start a transaction and look for a successful receipt. A replay precedes mutable checks, including the current clock.
2. For a new request, increment the ACTIVE product revision before searching other sales. Read the price from that guarded write. All attempts for that product now contend on one document. A competing transaction retries its reads after a write conflict.
3. Reject a non-cancelled campaign if `existing.startsAt < requested.endsAt && existing.endsAt > requested.startsAt`. Adjacent windows are valid. Every campaign requires its own available stock even when windows are disjoint.
4. Freeze the current product price in originalPriceMinor and require a positive lower sale price. Store integer INR paise. For display, floor 100 times the price difference divided by original price. No monetary calculations depend on the rounded percentage.
5. Insert the sale, its receipt digest and a zero inventory bucket. Transfer the allocation. Commit all writes together with majority write concern. Respond 201 only after a confirmed result.

```mermaid
flowchart LR
    G[General available] -->|ALLOCATE debit| T[One MongoDB transaction]
    T -->|ALLOCATE credit| S[Sale available]
    S -->|RETURN debit| R[One MongoDB transaction]
    R -->|RETURN credit| G
```

The caller supplies one active ClientSession throughout. Each transfer has a shared transferId and transferSaleId, the opposite bucket ID, matching product, actor and time, and two signed movements with independent bucket revisions and balances. The general side retains saleId null. The sale side uses the sale ID. Conditional increments guard the debit, int32 capacity and revisions. A rejected second leg rolls back the entire transaction. Only ADJUST changes product supply. See [ledger rules](INVENTORY.md) and [index definitions](DATABASE.md#flashsales).

## Cancellation and automatic returns

A scheduled sale can be cancelled with a reason. The sale revision, cancellation fields, full return and receipt commit together. At the start boundary a new cancellation conflicts. The successful earlier cancellation takes precedence even if a later scan runs.

The processor checks an ended sale in a fresh transaction. Verify the dedicated bucket and the equation below before transferring the current available balance. An automatic return uses a null administrator. Preserve both buckets and the complete history.

```text
allocation = available + reserved + sold + returned
```

A zero available balance still records finalizedAt. No zero-unit movement is created. The sale revision and finalizedAt predicate serialize competing processors. A later release clears finalizedAt in the release transaction. Another pass returns the newly available units. Confirmation converts reserved units into sold units with no additional transfer.

## Product coordination

Scheduled and active sales block archival and a change to priceMinor. Other product details can change. The sale keeps its original and discounted price snapshots. Archive also checks outstanding settlement after the end. Once the initial return commits, outstanding holds may outlive archival. Cancelled sales impose no further restriction. Restoring a product never restarts a promotion.

## Retries and recovery

Use one random Idempotency-Key per logical mutation, 16–128 ASCII letters, digits, hyphens or underscores. The creation and cancellation indexes independently bind each administrator and key digest. Compare all normalized creation fields, including product ID and UTC instants. Cancellation compares sale ID and trimmed reason. A changed payload returns 409 IDEMPOTENCY_CONFLICT. A different key after cancellation returns 409 FLASH_SALE_CANCELLED.

The immutable configuration reconstructs the initial scheduled receipt. Cancellation metadata reconstructs the cancellation receipt. Successful retries retain the original data even after start, expiry, cancellation or later price edits. The response has a fresh requestId and Idempotency-Replayed header. Use GET for live values. Retain successful bindings with history indefinitely. Aborted transactions bind nothing.

The [transaction policy](LLD.md#transaction-policy) retries transient conflicts with jitter, retries uncertain commits on their original transaction and performs majority lookup. Resolve duplicate key races after abort. Retry 503 or a lost response with the same body and key. Use the same timestamps. Never allocate again with a new key to resolve an unknown outcome.

## Processor and operator commands

The API scans on startup and waits ten seconds after each completed pass. One process runs one pass at a time. Each pass handles up to 50 pending expirations and 50 pending activations, with separate time and ID cursors so failed rows cannot block other work indefinitely. It also inspects a rotating page of 50 lifecycle records for inconsistencies. A failed transition remains discoverable. Restarting resets cursors and resumes from durable MongoDB state. The process checks shutdown between rows and drains the current operation before closing the database. No Redis delivery, timer per sale, separate container or BullMQ infrastructure is needed.

Run PowerShell from the project root with dependencies installed. Review [local configuration](DEVELOPMENT.md) and [schema migration](DATABASE.md#flashsales).

```powershell
Set-Location E:\quickkart
docker compose up -d --build --wait --wait-timeout 120
docker compose ps
Set-Location backend
npm.cmd run flash-sales:reconcile -- --dry-run
npm.cmd run flash-sales:reconcile
npm.cmd run inventory:reconcile
```

The dry run previews one batch. The next command processes due work and reports activate, settle, skip, resolved, failed, retryCount, failures and more. Repeat while more is true. A failure returns exit code 1. Inspect logged sale IDs and resolve invalid data before retrying. The API may advance a sale between preview and execution.

Inventory reconciliation independently verifies a read-only snapshot. It checks both transfer legs, references, revisions, the bucket per sale, outstanding balances and conservation. The report separates pendingSettlement from discrepancies. Exit 0 indicates a consistent snapshot, 1 incomplete verification and 2 detected discrepancies. Preserve evidence and investigate before considering corrections.

## Development fixtures

Use a development database with an existing active administrator and stocked, marked demo products from [product seeding](PRODUCTS.md#development-seed) and [inventory seeding](INVENTORY.md#development-seed). A Phase 04 product without a trusted marker is skipped even if its SKU resembles a demo. Use the direct admin API to schedule an intentional sale on such a product. The sale seeder never creates administrators, products or external stock.

Preview from backend in PowerShell.

```powershell
$env:ADMIN_EMAIL = Read-Host 'Existing development administrator email'
try {
    npm.cmd run seed:flash-sales -- --dry-run
    npm.cmd run seed:flash-sales -- --short --dry-run
} finally {
    Remove-Item Env:ADMIN_EMAIL -ErrorAction SilentlyContinue
}
```

When ready, select the desired mode. This example schedules the short demo.

```powershell
$env:ADMIN_EMAIL = Read-Host 'Existing development administrator email'
try {
    npm.cmd run seed:flash-sales -- --short
} finally {
    Remove-Item Env:ADMIN_EMAIL -ErrorAction SilentlyContinue
}
```

For regular demos use `npm.cmd run seed:flash-sales` in the same block. Three slots start approximately one, two and three hours ahead and last one hour each. The independent short slot starts in 30 seconds and ends 60 seconds later. Each uses two available units and a sale price of 80% of the product price rounded down to paise. Stable slot identifiers prevent reallocation even after expiry or cancellation. No eligible fixture yields skipped slots. Preview counts can change under concurrency.

## HTTP examples

All paths are relative to /api/v1. See [OpenAPI and error codes](API.md). Use the existing ADMIN bearer token for administrative requests. Replace the example dates with future UTC dates in range.

```http
POST /api/v1/admin/flash-sales
Content-Type: application/json
Idempotency-Key: promotion-create-0001
```

```json
{
  "productId": "000000000000000000000003",
  "name": "Weekend offer",
  "description": "Limited allocation",
  "salePriceMinor": 9900,
  "allocatedQuantity": 10,
  "startsAt": "2027-01-09T09:00:00.000Z",
  "endsAt": "2027-01-09T10:00:00.000Z"
}
```

The 201 receipt for this example follows.

```json
{
  "data": {
    "id": "000000000000000000000004",
    "productId": "000000000000000000000003",
    "inventoryId": "000000000000000000000006",
    "name": "Weekend offer",
    "description": "Limited allocation",
    "originalPriceMinor": 15000,
    "salePriceMinor": 9900,
    "currency": "INR",
    "allocatedQuantity": 10,
    "available": 10,
    "returned": 0,
    "startsAt": "2027-01-09T09:00:00.000Z",
    "endsAt": "2027-01-09T10:00:00.000Z",
    "createdAt": "2027-01-01T09:00:00.000Z",
    "createdBy": "00000000000000000000000a",
    "status": "SCHEDULED"
  },
  "requestId": "example-create"
}
```

Cancel with POST /admin/flash-sales/{id}/cancel and a new key. A successful response returns 200 with cancellation metadata and the returned quantity.

```json
{"reason":"Campaign postponed"}
```

| GET path | Visibility and filters |
|---|---|
| /flash-sales | SCHEDULED, ACTIVE and ENDED by default. Filter by status or productId. Sort by startsAt and ID using sortOrder asc or desc |
| /flash-sales/{id} | Public visible product, effective status, serverTime, discount and boolean available |
| /admin/flash-sales | Includes CANCELLED. Filter by status, productId and inclusive start bounds from and to. Sort by startsAt, endsAt or createdAt |
| /admin/flash-sales/{id} | Live counters, allocated and returned quantities, settlement, timestamps and audit actor IDs |

Public reads exclude cancelled campaigns and archived products. A single snapshot aggregation joins product data and a projected bucket per result. Page defaults to 1 and caps at 1000. Limit defaults to 20 and caps at 100. The original GET /sales and /sales/{id} contract uses state and raw available count. An ended offer is never eligible even when that count is positive. The original ADMIN POST /sales accepts productId, priceMinor, allocation, startsAt and endsAt with a key, using the default name Flash sale.

## Postman workflow

1. Import the [collection](postman/QuickKart.postman_collection.json) and [local environment](postman/QuickKart.local.postman_environment.json). Set the local admin and customer credentials privately. Use a fresh customer email for a full run. Complete folders 01–07 or use an existing customer and run folders 08–10 together with the cookie jar enabled.
2. Folder 08 logs in, creates a separate product priced at 12,900 paise, adds ten units and schedules three at 9,900 paise. It saves flashSaleProductId, flashSaleId, flashSalePriceMinor, flashSaleQuantity, flashSaleStart, flashSaleEnd and flashSaleIdempotencyKey. Replay uses the saved timestamps and key. Verify seven units remain.
3. Folder 09 verifies the upcoming projection, discount and active list. It runs before the start. Observe a real active window using the short demo separately.
4. Folder 10 verifies overlap and key conflicts, cancels with flashSaleCancelKey, replays cancellation, checks restoration to ten units and verifies public hiding. Invalid requests and customer access are rejected. Finish within the 15-minute lead time and access token lifetime. The isolated product, cancelled campaign and audit records remain for inspection. Use a disposable database for repeat runs and respect authentication limits.

## Future order contract and limits

Phase 07 must read the authoritative sale, check canReserve with server time and enforce one unit, customer eligibility and order identity inside its guarded transaction. Debit the exact sale bucket conditionally. Apply the matching reservation primitive in that same session. After the sale ends, individual order deadlines remain authoritative. Only the winning pending-order transition may release or confirm. A later release reopens settlement automatically. No order statistics are synthesized.

This MVP trades extra writes and permanent indexes for replay and auditability. The single-member development replica set cannot prove failover behavior. A backlog delays physical returns but never extends eligibility. Broad admin filters and offset pages can be expensive. See [observed test results](TESTING.md#flash-sale-checks).
