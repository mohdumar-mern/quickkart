# MongoDB data design

Use a replica set, including a single voting member for local development. Create collections, validators and indexes before accepting traffic. Verify index definitions at startup. The [write protocols](LLD.md) depend on these constraints.

## Conventions

- Names below are collection and persisted field names. Every collection has a required BSON ObjectId `_id` generated on insert, its unique primary index and a required BSON Date `createdAt` set from server UTC time. No other implicit fields or indexes are assumed. Disable the Mongoose version key unless explicitly needed.
- `id` means ObjectId, `date` means BSON Date, `int` means BSON int32 and `text` means a bounded string. Prices are positive int32 paise. Quantities and versions must fit int32. Reject overflow before writes and enforce resulting types and ranges with collection validators. Use an exact wider integer for aggregates.
- All listed fields are required. `?` means required but nullable with default null. `=` specifies another default. Otherwise supply a value on creation. Require trimmed nonempty text, reject unknown write fields and validate cross-document references in the service transaction. No cascading deletes.
- Examples use JSON with ObjectIds as hex strings and Dates as UTC strings for readability. They illustrate one reservation. Each named index below is additional to `_id`. Keys ascend unless marked `-1`. Only refresh sessions have TTL cleanup.

```mermaid
erDiagram
    USERS ||--o{ REFRESH_SESSIONS : opens
    USERS ||--o{ ORDERS : places
    USERS ||--o{ IDEMPOTENCY_RECORDS : owns
    USERS |o--o{ INVENTORY_MOVEMENTS : administers
    PRODUCTS ||--o{ FLASH_SALES : offers
    PRODUCTS ||--|{ INVENTORY : holds
    PRODUCTS ||--o{ INVENTORY_MOVEMENTS : audits
    FLASH_SALES |o--|| INVENTORY : allocates
    FLASH_SALES ||--o{ ORDERS : accepts
    FLASH_SALES |o--o{ INVENTORY_MOVEMENTS : affects
    ORDERS ||--|| IDEMPOTENCY_RECORDS : binds
    ORDERS |o--|{ INVENTORY_MOVEMENTS : changes
```

## users

| Fields | Type and constraints |
|---|---|
| email | text, lowercase trimmed valid email, max 254 |
| passwordHash | text, encoded salted Argon2id hash, max 512, never returned |
| role | text, CUSTOMER or ADMIN, default CUSTOMER |

Unique `{email:1}` enforces normalized identity and serves login. No role index needed for lookup by ID.

```json
[
  {"_id":"000000000000000000000001","createdAt":"2026-12-01T08:00:00Z","email":"buyer@example.test","passwordHash":"<redacted>","role":"CUSTOMER"},
  {"_id":"00000000000000000000000a","createdAt":"2026-12-01T08:00:00Z","email":"admin@example.test","passwordHash":"<redacted>","role":"ADMIN"}
]
```

## refreshSessions

| Fields | Type and constraints |
|---|---|
| userId | id → users |
| version | int = 0, nonnegative, increments on each rotation |
| expiresAt | date = createdAt + 7 days, absolute session deadline |
| revokedAt | date?, set once at logout or reuse detection |

One document per login. Its ID is the JWT session claim `sid`. Verify signature and signed version against this row. Store no bearer credentials. The ID index serves rotation and revocation. TTL `{expiresAt:1}` with `expireAfterSeconds:0` cleans up old sessions. Always check the deadline explicitly. No extra compound uniqueness is needed because multiple devices are allowed.

```json
{"_id":"000000000000000000000002","createdAt":"2026-12-01T08:01:00Z","userId":"000000000000000000000001","version":0,"expiresAt":"2026-12-08T08:01:00Z","revokedAt":null}
```

## products

| Fields | Type and constraints |
|---|---|
| sku | text, immutable uppercase letters, digits or hyphens, 1–40 |
| name | text, 1–120 |
| nameKey | text = normalized lowercase name, recompute on name change |
| priceMinor | int, positive, INR |
| archivedAt | date?, irreversible in MVP |
| revision | int = 0, nonnegative, increment on edit, archive and sale creation |

Unique `{sku:1}` prevents SKU reuse, even after archive. `{archivedAt:1,nameKey:1,_id:1}` supports visible catalog ordering and escaped, anchored prefix search. Apply availability filtering before pagination via a sale and bucket join. Use the ID index for single-product writes.

```json
{"_id":"000000000000000000000003","createdAt":"2026-12-01T08:02:00Z","sku":"MUG-1","name":"Travel mug","nameKey":"travel mug","priceMinor":15000,"archivedAt":null,"revision":1}
```

