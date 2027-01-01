# MongoDB data design

Use a replica set, including a single voting member for local development. Create collections, validators and indexes before accepting traffic. Verify index definitions at startup. The [write protocols](LLD.md) depend on these constraints.

## Conventions

- Names below are collection and persisted field names. Every collection has a required BSON ObjectId `_id` generated on insert, its unique primary index and a required BSON Date `createdAt` set from server UTC time. No other implicit fields or indexes are assumed. Disable the Mongoose version key unless explicitly needed.
- `id` means ObjectId, `date` means BSON Date, `int` means BSON int32 and `text` means a bounded string. Prices are positive int32 paise. Quantities and versions must fit int32. Reject overflow before writes and enforce resulting types and ranges with collection validators. Use an exact wider integer for aggregates.
- All listed fields are required. `?` means required but nullable with default null. `=` specifies another default. Otherwise supply a value on creation. Require trimmed nonempty text, reject unknown write fields and validate cross-document references in the service transaction. No cascading deletes.
- Examples use JSON with ObjectIds as hex strings and Dates as UTC strings for readability. They illustrate one reservation. Each named index below is additional to `_id`. Keys ascend unless marked `-1`. Both refresh sessions and their token histories use TTL cleanup. Phase 03 enforces auth field validation in Zod and Mongoose and builds the declared indexes before listening. Phases 04–05 add products, inventory and inventoryMovements. Phase 06 adds flashSales. Orders and their separate idempotencyRecords remain planned.

```mermaid
erDiagram
    USERS ||--o{ REFRESH_SESSIONS : opens
    REFRESH_SESSIONS ||--|{ REFRESH_TOKENS : contains
    USERS ||--o{ ORDERS : places
    USERS ||--o{ IDEMPOTENCY_RECORDS : owns
    USERS |o--o{ INVENTORY_MOVEMENTS : administers
    PRODUCTS ||--o{ FLASH_SALES : offers
    USERS ||--o{ PRODUCTS : manages
    PRODUCTS ||--|{ INVENTORY : holds
    INVENTORY ||--o{ INVENTORY_MOVEMENTS : records
    PRODUCTS ||--o{ INVENTORY_MOVEMENTS : audits
    FLASH_SALES |o--|| INVENTORY : allocates
    FLASH_SALES ||--o{ ORDERS : accepts
    FLASH_SALES |o--o{ INVENTORY_MOVEMENTS : affects
    ORDERS ||--|| IDEMPOTENCY_RECORDS : binds
    ORDERS |o--|{ INVENTORY_MOVEMENTS : changes
```

## users

| Field | Type and constraints |
|---|---|
| name | text, trimmed, 1–100 |
| email | text, trimmed lowercase valid email, max 254 |
| passwordHash | text, encoded salted Argon2id hash, max 512, excluded by default and removed from document serialization |
| role | text, CUSTOMER or ADMIN, default CUSTOMER |
| status | text, ACTIVE or DISABLED, default ACTIVE |
| passwordChangedAt | date = creation time initially, advances on administrator password reset |
| updatedAt | date = creation time, maintained by Mongoose on edits |

