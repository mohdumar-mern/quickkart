# Product requirements · QuickKart

**Phase 01 · Proposed three-day MVP**

Audience — engineering, reviewers and operators evaluating transactional behavior.

## Executive summary

QuickKart will let an administrator allocate limited product stock to a timed sale and let a customer hold one unit for ten minutes before simulating payment. The central demonstration is a reproducible race for scarce inventory. A reviewer should be able to connect every accepted order to a stock movement and explain every rejection.

## Problem and objectives

When demand spikes, two buyers can see the same last unit. A client may retry after losing a response. A worker may restart just as a payment arrives. Each event can cause overselling or stranded stock if the purchase path relies on an availability display or a single queue delivery.

The MVP must preserve supply under contention, give customers deterministic retry behavior, recover overdue reservations after interruption and make the outcomes independently auditable. A secondary objective is a small browser demo that exercises the same API used in tests.

## Users, roles and stories

| Actor | Story | Success signal |
|---|---|---|
| Visitor | I want to find products and see upcoming and active sales before signing up. | Search and availability filters show the correct public catalog. |
| CUSTOMER | I want to reserve one unit without purchasing twice when my connection drops. | Retrying the key returns the same order ID. |
| CUSTOMER | I want to see my deadline and either confirm or release my hold. | History shows the resulting state and original price. |
| ADMIN | I want to record deliveries and allocate stock to a campaign. | Remaining general stock, campaign stock and movements agree. |
| ADMIN | I want to monitor demand and confirmed sales. | Orders are filterable and gross sales reconcile to confirmed orders. |
| Engineering reviewer | I want to reproduce contention and queue failure locally. | Test evidence explains HTTP outcomes and final database state. |

Visitor is anonymous access. Reviewer is a testing persona. Only CUSTOMER and ADMIN are persisted roles.

## Functional requirements and acceptance criteria

All rows describe the planned essential scope. Detailed edge cases are defined by the [business rules](BUSINESS_RULES.md).

| ID | Requirement | Acceptance criterion |
|---|---|---|
| FR-001 | Register, sign in, rotate refresh credentials and sign out | Registration always creates a customer. Verified refresh reuse or logout invalidates the session. |
| FR-002 | Enforce role and order ownership | Customers cannot make admin writes or read another customer's order. Admin accounts cannot place orders. |
| FR-003 | Create, edit, archive and restore products | Reject duplicate SKUs across states. Require active admins, keep audit fields and prevent stale edits. Block archival and price changes during scheduled or active sales. Block archival until initial settlement. Preserve historical prices. |
| FR-004 | Browse detail and paginated products, search and filter | Name and keyword prefixes, category, brand and inclusive price filters apply before stable pagination. Archived products are hidden from public reads. Public availability reflects positive general stock, false at zero and null before backfill. Sale-based filtering is planned. |
| FR-005 | Adjust and inspect inventory | Initialize one general bucket per product. Commit each adjustment once with admin, balances, timestamp and reason. Overdraw fails without a movement. Replay the original result, filter history and reconcile from a snapshot. |
| FR-006 | Schedule a discounted sale with a fixed allocation | An ADMIN schedules a future sale and atomically transfers available stock once. Reject overlapping non-cancelled windows on one product. Allow adjacent windows. Only scheduled sales permit cancellation. |
| FR-007 | Display and enforce sale state | Start is inclusive, end is exclusive. Hide cancelled and archived offers. Return available units after end while preserving holds and sales. A sold-out active sale stays ACTIVE. See [Phase 06](FLASH_SALES.md). |
| FR-008 | Create a single-unit reservation | An eligible customer obtains one pending order at the frozen price for 600 seconds. Concurrent attempts cannot consume a second unit. |
| FR-009 | Resolve duplicate submissions | Same key and valid body replay the initial success. A changed valid body conflicts. |
| FR-010 | Confirm simulated payment | A valid pending order confirms once, including after sale end. Late confirmation cannot sell the unit. |
| FR-011 | Cancel or expire a reservation | Restore the unit once. Permit a fresh attempt while eligible. A confirmed order cannot be cancelled or expired. |
| FR-012 | Show personal history, detail and status | A customer sees only their own orders with price, deadline and current committed state. |
| FR-013 | Recover missed work and return unused stock | Recover pending jobs after Redis loss. Directly expire overdue orders and reclaim ended-sale availability, including late releases. |
| FR-014 | Provide a minimal admin dashboard | Manage products and sales, inspect inventory and history, filter orders and see confirmed units and gross paise. |

## Non-functional requirements

| ID | Quality | Acceptance criterion |
|---|---|---|
| NFR-001 | Consistency | No negative counters or overselling. Inventory, movements, orders and bindings reconcile after every tested race and rollback. |
| NFR-002 | Recovery | Duplicate deliveries have no extra effect. A startup scan and periodic 30-second passes recover missing work once dependencies are healthy. |
| NFR-003 | Security | Validate inputs and JWTs, hash passwords, enforce least privilege and keep credentials out of logs and API errors. |
| NFR-004 | Performance evidence | Run the [local workload](TESTING.md) with 10,000 distinct buyers for 100 units. Record achieved throughput, failure rates, p95 and the database audit. |
| NFR-005 | Operability | Trace an order request or worker failure by ID, distinguish business rejections and detect overdue backlog. |
| NFR-006 | Portability | Demonstrate a local Compose setup with replica-set transactions and no paid dependency. Keep deployment compatible with a single Linux VPS. |
| NFR-007 | Maintainability | Use strict TypeScript, feature-owned services, versioned HTTP contracts and repeatable tests. Document changes to rules and schema together. |

## Release demonstration

1. An admin records 12 units, allocates 10 to a sale and verifies two remain general. A customer reserves one and repeats the request. The sale has nine available and one reserved.
2. Close the window while the reservation is still valid. Confirm it and reclaim the nine unsold units. The final product has eleven general units and one sold.
3. Repeat on an isolated fixture with a lost expiration job. After the deadline, recover the hold and return all twelve units to general stock. A duplicate delivery changes nothing.
4. Run the separate 100-unit load fixture. A clean run requires exactly 100 reservations and 9,900 sold-out rejections, with no technical failures or unexplained stock differences. Report actual results only after execution.

## Scope, assumptions and risks

Assume a single currency (INR), server-controlled UTC time, one product per sale, one sale per order and one trusted operator-provisioned admin. The MVP includes a compact customer flow and basic admin forms. The [roadmap](ROADMAP.md) prioritizes transactional correctness if the schedule slips.

| Risk | Mitigation |
|---|---|
| Hot bucket creates transaction conflicts | Bound retries, measure failure categories and test the last unit directly |
| Queue interruption delays visible release | Enforce deadlines synchronously and sweep MongoDB independently |
| Clock drift near cutoffs | Synchronize hosts and test exact boundaries with an injected clock |
| One VPS fails or loses data | Document availability limits and rehearse restore before relying on durable data |
| Three days is tight for UI and reliability work | Keep pages minimal and defer polish. Record unfinished checks explicitly. |

Out of scope are real payments, refunds, shipping, carts, general-stock checkout, multi-currency pricing, dynamic sale edits and production availability guarantees. Future enhancements may include notifications, richer reporting, a provisioned multi-host replica set and payment-provider reconciliation after the simulated lifecycle is proven.