## flashSales

| Fields | Type and constraints |
|---|---|
| productId | id → products, unarchived at allocation |
| startsAt, endsAt | date each, startsAt < endsAt and endsAt > creation time |
| priceMinor | int, positive and below current product price at creation |
| allocation | int, positive, immutable original quantity |

`{productId:1,endsAt:1}` finds future-ending sales for archival and availability. `{endsAt:1,_id:1}` supports a stable ended-sale sweep. `{startsAt:1,_id:1}` orders sale lists. State is derived. No unique product constraint because separate allocations may overlap.

```json
{"_id":"000000000000000000000004","createdAt":"2026-12-01T08:10:00Z","productId":"000000000000000000000003","startsAt":"2026-12-01T09:00:00Z","endsAt":"2026-12-01T09:05:00Z","priceMinor":9900,"allocation":10}
```

## inventory

| Fields | Type and constraints |
|---|---|
| productId | id → products |
| saleId | id? → flashSales for this product. Explicit null for general stock |
| available, reserved, sold | int each = 0, nonnegative. General reserved and sold must equal zero |

Unique `{productId:1,saleId:1}` gives one general bucket per product and one bucket per product-sale pair. Use both fields for the hot conditional write. Require a matching sale's product in the service. A partial unique `{saleId:1}` restricted to ObjectId values also prevents attaching a sale to a second product. Keep empty buckets for audit.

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

| Fields | Type and constraints |
|---|---|
| productId, saleId | id → products, id? → flashSales, sale absent only for ADJUST |
| orderId | id? → orders, required exactly for RESERVE, CONFIRM, CANCEL and EXPIRE |
| adminId | id? → users (ADMIN), required exactly for ADJUST and ALLOCATE |
| kind | text, one of the seven operations below |
| units | int, signed nonzero for ADJUST, positive for ALLOCATE and RETURN, exactly 1 for order events |
| reason | text?, 1–200 mandatory for ADJUST, null otherwise |

Each immutable row represents both sides of a transfer. Interpret `units` using the [stock decision table](BUSINESS_RULES.md). ALLOCATE and RETURN transfer between buckets, RESERVE moves available to reserved, CONFIRM moves reserved to sold, CANCEL and EXPIRE move reserved to available. ADJUST changes only general available.

`{productId:1,createdAt:-1,_id:-1}` supports audit history. Unique `{orderId:1,kind:1}` restricted to ObjectId order IDs prevents repeated events of the same type. The guarded order update excludes competing terminal kinds. `{saleId:1,kind:1}` supports reconciliation of allocations and returns. Multiple RETURN events are valid after late releases.

```json
[
  {"_id":"000000000000000000000009","createdAt":"2026-12-01T08:04:00Z","productId":"000000000000000000000003","saleId":null,"adminId":"00000000000000000000000a","orderId":null,"kind":"ADJUST","units":12,"reason":"Opening delivery"},
  {"_id":"00000000000000000000000b","createdAt":"2026-12-01T08:10:00Z","productId":"000000000000000000000003","saleId":"000000000000000000000004","adminId":"00000000000000000000000a","orderId":null,"kind":"ALLOCATE","units":10,"reason":null},
  {"_id":"00000000000000000000000c","createdAt":"2026-12-01T09:01:00Z","productId":"000000000000000000000003","saleId":"000000000000000000000004","adminId":null,"orderId":"000000000000000000000007","kind":"RESERVE","units":1,"reason":null}
]
```

## Conservation and retention

For each sale, `allocation = available + reserved + sold + sum(RETURN.units)`. For each product, `general.available + sum(sale.available + sale.reserved + sale.sold) = sum(ADJUST.units)`. In the example, 12 supplied equals 2 general plus 9 available and 1 reserved. After the sale ends, returning 9 leaves 11 general and 1 reserved. Expiring that order and returning the last unit brings general back to 12. Confirmation instead leaves 11 general and 1 sold.

Check these equations in a single consistent snapshot. Reject an adjustment that would make total product supply exceed int32 capacity, leaving room for all returns. Serialize adjustments and transfers on the general bucket. Reconcile movements against counters and orders before any manual correction.

No outbox collection is needed for the single reconstructible event. A committed pending order stores the work and deadline. A scanner can rediscover both future and overdue work. Revisit an outbox for external effects that cannot be reconstructed. Never TTL-delete orders, stock or movements to release reservations.

Index design references [MongoDB partial indexes](https://www.mongodb.com/docs/manual/core/index-partial/) and [TTL behavior](https://www.mongodb.com/docs/manual/core/index-ttl/).
