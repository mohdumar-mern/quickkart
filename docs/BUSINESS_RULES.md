# QuickKart business rules

These rules define the proposed MVP. The [service design](LLD.md) implements the decisions below. The [API contract](API.md) defines their wire representation.

## Inventory and price

| ID | Rule |
|---|---|
| BR-001 | From Phase 05, initialize one general bucket at zero for each product, including a backfill for Phase 04 products. Its available units are unallocated. Only signed, nonzero admin adjustments with a reason change total supply. A removal may use only general available units. |
| BR-002 | Creating a sale transfers its positive allocation from general available to a new sale bucket in one transaction. Sales for one product must have disjoint windows unless cancelled. Adjacent windows can reserve independent quantities. There is no general-stock checkout. |
| BR-003 | Every bucket holds nonnegative integers `available`, `reserved` and `sold`. General reserved and sold are always zero. For each product, sum of all three counters across all buckets equals cumulative signed adjustments. Never add the original allocation to this sum. |
| BR-004 | One pending order accounts for one reserved unit. One confirmed order accounts for one sold unit. Cancelled and expired orders account for neither. Each change to stock and its append-only movement commit together. |
| BR-005 | After a sale ends, a sweep transfers any available balance back to general stock. Late releases first replenish the original sale bucket. Subsequent sweeps collect them. Until collected, these units are unavailable for reallocation. |
| BR-006 | The server accepts only positive integer INR minor-unit prices (paise). A sale price must be less than the product price at allocation. Freeze the sale price and copy it to the order. Product edits never reprice a sale or a reservation. |
| BR-007 | Store UTC instants with millisecond precision. Use the trusted server clock at the guarded write attempt, refreshed on transaction retry. Ignore client clocks, queue delivery times and countdown displays. |

### Stock decision table

For a positive quantity `n`, deltas are relative to committed stock. A dash means no change. Check every debit against the source balance in the write predicate.

| Operation | General available | Sale available | Sale reserved | Sale sold | Required condition |
|---|---:|---:|---:|---:|---|
| Adjust | ±n | — | — | — | General stays nonnegative |
| Allocate | −n | +n | — | — | New sale and sufficient general stock |
| Reserve | — | −1 | +1 | — | Active sale and eligible customer |
| Confirm | — | — | −1 | +1 | Winning confirmation |
| Cancel or expire | — | +1 | −1 | — | Winning release |
| Return | +n | −n | — | — | Sale ended, n equals current available |

## Sale eligibility and customer limits

| ID | Rule |
|---|---|
| BR-008 | A sale covers one unarchived product. Require `now < startsAt < endsAt`, start within 180 days and duration at most 30 days. Freeze configuration and original list price. Block archival and price changes while a non-cancelled sale has a future end. Block archival until initial settlement. Archival hides the product from public catalog reads and preserves orders and inventory history. |
| BR-009 | Explicit CANCELLED takes precedence. Otherwise derive state on each read and new reservation. Before start is `SCHEDULED`, start inclusive through end exclusive is `ACTIVE`, and at or after end is `ENDED`. Selling out leaves state unchanged. |
| BR-010 | Only an authenticated CUSTOMER may reserve, confirm or cancel for themselves. An ADMIN manages catalog, adjustments and sales and may monitor all orders. A customer cannot assign roles, supply a price or select another customer. |
| BR-011 | Quantity is exactly one. Per customer and sale, at most one order may be in the combined set `PENDING_PAYMENT` and `CONFIRMED`. Confirmation consumes the entitlement permanently. Separate sales have separate limits. |
| BR-012 | A cancelled or expired order permits another attempt with a fresh key during the same active sale if stock remains. If a prior pending order is already due, expire it in its own transaction before attempting the new reservation. Recheck eligibility after cleanup. |
| BR-013 | A reservation lasts exactly 600,000 ms from `createdAt`. Confirmation and cancellation require `now < expiresAt`. At equality expiration wins. A valid hold can be confirmed or cancelled after sale end, including after archival. |

## Product lifecycle

BR-026 covers [inventory adjustments](INVENTORY.md). A fresh active ADMIN request supplies a positive int32 quantity, STOCK_IN or STOCK_OUT and a trimmed reason. The signed alias follows the same rules. Store one permanent successful binding per admin, ADJUST and key together with the movement. Match product, signed quantity and reason on replay, even after archival. Reject a changed payload with 409. Aborted attempts leave no binding. A zero opening balance has revision zero and no movement. Cap total product supply and each revision at 2,147,483,647.

BR-025 implements [Phase 04 catalog rules](PRODUCTS.md). Only an active ADMIN with a live session can create or edit products, archive, restore or read the admin list. Keep the uppercase SKU and generated slug unique and immutable across both states. BR-006 applies to list prices. An edit requires ACTIVE and the same revision used for validation. Archive sets ARCHIVED and a UTC timestamp. Restore sets ACTIVE and clears the timestamp. Repeating the current state preserves audit fields. Public reads include ACTIVE only.