Unique `{email:1}` enforces normalized identity during concurrent registration. A collision maps to EMAIL_TAKEN. Public profiles expose only id, name, email and current role. An [operator reset](AUTHENTICATION.md#reset-an-administrator-password) guards by email and ADMIN role. The hash change and revocations commit together.

```json
[
  {"_id":"000000000000000000000001","name":"Test Buyer","email":"buyer@example.test","passwordHash":"<redacted>","role":"CUSTOMER","status":"ACTIVE","passwordChangedAt":"2026-12-01T08:00:00Z","createdAt":"2026-12-01T08:00:00Z","updatedAt":"2026-12-01T08:00:00Z"},
  {"_id":"00000000000000000000000a","name":"Test Operator","email":"admin@example.test","passwordHash":"<redacted>","role":"ADMIN","status":"ACTIVE","passwordChangedAt":"2026-12-01T08:00:00Z","createdAt":"2026-12-01T08:00:00Z","updatedAt":"2026-12-01T08:00:00Z"}
]
```

## refreshSessions

| Field | Type and constraints |
|---|---|
| userId | id → users |
| currentTokenId | id → refreshTokens, advanced conditionally with each rotation |
| passwordChangedAt | immutable date copied at credential verification for new families. Older rows can omit it. No backfill or new index is needed |
| expiresAt | immutable date = login time plus configured lifetime, default seven days |
| revokedAt | date?, first revocation time |
| revocationReason | text?, REUSE, LOGOUT, LOGOUT_ALL or PASSWORD_RESET when revoked |

Each login creates one family. Its `_id` is both the family identifier and the access token's `sid`. The primary index serves session checks and rotation. `{userId:1,revokedAt:1}` locates unrevoked sessions for logout-all. TTL `{expiresAt:1}` with `expireAfterSeconds:0` eventually removes expired families. Always check expiration and revocation explicitly.

```json
{"_id":"000000000000000000000002","createdAt":"2026-12-01T08:01:00Z","userId":"000000000000000000000001","currentTokenId":"00000000000000000000000d","expiresAt":"2026-12-08T08:01:00Z","revokedAt":null,"revocationReason":null}
```

## refreshTokens

| Field | Type and constraints |
|---|---|
| familyId | id → refreshSessions |
| digest | text, 64 lowercase hex characters from SHA-256 of the 43-character opaque cookie, excluded by default |
| expiresAt | immutable date copied from the family |
| rotatedAt | date?, set once on consumption |
| replacedBy | id? → successor refreshTokens row, set with rotatedAt |

Unique `{digest:1}` supports lookup and prevents duplicate token storage. `{familyId:1,createdAt:1}` locates family history. TTL `{expiresAt:1}` with `expireAfterSeconds:0` retains consumed digests until the original deadline. Cleanup may remove related rows in either order. A missing or expired family cannot authorize a request. No raw refresh credential or access JWT is persisted.

```json
{"_id":"00000000000000000000000d","familyId":"000000000000000000000002","createdAt":"2026-12-01T08:01:00Z","digest":"<redacted>","expiresAt":"2026-12-08T08:01:00Z","rotatedAt":null,"replacedBy":null}
```

See [session rotation](AUTHENTICATION.md) for the transaction and replay behavior.

## products

Products own catalog metadata. Optional server-only Boolean `demoSeed` identifies newly seeded fixtures. A general adjustment increments product revision to serialize with archival, preserving the edit author and time. See [HTTP fields and examples](PRODUCTS.md).

| Fields | Type and constraints |
|---|---|
| sku | immutable trimmed uppercase ASCII letters, digits and hyphens, 1–40 |
| slug | immutable URL label generated from the initial name and full ObjectId |
| name, nameKey | trimmed name 1–120 and NFC lowercase sort key |
| category, brand | text?, 1–80 when supplied |
| categoryKey, brandKey | text?, corresponding NFC lowercase labels |
| description | plain text?, 1–4000 when supplied |
| searchKeys | distinct normalized full names, SKUs, brands, categories and their whitespace-delimited words |
| priceMinor, currency | positive int32 paise, immutable currency INR |
| images | up to eight distinct normalized HTTPS URL strings, each at most 2048, default empty array |
| status, archivedAt | ACTIVE and null, or ARCHIVED and a date |
| createdBy, updatedBy | admin ObjectIds → users, original creator immutable |
| createdAt, updatedAt | server UTC dates |
| revision | int = 0, nonnegative, increment on edit, archive, restore, general adjustment and sale creation |

All keys ascend. Status equality works across both visibility states and replaces the proposed archivedAt prefix, which would range over many timestamps for archived results.

| Index in key order | Purpose |
|---|---|
| unique sku | concurrent creation and permanent SKU ownership |
| unique slug | collision protection for stable labels |
| status, nameKey, _id | default catalog order and literal name prefix |
| status, priceMinor, _id | price ranges and price order |
| status, createdAt, _id | chronological order |
| status, categoryKey, nameKey, _id | exact category in default order |
| status, brandKey, nameKey, _id | exact brand in default order |
| status, searchKeys | multikey prefix lookup for search |

The primary key covers single-product writes and lookups. Reverse scans can serve descending ties. Combined filters, search and admin ALL pages may need additional filtering or a blocking sort. Measure before adding combinations.

**Migration.** Phase 03 shipped no products collection. On first startup the API creates it with the validator in [product.model.ts](../backend/src/modules/products/product.model.ts), checks validation settings and awaits all index builds. MongoDB checks integer bounds, lifecycle pairs and required fields on writes. Zod also validates text, normalized URLs and immutable input rules. If a prototype collection exists, stop traffic, back it up, review existing records, resolve duplicate normalized SKUs, populate audit IDs and derived keys, and apply the same validator with `collMod` at strict/error settings before starting. Check `db.products.getIndexes()` and resolve conflicting definitions explicitly. Startup never drops data or indexes.

```json
{"_id":"000000000000000000000003","sku":"MUG-1","slug":"travel-mug-000000000000000000000003","name":"Travel mug","nameKey":"travel mug","brand":null,"brandKey":null,"category":null,"categoryKey":null,"description":null,"images":[],"searchKeys":["travel mug","travel","mug","mug-1"],"priceMinor":15000,"currency":"INR","status":"ACTIVE","archivedAt":null,"revision":1,"createdBy":"00000000000000000000000a","updatedBy":"00000000000000000000000a","createdAt":"2026-12-01T08:02:00Z","updatedAt":"2026-12-01T08:10:00Z"}
```

New product inserts create general inventory transactionally. Use [backfill](INVENTORY.md) for previously created products. Future availability filters will join sales and inventory before paging.

## flashSales

Server-side [validators and indexes](../backend/src/modules/flash-sales/flash-sale.model.ts) enforce the sale document shape and numeric, temporal and cancellation constraints. The service derives status using the [lifecycle rules](FLASH_SALES.md).

| Fields | Representation |
|---|---|
| productId, inventoryId | Product and dedicated sale bucket IDs |
| name, description | Trimmed name up to 120 characters and nullable description up to 1000 |
| originalPriceMinor, priceMinor, currency | Positive int32 paise, discounted price below immutable product snapshot, INR |
| allocation, returned | Positive int32 original quantity and cumulative nonnegative returns capped at allocation |
| startsAt, endsAt | UTC dates, start after creation within 180 days, duration up to 30 days |
| createdAt, updatedAt, createdBy, revision | Server dates, administrator ID and int32 version starting at zero |
| activatedAt, finalizedAt | Nullable activation observation and completion of the latest available return |
| cancelledAt, cancelledBy, cancelReason | Nullable group. Cancellation precedes start and fully restores allocation |
| createKey, cancelKey, seedId | Private creation digest, nullable cancellation digest and optional development slot |

| Index | Query or constraint |
|---|---|
| Unique createdBy + createKey | Creation replay |
| Partial unique cancelledBy + cancelKey | Cancellation replay for string digests |
| Partial unique seedId | One creation per named development slot across administrators |
| productId + cancelledAt + endsAt + startsAt | Non-cancelled overlap and product dependency checks |
| startsAt + _id | Stable public listing |
| Partial startsAt + _id | Activation backlog with null activatedAt, cancelledAt and finalizedAt |
| Partial endsAt + _id | Settlement backlog with null cancelledAt and finalizedAt |

The shared product write handles interval exclusion. A unique product index would prohibit adjacent and historical sales. Partial indexes reduce work as settled history grows. Broad admin sorts can require an in-memory sort.

**Migration.** Startup accepts the exact strict Phase 05 movement validator and extends it via `collMod` without rewriting documents. The database user needs that permission for this upgrade. Unexpected validators or conflicting indexes require operator review. Upgrade API writers together. The old server expects the original validator. Back up data before deployment. Never remove committed transfer history to permit a downgrade.

Simplified sale configuration for the worked example follows. Audit, binding and lifecycle fields are omitted.

```json
{"_id":"000000000000000000000004","createdAt":"2026-12-01T08:10:00Z","productId":"000000000000000000000003","startsAt":"2026-12-01T09:00:00Z","endsAt":"2026-12-01T09:05:00Z","priceMinor":9900,"allocation":10}
```

## inventory

| Fields | Type and constraints |
|---|---|
| productId | id → products |
| saleId | id? → flashSales for this product. Explicit null for general stock |
| available, reserved, sold | int each = 0, nonnegative. General reserved and sold must equal zero. Sum ≤ 2,147,483,647 |
| revision, updatedAt | int = 0, nonnegative, date of latest change or initialization |

Unique `{productId:1,saleId:1}` gives one general bucket per product and one bucket per product-sale pair. Use both fields for the hot conditional write. Require a matching sale's product in the service. A partial unique `{saleId:1}` restricted to ObjectId values also prevents attaching a sale to a second product. Keep empty buckets for audit. Partial `{available:1,_id:1}` for `saleId:null` supports low and empty general stock. Bucket type is derived from saleId. The [validators](../backend/src/modules/inventory/inventory.model.ts) enforce strict fields, integer caps, general-bucket constraints and movement arithmetic. On a validator or index conflict, inspect definitions and existing data before a reviewed migration. Startup never rebuilds history.

The next example illustrates an allocation and a future hold. It omits revision and update time for readability.

```json
[
  {"_id":"000000000000000000000005","createdAt":"2026-12-01T08:02:00Z","productId":"000000000000000000000003","saleId":null,"available":2,"reserved":0,"sold":0},
  {"_id":"000000000000000000000006","createdAt":"2026-12-01T08:10:00Z","productId":"000000000000000000000003","saleId":"000000000000000000000004","available":9,"reserved":1,"sold":0}
]
```

## orders

| Fields | Type and constraints |
|---|---|
| customerId, saleId | id → users (CUSTOMER), id → flashSales respectively |
| quantity | int = 1, fixed |
| priceMinor | int, positive frozen sale price |
| status | text = PENDING_PAYMENT, otherwise CONFIRMED, CANCELLED or EXPIRED |
| expiresAt | date = createdAt + 600,000 ms, immutable |
| resolvedAt | date?, null exactly while pending. For confirmation or cancellation before expiresAt, for expiration at or after expiresAt |

The product is reachable through the immutable sale. No persisted payment record is needed for a simulated confirmation.

| Index | Purpose |
|---|---|
| Unique `{customerId:1,saleId:1}` with `partialFilterExpression: {status: {$in: ["PENDING_PAYMENT","CONFIRMED"]}}` | Enforces one combined entitlement. Cancelled and expired rows leave this index. Include the status filter on eligibility reads. |
| `{status:1,expiresAt:1,_id:1}` | Page pending deadlines for repair and expiration |
| `{customerId:1,createdAt:-1,_id:-1}` | Customer history with deterministic ties |
| `{createdAt:-1,_id:-1}` | Latest admin orders |
| `{saleId:1,status:1}` | Per-sale audit and status counts |

```json
{"_id":"000000000000000000000007","createdAt":"2026-12-01T09:01:00Z","customerId":"000000000000000000000001","saleId":"000000000000000000000004","quantity":1,"priceMinor":9900,"status":"PENDING_PAYMENT","expiresAt":"2026-12-01T09:11:00Z","resolvedAt":null}
```

## idempotencyRecords

| Fields | Type and constraints |
|---|---|
| customerId | id → users, same as order owner |
| operation | text = CREATE_ORDER, only allowed value |
| key | text, 16–128 ASCII letters, digits, underscore or hyphen, case-sensitive |
| fingerprint | text, canonical `v1/<lowercase saleId>/1` for the validated body |
| orderId | id → orders, same sale and owner |

Unique `{customerId:1,operation:1,key:1}` serializes competing submissions. Unique `{orderId:1}` enforces one binding per order. Reconstruct 201 from immutable order fields with initial status and null resolution. No mutable catalog data is included. Never expire these records independently of orders.

```json
{"_id":"000000000000000000000008","createdAt":"2026-12-01T09:01:00Z","customerId":"000000000000000000000001","operation":"CREATE_ORDER","key":"mug-launch-000001","fingerprint":"v1/000000000000000000000004/1","orderId":"000000000000000000000007"}
```

## inventoryMovements

Every counter mutation inserts one immutable row per affected bucket in the same transaction. Revision zero is an empty baseline. The first mutation uses revision one.

| Fields | Type and constraints |
|---|---|
| inventoryId, productId, saleId | id → inventory, id → products, id? → flashSales |
| revision | Positive int, unique within the bucket |
| balanceBefore, balanceAfter | Each contains available, reserved and sold as nonnegative ints |
| kind, units | ADJUST, ALLOCATE and RETURN have signed nonzero units. Internal RESERVE, CONFIRM, CANCEL and EXPIRE use positive units |
| adminId, reason, keyHash | ADJUST requires ADMIN id, 1–200 characters and 64 lowercase SHA-256 hex characters. Allocation and cancellation transfers carry adminId only. System events have null actor |
| orderId | Null for adjustments and transfers. Reservation events require this reference and a sale id |
| transferId, transferSaleId, peerInventoryId | Present only on both transfer legs. Correlation ID, sale ID and opposite bucket ID |

Use `{productId:1,createdAt:-1,_id:-1}` for newest-first history and unique `{inventoryId:1,revision:1}` for replay in causal order. A unique partial `{adminId:1,kind:1,keyHash:1}` on ADJUST binds successes indefinitely. A unique `{orderId:1,kind:1}` for ObjectId order references prevents duplicate holds or repeated actions. A second unique `{orderId:1}` restricted to terminal kinds prevents competing outcomes. No TTL. Indexes add write cost. Additional cross-product sort and filter indexes await measurements.

See the [stock decision table](BUSINESS_RULES.md). Each transfer has one negative source and one positive destination. Partial unique transferId + inventoryId prevents duplicate legs per bucket and supports paired audit scans. Partial unique transferSaleId + kind + inventoryId for ALLOCATE prevents repeated allocation. The simplified illustration below shows only the positive allocation leg. It omits revision, bucket references, balances and key digest.

```json
[
  {"_id":"000000000000000000000009","createdAt":"2026-12-01T08:04:00Z","productId":"000000000000000000000003","saleId":null,"adminId":"00000000000000000000000a","orderId":null,"kind":"ADJUST","units":12,"reason":"Opening delivery"},
  {"_id":"00000000000000000000000b","createdAt":"2026-12-01T08:10:00Z","productId":"000000000000000000000003","saleId":"000000000000000000000004","adminId":"00000000000000000000000a","orderId":null,"kind":"ALLOCATE","units":10,"reason":null},
  {"_id":"00000000000000000000000c","createdAt":"2026-12-01T09:01:00Z","productId":"000000000000000000000003","saleId":"000000000000000000000004","adminId":null,"orderId":"000000000000000000000007","kind":"RESERVE","units":1,"reason":null}
]
```

## Conservation and retention

For each sale, `allocation = available + reserved + sold + returned`. Count only the positive general RETURN legs for that sale in returned. For each product, `general.available + sum(sale.available + sale.reserved + sale.sold) = sum(ADJUST.units)`. In the example, 12 supplied equals 2 general plus 9 available and 1 reserved. After the sale ends, returning 9 leaves 11 general and 1 reserved. Expiring that order and returning the last unit brings general back to 12. Confirmation instead leaves 11 general and 1 sold.

Check these equations in a single consistent snapshot. Reject an adjustment that would make total product supply exceed int32 capacity, leaving room for all returns. Serialize adjustments and transfers on the general bucket. Reconcile movements against counters and orders before any manual correction.

No outbox collection is needed for the single reconstructible event. A committed pending order stores the work and deadline. A scanner can rediscover both future and overdue work. Revisit an outbox for external effects that cannot be reconstructed. Never TTL-delete orders, stock or movements to release reservations.

Index design references [MongoDB partial indexes](https://www.mongodb.com/docs/manual/core/index-partial/) and [TTL behavior](https://www.mongodb.com/docs/manual/core/index-ttl/).