```mermaid
stateDiagram-v2
    [*] --> ACTIVE : create
    ACTIVE --> ACTIVE : edit
    ACTIVE --> ARCHIVED : archive
    ARCHIVED --> ACTIVE : restore
```

BR-027 permits cancellation only before start. Return all available stock and record the administrator and reason in the same transaction. Each create or cancellation key binds a success indefinitely per administrator and operation. A changed payload conflicts. A new key on an already cancelled sale conflicts. See [sale policy](FLASH_SALES.md).

BR-028 requires both signed movement rows for each transfer. After end return only available units, including late releases on subsequent passes. A zero return needs no movement. Finalization records the completion of current returns and never terminates existing holds.

BR-008 applies to product mutations. Archive preserves balances and history. New adjustments require ACTIVE. An adjustment writes the product revision in the stock transaction so it must serialize with archival. Archival will preserve outstanding holds under BR-013.

## Order lifecycle

`BR-014` Creation is the sole entry into `PENDING_PAYMENT`. Only the following arrows change state.

```mermaid
stateDiagram-v2
    [*] --> PENDING_PAYMENT : reserve one
    PENDING_PAYMENT --> CONFIRMED : confirm before deadline
    PENDING_PAYMENT --> CANCELLED : cancel before deadline
    PENDING_PAYMENT --> EXPIRED : deadline reached
    CONFIRMED --> [*]
    CANCELLED --> [*]
    EXPIRED --> [*]
```

`BR-015` All three terminal states are immutable. The end marker means processing is complete. Retain the order. The matrix covers every source and destination.

| From / to | PENDING_PAYMENT | CONFIRMED | CANCELLED | EXPIRED |
|---|---|---|---|---|
| PENDING_PAYMENT | Forbidden | Before deadline | Before deadline | At or after deadline |
| CONFIRMED | Forbidden | No write | Forbidden | Forbidden |
| CANCELLED | Forbidden | Forbidden | No write | Forbidden |
| EXPIRED | Forbidden | Forbidden | Forbidden | No write |

`BR-016` Resolve owner actions and worker deliveries using the committed state. Repeating the same completed action is a read-only success. No-op deliveries acknowledge completion.

| Observed state | Confirm | Cancel | Expiration delivery |
|---|---|---|---|
| Pending before deadline | Confirm, 200 | Cancel, 200 | No change, ensure later check |
| Pending at or past deadline | Expire, then 409 `ORDER_EXPIRED` | Expire, then 409 `ORDER_EXPIRED` | Expire |
| Confirmed | 200 current order | 409 `ORDER_FINAL` | No change |
| Cancelled | 409 `ORDER_FINAL` | 200 current order | No change |
| Expired | 409 `ORDER_EXPIRED` | 409 `ORDER_EXPIRED` | No change |

`BR-017` Competing transitions condition on the order still being pending and the applicable time predicate. The first successful guarded change that commits wins. Losers re-read and apply the table. A pre-deadline decision may commit after the deadline. An aborted attempt carries no right to reuse its earlier time. Only the winner changes inventory and writes a terminal movement.

## Duplicate requests, failures and recovery

| ID | Rule |
|---|---|
| BR-018 | Require an idempotency key on order creation. Scope it to customer and operation. For a committed key and the same normalized request, replay the original 201 snapshot even if the order has since changed or the sale ended. Use order detail for current status. |
| BR-019 | A committed key with a different valid payload returns 409 `IDEMPOTENCY_CONFLICT` before eligibility checks. Invalid inputs and aborted or rejected attempts do not bind a key. Retain successful keys for the MVP lifetime. |
| BR-020 | For a fresh request, check sale existence and window, then existing entitlement, then stock. Return 404 `NOT_FOUND`, 409 `SALE_NOT_ACTIVE`, 409 `RESERVATION_EXISTS` or `ALREADY_PURCHASED`, or 409 `SOLD_OUT` as applicable. A failed check creates no new order. Due-order cleanup may already have committed. |
| BR-021 | Redis and cached availability cannot authorize a purchase or release. A queue failure after commit leaves the order valid. Rebuild missing delayed jobs from pending orders and process overdue rows directly even during a Redis outage. |
| BR-022 | Missing or inconsistent inventory during a transition aborts all its writes and raises an operational alert. Never clamp counters or compensate blindly. On uncertain commit, reconcile by key or order ID before retrying. Never issue a second purchase with a fresh key to resolve uncertainty. |
| BR-023 | Only confirmed orders contribute to units sold and gross sales. Sum frozen order prices once per confirmed order. Exclude pending, expired and cancelled orders. |
| BR-024 | Registration creates CUSTOMER accounts only. A trusted operator provisions the initial ADMIN. Only an existing ADMIN can receive an operator password reset, which revokes that account’s sessions in the same transaction. Rotate refresh credentials on every use, revoke that session on detected reuse or logout and reject expired or revoked sessions. |

For executable acceptance scenarios planned against these rules, see [testing](TESTING.md).
