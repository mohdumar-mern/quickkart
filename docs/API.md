# QuickKart REST API

**Phase 06** implements health, authentication, products, inventory and flash sales. The remaining v1 operations are proposed. Paths in the operations table are relative to `/api/v1`. The embedded [OpenAPI 3.1.1](https://spec.openapis.org/oas/v3.1.1.html) draft is intended for extraction once tooling is configured. Examples are illustrative.

## Operational endpoints

The public, unversioned `GET /health` and `GET /health/ready` endpoints also accept the configured API prefix. They require no request body. The process probe returns `alive` without touching dependencies. Readiness reports `ready` or `degraded` with HTTP 200. MongoDB failure or shutdown returns HTTP 503 with code `UNAVAILABLE` and the same diagnostic fields under `error.details` with status `unavailable`. The response includes a server-generated `X-Request-Id`.

```json
{"data":{"status":"ready","timestamp":"2026-12-28T16:00:00.000Z","uptimeSeconds":42,"dependencies":{"mongodb":{"status":"up","responseTimeMs":2},"redis":{"status":"up","responseTimeMs":1}}},"requestId":"req-health"}
```

## Transport and identity

Send `Accept: application/json` and `Content-Type: application/json` for JSON bodies. Use HTTPS outside local development. Send `Authorization: Bearer <access JWT>` for CUSTOMER and ADMIN routes. Roles are exclusive. Public routes require no credentials. Owners are identified by the verified session, never by body fields.

Login and refresh return an access token and set the `refresh` cookie with HttpOnly, Secure, SameSite=Strict and Path=/api/v1/auth. Keep access tokens in memory. The access lifetime is 15 minutes (`expiresIn` in seconds), subject to the live session's absolute seven-day deadline. For a local HTTP-only loopback setup, allow a development-only Secure flag exception. Require an exact allowlisted `Origin` on every auth POST, including requests from Postman. Refresh rotates the cookie, logout clears it. A verified stale refresh revokes the session. Return `Cache-Control: no-store` on private responses and `X-Request-Id` on every response.

Registration and login reject unexpected fields. Registration requires a trimmed name (1–100), email and password. Login accepts only email and password. Trim and lowercase emails. Preserve passwords exactly, with 12–128 Unicode code points. Logout accepts a missing cookie and still clears it. Logout-all requires Bearer authentication. The default per-IP limits per minute are five registrations, ten logins and thirty refresh attempts. Limit responses include `Retry-After` in seconds. See [examples and cookie handling](AUTHENTICATION.md).

Reject malformed identifiers. Wire IDs are 24 hex characters. Return UTC ISO 8601 dates with a Z suffix and integer INR paise. A nullable field is present with null. Map database `_id` to `id`. Omit hashes, product revisions and search keys. ADMIN inventory responses include the ledger revision.

## Operations

Each row specifies the successful response inside `data`. A dash indicates no request body. Paths ending in `{id}` or containing it refer to the resource immediately preceding the parameter.

| Method and path | Access | JSON body | Success |
|---|---|---|---|
| GET /health | Public | — | 200 Liveness |
| GET /health/ready | Public | — | 200 Readiness |
| POST /auth/register | Public | name, email, password | 201 User |
| POST /auth/login | Public | email, password | 200 Login |
| POST /auth/refresh | Refresh cookie | — | 200 Login |
| POST /auth/logout | Optional refresh cookie | — | 200 Logout |
| POST /auth/logout-all | Bearer, either role | — | 200 Logout |
| GET /auth/me | Bearer, either role | — | 200 User |
| GET /products | Public | — | 200 Product list |
| GET /products/{id} | Public | — | 200 Product |
| GET /admin/products | ADMIN | — | 200 AdminProduct list |
| POST /admin/products or /products | ADMIN | NewProduct | 201 AdminProduct |
| PATCH /admin/products/{id} or /products/{id} | ADMIN | EditProduct | 200 AdminProduct |
| DELETE /admin/products/{id} or POST /products/{id}/archive | ADMIN | — | 200 AdminProduct with archivedAt |
| PATCH /admin/products/{id}/restore | ADMIN | — | 200 AdminProduct with null archivedAt |
| GET /admin/inventory | ADMIN | — | 200 General bucket list |
| GET /admin/inventory/{productId} | ADMIN | — | 200 General bucket |
| POST /admin/inventory/{productId}/adjustments | ADMIN | type, quantity, reason | 201 Movement |
| GET /admin/inventory/{productId}/movements | ADMIN | — | 200 Movement list |
| GET /inventory | ADMIN | — | 200 Bucket list |
| POST /inventory/adjustments | ADMIN | productId, units, reason | 201 Movement |
| GET /inventory/movements | ADMIN | — | 200 Movement list |
| GET /flash-sales | Public | — | 200 FlashSale list |
| GET /flash-sales/{id} | Public | — | 200 FlashSale |
| GET /admin/flash-sales | ADMIN | — | 200 AdminFlashSale list |
| GET /admin/flash-sales/{id} | ADMIN | — | 200 AdminFlashSale |
| POST /admin/flash-sales | ADMIN | CreateFlashSale | 201 SaleCreationReceipt |
| POST /admin/flash-sales/{id}/cancel | ADMIN | reason | 200 CancellationReceipt |
| GET /sales | Public | — | 200 Sale list |
| GET /sales/{id} | Public | — | 200 Sale |
| POST /sales | ADMIN | productId, startsAt, endsAt, priceMinor, allocation | 201 Sale |
| POST /orders | CUSTOMER | saleId, quantity | 201 Order |
| GET /orders | CUSTOMER | — | 200 own Order list |
| GET /orders/{id} | CUSTOMER | — | 200 own Order |
| POST /orders/{id}/confirm | CUSTOMER | — | 200 Order, simulated payment only |
| POST /orders/{id}/cancel | CUSTOMER | — | 200 Order |
| GET /admin/orders | ADMIN | — | 200 Order list across customers |
| GET /admin/stats | ADMIN | — | 200 Stats |

### Lists and filters

Every list accepts `page` (default 1) and `limit` (default 20, maximum 100). Apply filters before offset and limit. Fetch one extra row to compute `hasNext`. Break ties with ID in the same direction. Pages may shift between requests. Reject unsupported filters with 400.

| List | Optional filters | Order |
|---|---|---|
| Products | `q` or `search`, `category`, `brand`, `minPrice`, `maxPrice`, `sortBy`, `sortOrder`, admin only `status` | Normalized name ascending by default |
| Inventory | `productId`, `search`, `status`, `stock`, `sortBy`, `sortOrder`, `saleId` on `/inventory` only | ID ascending |
| Movements | `productId` unless in path, `saleId`, `type`, `from`, `to` | Newest first |
| Flash sales | `status`, `productId`, `sortOrder`, admin also `from`, `to`, `sortBy` | Start ascending, ID tie-breaker |
| Sales | `productId`, `state` | Start ascending |
| Orders, both views | `saleId`, `status` | Newest first |

See [products](PRODUCTS.md) for examples, normalization and concurrency. Public reads exclude archived products and all audit fields. Product pages stop at 1000. Use literal case-insensitive name prefix `q` or a full-field or word prefix `search`. Brand and category use case-insensitive equality. Price bounds are inclusive positive int32 paise with minimum ≤ maximum. Sort by `name`, `price` or `createdAt` with `asc` or `desc`. Admin status accepts ACTIVE, ARCHIVED or ALL (default). Reject unsupported keys, repeated values and nested input. Public product `available` reports positive general stock, false for zero and null before backfill. Public flash sale `available` is true only during the active window with available units. Ended history stays public for visible products. Cancelled sales remain admin-only. The original /sales contract uses raw availability. An order read reports committed status even if a due expiration is still awaiting processing. Use `expiresAt` for the countdown. Stats report all-time confirmed orders, units and gross paise.

## Examples and retry contract

All sale mutations require the same key format as stock adjustments. Use POST /admin/flash-sales with productId, name, optional description, salePriceMinor, allocatedQuantity, startsAt and endsAt. Use UTC with seconds and up to three fractional digits. The sale must start in the next 180 days and last at most 30 days. Cancellation requires a reason and a scheduled sale. Preserve the original key and payload on retry. Mutation receipts replay the first success even after expiry. See [flash sales](FLASH_SALES.md) for examples and the legacy contract.

Flash sale pages stop at 1000. Public status accepts SCHEDULED, ACTIVE and ENDED. Admin also accepts CANCELLED, inclusive UTC start filters from and to, and sortBy startsAt, endsAt or createdAt. Use asc or desc. The original /sales list accepts state instead of status and always sorts ascending.

Both stock adjustment routes require `Idempotency-Key` (16–128 ASCII letters, digits, underscores or hyphens). Send STOCK_IN or STOCK_OUT with a positive int32 quantity and a trimmed 1–200 character reason. The signed route uses positive or negative nonzero units. A retry by the same admin with the same product, signed units and trimmed reason returns the initial 201 movement with `Idempotency-Replayed: true`. Changed input conflicts. Keep the original key on timeout or 503. See [inventory](INVENTORY.md) for examples and retention.

Inventory pages stop at 1000. Search uses product or SKU prefixes. Stock accepts LOW (1–5), OUT (0) or IN (>0). Sort by id, available, updatedAt, name or sku. Product status defaults to ALL. History filters use inclusive UTC instants with from ≤ to.

A future launch request uses `POST /api/v1/orders` with `Idempotency-Key: mug-launch-000001`. Require 16–128 letters, digits, underscores or hyphens.

```json
{"saleId":"000000000000000000000004","quantity":1}
```

A successful reservation returns 201 with a new request ID for each HTTP exchange.

```json
{
  "data": {
    "id":"000000000000000000000007",
    "customerId":"000000000000000000000001",
    "saleId":"000000000000000000000004",
    "quantity":1,
    "priceMinor":9900,
    "status":"PENDING_PAYMENT",
    "createdAt":"2026-12-01T09:01:00Z",
    "expiresAt":"2026-12-01T09:11:00Z",
    "resolvedAt":null
  },
  "requestId":"req-41"
}
```

The scope is customer plus CREATE_ORDER plus key. Repeating a committed key and normalized body replays the initial 201 data indefinitely. Read the order for live status. Another valid body with that key conflicts even if the sale ended. An unsuccessful attempt does not consume a key. After a cancelled or expired success, use a fresh key to reserve again. On timeout or 503, reuse the original key and body. Inspect the catalog before repeating ambiguous product creates.

```json
{
  "data":[{"id":"000000000000000000000003","sku":"MUG-1","name":"Travel mug","slug":"travel-mug-000000000000000000000003","priceMinor":15000,"currency":"INR","description":null,"category":null,"brand":null,"images":[],"available":false}],
  "meta":{"page":1,"limit":20,"hasNext":false},
  "requestId":"req-42"
}
```

```json
{"error":{"code":"SOLD_OUT","message":"No units remain in this sale."},"requestId":"req-43"}
```

### Errors

Use stable codes for client decisions. Messages are safe display text. Never include raw driver errors. Authentication and authorization run before resource disclosure.

| HTTP | Code | Meaning |
|---|---|---|
| 400 | FLASH_SALE_INVALID_TIME_RANGE, FLASH_SALE_INVALID_PRICE, FLASH_SALE_INVALID_QUANTITY | Invalid schedule, discount or allocation |
| 400 | INVALID_QUANTITY, INVALID_ADJUSTMENT, IDEMPOTENCY_KEY_REQUIRED | Invalid stock input or missing key |
| 400 | VALIDATION_ERROR | Invalid JSON, header, query, body, quantity, price or window |
| 401 | INVALID_CREDENTIALS, UNAUTHENTICATED, SESSION_REVOKED | Failed login, invalid or expired credentials, revoked session or detected reuse |
| 403 | FORBIDDEN, ORIGIN_DENIED | Wrong role or disallowed origin |
| 404 | FLASH_SALE_NOT_FOUND | Missing or hidden sale |
| 404 | PRODUCT_NOT_FOUND, INVENTORY_NOT_FOUND | Missing product or general bucket |
| 404 | NOT_FOUND | Missing resource, hidden product or another customer's order |
| 409 | EMAIL_TAKEN, SKU_TAKEN, SLUG_TAKEN | Email, SKU or slug conflict |
| 409 | PRODUCT_CONFLICT | Concurrent change or revision limit |
| 409 | INSUFFICIENT_STOCK, INVENTORY_LIMIT_EXCEEDED, INVENTORY_CONFLICT | Overdraw, capacity or competing inventory operation |
| 409 | PRODUCT_IN_USE, PRODUCT_ARCHIVED | Scheduled or active promotion prevents a price change or archive, or product is archived |
| 409 | FLASH_SALE_OVERLAP, FLASH_SALE_INSUFFICIENT_STOCK | Time conflict or insufficient general stock |
| 409 | FLASH_SALE_CANNOT_CANCEL, FLASH_SALE_ALREADY_ENDED, FLASH_SALE_CANCELLED | Cancellation outside scheduled state or repeated with a different key |
| 409 | FLASH_SALE_SETTLEMENT_PENDING, FLASH_SALE_NOT_ACTIVE | Archive awaits settlement or invalid transition |
| 409 | SALE_NOT_ACTIVE, SOLD_OUT | Outside window or no available units |
| 409 | RESERVATION_EXISTS, ALREADY_PURCHASED | Pending or confirmed entitlement |
| 409 | IDEMPOTENCY_CONFLICT | Committed key with different valid body |
| 409 | ORDER_EXPIRED, ORDER_FINAL | Due or expired order, or incompatible terminal action |
| 413 | PAYLOAD_TOO_LARGE | JSON request body exceeds 64 KiB |
| 415 | UNSUPPORTED_ENCODING | Unsupported JSON charset or content encoding |
| 429 | RATE_LIMITED | Request limit exceeded, respect Retry-After |
| 500 | INTERNAL_ERROR, INVENTORY_INCONSISTENT | Unexpected fault or inventory invariant violation |
| 503 | UNAVAILABLE, OUTCOME_UNKNOWN | Dependency unavailable or commit cannot be resolved |

Repeating confirmation on CONFIRMED or cancellation on CANCELLED returns 200 unchanged, regardless of the original deadline. Late owner actions on a still-pending order commit expiration before responding 409. There is no public expiration endpoint. See the [decision table](BUSINESS_RULES.md).

## OpenAPI draft

The YAML block describes the HTTP surface. The preceding tables specify domain conditions, cookie policy and error precedence. The default response uses the shared error envelope for all failure statuses.

```yaml
openapi: 3.1.1
info: {title: QuickKart, version: "1.0.0-draft"}
servers: [{url: /api/v1}]
paths:
  /health:
    get:
      operationId: liveness
      security: []
      responses:
        '200':
          description: API process is alive
          content:
            application/json:
              schema:
                type: object
                required: [data, requestId]
                properties:
                  requestId: {type: string}
                  data: {$ref: '#/components/schemas/Liveness'}
  /health/ready:
    get:
      operationId: readiness
      security: []
      responses:
        '200':
          description: Ready or operating without Redis
          content:
            application/json:
              schema:
                type: object
                required: [data, requestId]
                properties:
                  requestId: {type: string}
                  data: {$ref: '#/components/schemas/Readiness'}
        '503': {$ref: '#/components/responses/Failure'}
  /auth/register:
    post:
      operationId: register
      security: []
      parameters:
        - { $ref: '#/components/parameters/Origin' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/Registration' }}}}
      responses:
        '201': { $ref: '#/components/responses/UserResult' }
        default: { $ref: '#/components/responses/Failure' }
  /auth/login:
    post:
      operationId: login
      security: []
      parameters:
        - { $ref: '#/components/parameters/Origin' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/Credentials' }}}}
      responses:
        '200': { $ref: '#/components/responses/LoginResult' }
        default: { $ref: '#/components/responses/Failure' }
  /auth/refresh:
    post:
      operationId: refreshSession
      security: [{refreshCookie: []}]
      parameters:
        - { $ref: '#/components/parameters/Origin' }
      responses:
        '200': { $ref: '#/components/responses/LoginResult' }
        default: { $ref: '#/components/responses/Failure' }
  /auth/logout:
    post:
      operationId: logout
      security: [{refreshCookie: []}, {}]
      parameters:
        - { $ref: '#/components/parameters/Origin' }
      responses:
        '200': { $ref: '#/components/responses/LogoutResult' }
        default: { $ref: '#/components/responses/Failure' }
  /auth/me:
    get:
      operationId: currentUser
      security: [{bearer: []}]
      responses:
        '200': { $ref: '#/components/responses/UserResult' }
        default: { $ref: '#/components/responses/Failure' }
  /auth/logout-all:
    post:
      operationId: logoutAll
      security: [{bearer: []}]
      parameters:
        - { $ref: '#/components/parameters/Origin' }
      responses:
        '200': { $ref: '#/components/responses/LogoutResult' }
        default: { $ref: '#/components/responses/Failure' }
  /products:
    get:
      operationId: listProducts
      security: []
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/Query' }
        - { $ref: '#/components/parameters/Search' }
        - { $ref: '#/components/parameters/Category' }
        - { $ref: '#/components/parameters/Brand' }
        - { $ref: '#/components/parameters/MinPrice' }
        - { $ref: '#/components/parameters/MaxPrice' }
        - { $ref: '#/components/parameters/ProductSort' }
        - { $ref: '#/components/parameters/SortOrder' }
      responses:
        '200': { $ref: '#/components/responses/ProductList' }
        default: { $ref: '#/components/responses/Failure' }
    post:
      operationId: createProduct
      security: [{bearer: []}]
      x-role: ADMIN
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/NewProduct' }}}}
      responses:
        '201': { $ref: '#/components/responses/AdminProductResult' }
        default: { $ref: '#/components/responses/Failure' }
  /products/{id}:
    get:
      operationId: getProduct
      security: []
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/ProductResult' }
        default: { $ref: '#/components/responses/Failure' }
    patch:
      operationId: updateProduct
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Id' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/EditProduct' }}}}
      responses:
        '200': { $ref: '#/components/responses/AdminProductResult' }
        default: { $ref: '#/components/responses/Failure' }
  /products/{id}/archive:
    post:
      operationId: archiveProduct
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/AdminProductResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/products:
    get:
      operationId: listAdminProducts
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/Query' }
        - { $ref: '#/components/parameters/Search' }
        - { $ref: '#/components/parameters/Category' }
        - { $ref: '#/components/parameters/Brand' }
        - { $ref: '#/components/parameters/MinPrice' }
        - { $ref: '#/components/parameters/MaxPrice' }
        - { $ref: '#/components/parameters/ProductSort' }
        - { $ref: '#/components/parameters/SortOrder' }
        - { $ref: '#/components/parameters/ProductStatus' }
      responses:
        '200': { $ref: '#/components/responses/AdminProductList' }
        default: { $ref: '#/components/responses/Failure' }
    post:
      operationId: createAdminProduct
      security: [{bearer: []}]
      x-role: ADMIN
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/NewProduct' }}}}
      responses:
        '201': { $ref: '#/components/responses/AdminProductResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/products/{id}:
    patch:
      operationId: editAdminProduct
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Id' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/EditProduct' }}}}
      responses:
        '200': { $ref: '#/components/responses/AdminProductResult' }
        default: { $ref: '#/components/responses/Failure' }
    delete:
      operationId: archiveAdminProduct
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/AdminProductResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/products/{id}/restore:
    patch:
      operationId: restoreProduct
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/AdminProductResult' }
        default: { $ref: '#/components/responses/Failure' }

  /admin/inventory:
    get:
      operationId: listGeneralInventory
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/ProductId' }
        - { $ref: '#/components/parameters/Search' }
        - { $ref: '#/components/parameters/ProductStatus' }
        - { $ref: '#/components/parameters/StockFilter' }
        - { $ref: '#/components/parameters/InventorySort' }
        - { $ref: '#/components/parameters/SortOrder' }
      responses:
        '200': { $ref: '#/components/responses/BucketList' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/inventory/{productId}:
    get:
      operationId: getGeneralInventory
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/InventoryProduct' }
      responses:
        '200': { $ref: '#/components/responses/BucketResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/inventory/{productId}/adjustments:
    post:
      operationId: adjustGeneralInventory
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/InventoryProduct' }
        - { $ref: '#/components/parameters/Key' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/StockAdjustment' }}}}
      responses:
        '201': { $ref: '#/components/responses/MovementResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/inventory/{productId}/movements:
    get:
      operationId: productMovements
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/InventoryProduct' }
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/SaleId' }
        - { $ref: '#/components/parameters/MovementFilter' }
        - { $ref: '#/components/parameters/From' }
        - { $ref: '#/components/parameters/To' }
      responses:
        '200': { $ref: '#/components/responses/MovementList' }
        default: { $ref: '#/components/responses/Failure' }
  /inventory:
    get:
      operationId: listInventory
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/ProductId' }
        - { $ref: '#/components/parameters/Search' }
        - { $ref: '#/components/parameters/ProductStatus' }
        - { $ref: '#/components/parameters/StockFilter' }
        - { $ref: '#/components/parameters/InventorySort' }
        - { $ref: '#/components/parameters/SortOrder' }
        - { $ref: '#/components/parameters/SaleId' }
      responses:
        '200': { $ref: '#/components/responses/BucketList' }
        default: { $ref: '#/components/responses/Failure' }
  /inventory/adjustments:
    post:
      operationId: adjustInventory
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Key' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/Adjustment' }}}}
      responses:
        '201': { $ref: '#/components/responses/MovementResult' }
        default: { $ref: '#/components/responses/Failure' }
  /inventory/movements:
    get:
      operationId: listMovements
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/SaleId' }
        - { $ref: '#/components/parameters/MovementFilter' }
        - { $ref: '#/components/parameters/From' }
        - { $ref: '#/components/parameters/To' }
        - { $ref: '#/components/parameters/ProductId' }
      responses:
        '200': { $ref: '#/components/responses/MovementList' }
        default: { $ref: '#/components/responses/Failure' }
  /flash-sales:
    get:
      operationId: listFlashSales
      security: []
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/ProductId' }
        - { $ref: '#/components/parameters/SortOrder' }
        - { $ref: '#/components/parameters/VisibleSaleStatus' }
      responses:
        '200': { $ref: '#/components/responses/FlashSaleList' }
        default: { $ref: '#/components/responses/Failure' }
  /flash-sales/{id}:
    get:
      operationId: getFlashSale
      security: []
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/FlashSaleResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/flash-sales:
    get:
      operationId: listAdminFlashSales
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/ProductId' }
        - { $ref: '#/components/parameters/SortOrder' }
        - { $ref: '#/components/parameters/AdminSaleStatus' }
        - { $ref: '#/components/parameters/From' }
        - { $ref: '#/components/parameters/To' }
        - { $ref: '#/components/parameters/SaleSort' }
      responses:
        '200': { $ref: '#/components/responses/AdminFlashSaleList' }
        default: { $ref: '#/components/responses/Failure' }
    post:
      operationId: createFlashSale
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Key' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/CreateFlashSale' }}}}
      responses:
        '201': { $ref: '#/components/responses/SaleCreated' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/flash-sales/{id}:
    get:
      operationId: getAdminFlashSale
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/AdminFlashSaleResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/flash-sales/{id}/cancel:
    post:
      operationId: cancelFlashSale
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Id' }
        - { $ref: '#/components/parameters/Key' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/CancelFlashSale' }}}}
      responses:
        '200': { $ref: '#/components/responses/SaleCancelled' }
        default: { $ref: '#/components/responses/Failure' }
  /sales:
    get:
      operationId: listSales
      security: []
      parameters:
        - { $ref: '#/components/parameters/ProductPage' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/ProductId' }
        - { $ref: '#/components/parameters/State' }
      responses:
        '200': { $ref: '#/components/responses/SaleList' }
        default: { $ref: '#/components/responses/Failure' }
    post:
      operationId: createSale
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Key' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/NewSale' }}}}
      responses:
        '201': { $ref: '#/components/responses/SaleResult' }
        default: { $ref: '#/components/responses/Failure' }
  /sales/{id}:
    get:
      operationId: getSale
      security: []
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/SaleResult' }
        default: { $ref: '#/components/responses/Failure' }
  /orders:
    post:
      operationId: createOrder
      security: [{bearer: []}]
      x-role: CUSTOMER
      parameters:
        - { $ref: '#/components/parameters/Key' }
      requestBody: {required: true, content: {application/json: {schema: { $ref: '#/components/schemas/NewOrder' }}}}
      responses:
        '201': { $ref: '#/components/responses/OrderResult' }
        default: { $ref: '#/components/responses/Failure' }
    get:
      operationId: listMyOrders
      security: [{bearer: []}]
      x-role: CUSTOMER
      parameters:
        - { $ref: '#/components/parameters/Page' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/SaleId' }
        - { $ref: '#/components/parameters/Status' }
      responses:
        '200': { $ref: '#/components/responses/OrderList' }
        default: { $ref: '#/components/responses/Failure' }
  /orders/{id}:
    get:
      operationId: getMyOrder
      security: [{bearer: []}]
      x-role: CUSTOMER
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/OrderResult' }
        default: { $ref: '#/components/responses/Failure' }
  /orders/{id}/confirm:
    post:
      operationId: confirmOrder
      security: [{bearer: []}]
      x-role: CUSTOMER
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/OrderResult' }
        default: { $ref: '#/components/responses/Failure' }
  /orders/{id}/cancel:
    post:
      operationId: cancelOrder
      security: [{bearer: []}]
      x-role: CUSTOMER
      parameters:
        - { $ref: '#/components/parameters/Id' }
      responses:
        '200': { $ref: '#/components/responses/OrderResult' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/orders:
    get:
      operationId: monitorOrders
      security: [{bearer: []}]
      x-role: ADMIN
      parameters:
        - { $ref: '#/components/parameters/Page' }
        - { $ref: '#/components/parameters/Limit' }
        - { $ref: '#/components/parameters/SaleId' }
        - { $ref: '#/components/parameters/Status' }
      responses:
        '200': { $ref: '#/components/responses/OrderList' }
        default: { $ref: '#/components/responses/Failure' }
  /admin/stats:
    get:
      operationId: getStats
      security: [{bearer: []}]
      x-role: ADMIN
      responses:
        '200': { $ref: '#/components/responses/StatsResult' }
        default: { $ref: '#/components/responses/Failure' }
components:
  securitySchemes:
    bearer: {type: http, scheme: bearer, bearerFormat: JWT}
    refreshCookie: {type: apiKey, in: cookie, name: refresh}
  parameters:
    Id: {in: path, name: id, required: true, schema: {$ref: '#/components/schemas/Id'}}
    Key: {in: header, name: Idempotency-Key, required: true, schema: {type: string, pattern: '^[A-Za-z0-9_-]{16,128}$'}}
    Origin: {in: header, name: Origin, required: true, schema: {type: string, format: uri}}
    Page: {in: query, name: page, schema: {type: integer, minimum: 1, default: 1}}
    Limit: {in: query, name: limit, schema: {type: integer, minimum: 1, maximum: 100, default: 20}}
    Query: {in: query, name: q, schema: {type: string, minLength: 1, maxLength: 120}}
    ProductPage: {in: query, name: page, schema: {type: integer, minimum: 1, maximum: 1000, default: 1}}
    Search: {in: query, name: search, schema: {type: string, minLength: 1, maxLength: 120}}
    Category: {in: query, name: category, schema: {type: string, minLength: 1, maxLength: 80}}
    Brand: {in: query, name: brand, schema: {type: string, minLength: 1, maxLength: 80}}
    MinPrice: {in: query, name: minPrice, schema: { $ref: '#/components/schemas/Positive' }}
    MaxPrice: {in: query, name: maxPrice, schema: { $ref: '#/components/schemas/Positive' }}
    ProductSort: {in: query, name: sortBy, schema: {type: string, enum: [name, price, createdAt], default: name}}
    SortOrder: {in: query, name: sortOrder, schema: {type: string, enum: [asc, desc], default: asc}}
    ProductStatus: {in: query, name: status, schema: {type: string, enum: [ACTIVE, ARCHIVED, ALL], default: ALL}}
    InventoryProduct: {in: path, name: productId, required: true, schema: {$ref: '#/components/schemas/Id'}}
    StockFilter: {in: query, name: stock, schema: {type: string, enum: [LOW, OUT, IN]}}
    InventorySort: {in: query, name: sortBy, schema: {type: string, enum: [id, name, sku, updatedAt, available], default: id}}
    MovementFilter: {in: query, name: type, schema: {$ref: '#/components/schemas/MovementType'}}
    From: {in: query, name: from, schema: {$ref: '#/components/schemas/Date'}}
    To: {in: query, name: to, schema: {$ref: '#/components/schemas/Date'}}
    ProductId: {in: query, name: productId, schema: {$ref: '#/components/schemas/Id'}}
    SaleId: {in: query, name: saleId, schema: {$ref: '#/components/schemas/Id'}}
    VisibleSaleStatus: {in: query, name: status, schema: {$ref: '#/components/schemas/State'}}
    AdminSaleStatus: {in: query, name: status, schema: {$ref: '#/components/schemas/SaleStatus'}}
    SaleSort: {in: query, name: sortBy, schema: {type: string, enum: [startsAt, endsAt, createdAt], default: startsAt}}
    State: {in: query, name: state, schema: {$ref: '#/components/schemas/State'}}
    Status: {in: query, name: status, schema: {$ref: '#/components/schemas/Status'}}
  responses:
    UserResult:
      description: User
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/User' }
    LoginResult:
      description: Login
      headers: {Set-Cookie: {schema: {type: string}}}
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Login' }
    LogoutResult:
      description: Logout
      headers: {Set-Cookie: {schema: {type: string}}}
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Logout' }
    ProductList:
      description: Page of Product
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/Product' }}
              meta: { $ref: '#/components/schemas/Meta' }
    ProductResult:
      description: Product
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Product' }
    AdminProductList:
      description: Page of products including audit metadata
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/AdminProduct' }}
              meta: { $ref: '#/components/schemas/Meta' }
    AdminProductResult:
      description: Product including audit metadata
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/AdminProduct' }
    BucketResult:
      description: General stock for one product
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Bucket' }
    BucketList:
      description: Page of Bucket
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/Bucket' }}
              meta: { $ref: '#/components/schemas/Meta' }
    MovementResult:
      description: Original committed adjustment
      headers:
        Idempotency-Replayed: {schema: {type: boolean}, description: True on successful replay}
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Movement' }
    MovementList:
      description: Page of Movement
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/Movement' }}
              meta: { $ref: '#/components/schemas/Meta' }
    FlashSaleList:
      description: Page of FlashSale
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/FlashSale' }}
              meta: { $ref: '#/components/schemas/Meta' }
    FlashSaleResult:
      description: FlashSale
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/FlashSale' }
    AdminFlashSaleList:
      description: Page of AdminFlashSale
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/AdminFlashSale' }}
              meta: { $ref: '#/components/schemas/Meta' }
    AdminFlashSaleResult:
      description: AdminFlashSale
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/AdminFlashSale' }
    SaleCreated:
      description: SaleCreationReceipt
      headers:
        Idempotency-Replayed: {schema: {type: boolean}}
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/SaleCreationReceipt' }
    SaleCancelled:
      description: CancellationReceipt
      headers:
        Idempotency-Replayed: {schema: {type: boolean}}
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/CancellationReceipt' }
    SaleList:
      description: Page of Sale
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/Sale' }}
              meta: { $ref: '#/components/schemas/Meta' }
    SaleResult:
      description: Sale
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Sale' }
    OrderResult:
      description: Order
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Order' }
    OrderList:
      description: Page of Order
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId, meta]
            properties:
              requestId: {type: string}
              data: {type: array, items: { $ref: '#/components/schemas/Order' }}
              meta: { $ref: '#/components/schemas/Meta' }
    StatsResult:
      description: Stats
      content:
        application/json:
          schema:
            type: object
            required: [data, requestId]
            properties:
              requestId: {type: string}
              data: { $ref: '#/components/schemas/Stats' }
    Failure:
      description: Request failed with a documented error code
      headers:
        Retry-After: {description: Seconds until retry for a 429 response, schema: {type: integer, minimum: 1}}
      content: {application/json: {schema: { $ref: '#/components/schemas/Failure' }}}
  schemas:
    Liveness:
      type: object
      required: [status, timestamp, uptimeSeconds]
      properties:
        status: {const: alive}
        timestamp: {$ref: '#/components/schemas/Date'}
        uptimeSeconds: {type: integer, minimum: 0}
    Probe:
      type: object
      required: [status, responseTimeMs]
      properties:
        status: {type: string, enum: [up, down]}
        responseTimeMs: {type: integer, minimum: 0}
    Readiness:
      type: object
      required: [status, timestamp, uptimeSeconds, dependencies]
      properties:
        status: {type: string, enum: [ready, degraded, unavailable]}
        timestamp: {$ref: '#/components/schemas/Date'}
        uptimeSeconds: {type: integer, minimum: 0}
        dependencies:
          type: object
          required: [mongodb, redis]
          properties:
            mongodb: {$ref: '#/components/schemas/Probe'}
            redis: {$ref: '#/components/schemas/Probe'}
    Id: {type: string, pattern: '^[0-9a-fA-F]{24}$'}
    NullableId: {anyOf: [{$ref: '#/components/schemas/Id'}, {type: 'null'}]}
    Date: {type: string, format: date-time, pattern: 'Z$'}
    NullableDate: {anyOf: [{$ref: '#/components/schemas/Date'}, {type: 'null'}]}
    Stock: {type: integer, minimum: 0, maximum: 2147483647}
    Positive: {type: integer, minimum: 1, maximum: 2147483647}
    Delta: {type: integer, minimum: -2147483647, maximum: 2147483647, not: {const: 0}}
    State: {type: string, enum: [SCHEDULED, ACTIVE, ENDED]}
    Status: {type: string, enum: [PENDING_PAYMENT, CONFIRMED, CANCELLED, EXPIRED]}
    Email: {type: string, format: email, maxLength: 254}
    Sku: {type: string, pattern: '^[A-Z0-9-]{1,40}$'}
    Name: {type: string, minLength: 1, maxLength: 120}
    Reason: {type: string, minLength: 1, maxLength: 200}
    Registration:
      type: object
      additionalProperties: false
      required: [name, email, password]
      properties:
        name: {type: string, minLength: 1, maxLength: 100}
        email: { $ref: '#/components/schemas/Email' }
        password: {type: string, minLength: 12, maxLength: 128, writeOnly: true}
    Credentials:
      type: object
      additionalProperties: false
      required: [email, password]
      properties:
        email: { $ref: '#/components/schemas/Email' }
        password: {type: string, minLength: 12, maxLength: 128, writeOnly: true}
    User:
      type: object
      additionalProperties: false
      required: [id, name, email, role]
      properties:
        name: {type: string, minLength: 1, maxLength: 100}
        id: { $ref: '#/components/schemas/Id' }
        email: { $ref: '#/components/schemas/Email' }
        role: {type: string, enum: [CUSTOMER, ADMIN]}
    Login:
      type: object
      additionalProperties: false
      required: [user, accessToken, expiresIn]
      properties:
        user: { $ref: '#/components/schemas/User' }
        accessToken: {type: string}
        expiresIn: {type: integer, minimum: 1, maximum: 900}
    Logout:
      type: object
      additionalProperties: false
      required: [loggedOut]
      properties:
        loggedOut: {type: boolean, const: true}
    ProductLabel: {type: [string, 'null'], minLength: 1, maxLength: 80}
    ProductImages:
      type: array
      maxItems: 8
      uniqueItems: true
      items: {type: string, format: uri, pattern: '^[Hh][Tt][Tt][Pp][Ss]://', maxLength: 2048}
    NewProduct:
      type: object
      additionalProperties: false
      required: [sku, name, priceMinor]
      properties:
        sku: {type: string, pattern: '^\s*[a-zA-Z0-9-]{1,40}\s*$'}
        currency: {const: INR, default: INR}
        name: { $ref: '#/components/schemas/Name' }
        priceMinor: { $ref: '#/components/schemas/Positive' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 4000}
        category: { $ref: '#/components/schemas/ProductLabel' }
        brand: { $ref: '#/components/schemas/ProductLabel' }
        images: { $ref: '#/components/schemas/ProductImages' }
    EditProduct:
      type: object
      additionalProperties: false
      minProperties: 1
      properties:
        name: { $ref: '#/components/schemas/Name' }
        priceMinor: { $ref: '#/components/schemas/Positive' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 4000}
        category: { $ref: '#/components/schemas/ProductLabel' }
        brand: { $ref: '#/components/schemas/ProductLabel' }
        images: { $ref: '#/components/schemas/ProductImages' }
    Product:
      type: object
      additionalProperties: false
      required: [id, sku, slug, name, priceMinor, currency, description, category, brand, images, available]
      properties:
        available: {type: [boolean, 'null'], description: Positive general stock or null if uninitialized}
        id: { $ref: '#/components/schemas/Id' }
        sku: { $ref: '#/components/schemas/Sku' }
        slug: {type: string, pattern: '^[a-z0-9-]+-[0-9a-f]{24}$'}
        currency: {const: INR}
        name: { $ref: '#/components/schemas/Name' }
        priceMinor: { $ref: '#/components/schemas/Positive' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 4000}
        category: { $ref: '#/components/schemas/ProductLabel' }
        brand: { $ref: '#/components/schemas/ProductLabel' }
        images: { $ref: '#/components/schemas/ProductImages' }
    AdminProduct:
      type: object
      additionalProperties: false
      required: [id, sku, slug, name, priceMinor, currency, description, category, brand, images, status, archivedAt, createdBy, updatedBy, createdAt, updatedAt]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        sku: { $ref: '#/components/schemas/Sku' }
        slug: {type: string, pattern: '^[a-z0-9-]+-[0-9a-f]{24}$'}
        currency: {const: INR}
        name: { $ref: '#/components/schemas/Name' }
        priceMinor: { $ref: '#/components/schemas/Positive' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 4000}
        category: { $ref: '#/components/schemas/ProductLabel' }
        brand: { $ref: '#/components/schemas/ProductLabel' }
        images: { $ref: '#/components/schemas/ProductImages' }
        status: {type: string, enum: [ACTIVE, ARCHIVED]}
        archivedAt: { $ref: '#/components/schemas/NullableDate' }
        createdBy: { $ref: '#/components/schemas/Id' }
        updatedBy: { $ref: '#/components/schemas/Id' }
        createdAt: { $ref: '#/components/schemas/Date' }
        updatedAt: { $ref: '#/components/schemas/Date' }
      oneOf:
        - properties: {status: {const: ACTIVE}, archivedAt: {type: 'null'}}
        - properties: {status: {const: ARCHIVED}, archivedAt: { $ref: '#/components/schemas/Date' }}

    Balance:
      type: object
      additionalProperties: false
      required: [available, reserved, sold]
      properties:
        available: { $ref: '#/components/schemas/Stock' }
        reserved: { $ref: '#/components/schemas/Stock' }
        sold: { $ref: '#/components/schemas/Stock' }
    Bucket:
      type: object
      additionalProperties: false
      required: [id, productId, saleId, bucketType, name, sku, status, available, reserved, sold, revision, createdAt, updatedAt]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        productId: { $ref: '#/components/schemas/Id' }
        saleId: { $ref: '#/components/schemas/NullableId' }
        bucketType: {type: string, enum: [GENERAL, FLASH_SALE]}
        name: { $ref: '#/components/schemas/Name' }
        sku: { $ref: '#/components/schemas/Sku' }
        status: {type: string, enum: [ACTIVE, ARCHIVED]}
        available: { $ref: '#/components/schemas/Stock' }
        reserved: { $ref: '#/components/schemas/Stock' }
        sold: { $ref: '#/components/schemas/Stock' }
        revision: { $ref: '#/components/schemas/Stock' }
        createdAt: { $ref: '#/components/schemas/Date' }
        updatedAt: { $ref: '#/components/schemas/Date' }
    StockAdjustment:
      type: object
      additionalProperties: false
      required: [type, quantity, reason]
      properties:
        type: {type: string, enum: [STOCK_IN, STOCK_OUT]}
        quantity: { $ref: '#/components/schemas/Positive' }
        reason: { $ref: '#/components/schemas/Reason' }
    Adjustment:
      type: object
      additionalProperties: false
      required: [productId, units, reason]
      properties:
        productId: { $ref: '#/components/schemas/Id' }
        units: { $ref: '#/components/schemas/Delta' }
        reason: { $ref: '#/components/schemas/Reason' }
    MovementType: {type: string, enum: [STOCK_IN, STOCK_OUT, ALLOCATE, RETURN, RESERVE, CONFIRM, CANCEL, EXPIRE]}
    Movement:
      type: object
      additionalProperties: false
      required: [id, inventoryId, productId, saleId, orderId, adminId, kind, units, type, quantity, reason, revision, balanceBefore, balanceAfter, createdAt]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        inventoryId: { $ref: '#/components/schemas/Id' }
        productId: { $ref: '#/components/schemas/Id' }
        saleId: { $ref: '#/components/schemas/NullableId' }
        orderId: { $ref: '#/components/schemas/NullableId' }
        adminId: { $ref: '#/components/schemas/NullableId' }
        kind: {type: string, enum: [ADJUST, ALLOCATE, RETURN, RESERVE, CONFIRM, CANCEL, EXPIRE]}
        units: { $ref: '#/components/schemas/Delta' }
        type: { $ref: '#/components/schemas/MovementType' }
        quantity: { $ref: '#/components/schemas/Positive' }
        reason: {anyOf: [{$ref: '#/components/schemas/Reason'}, {type: 'null'}]}
        revision: { $ref: '#/components/schemas/Positive' }
        balanceBefore: { $ref: '#/components/schemas/Balance' }
        transferId: { $ref: '#/components/schemas/Id' }
        transferSaleId: { $ref: '#/components/schemas/Id' }
        peerInventoryId: { $ref: '#/components/schemas/Id' }
        balanceAfter: { $ref: '#/components/schemas/Balance' }
        createdAt: { $ref: '#/components/schemas/Date' }
    SaleDate: {type: string, format: date-time, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'}
    SaleStatus: {type: string, enum: [SCHEDULED, ACTIVE, ENDED, CANCELLED]}
    CreateFlashSale:
      type: object
      additionalProperties: false
      required: [productId, name, salePriceMinor, startsAt, endsAt, allocatedQuantity]
      properties:
        productId: { $ref: '#/components/schemas/Id' }
        name: { $ref: '#/components/schemas/Name' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 1000}
        salePriceMinor: { $ref: '#/components/schemas/Positive' }
        startsAt: { $ref: '#/components/schemas/SaleDate' }
        endsAt: { $ref: '#/components/schemas/SaleDate' }
        allocatedQuantity: { $ref: '#/components/schemas/Positive' }
    CancelFlashSale:
      type: object
      additionalProperties: false
      required: [reason]
      properties:
        reason: { $ref: '#/components/schemas/Reason' }
    FlashSale:
      type: object
      additionalProperties: false
      required: [id, productId, name, description, salePriceMinor, startsAt, endsAt, originalPriceMinor, currency, productName, images, discountPercent, serverTime, status, available]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        productId: { $ref: '#/components/schemas/Id' }
        name: { $ref: '#/components/schemas/Name' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 1000}
        salePriceMinor: { $ref: '#/components/schemas/Positive' }
        startsAt: { $ref: '#/components/schemas/SaleDate' }
        endsAt: { $ref: '#/components/schemas/SaleDate' }
        originalPriceMinor: { $ref: '#/components/schemas/Positive' }
        currency: {const: INR}
        productName: { $ref: '#/components/schemas/Name' }
        images: { $ref: '#/components/schemas/ProductImages' }
        discountPercent: {type: integer, minimum: 0, maximum: 99}
        serverTime: { $ref: '#/components/schemas/Date' }
        status: { $ref: '#/components/schemas/State' }
        available: {type: boolean}
    AdminFlashSale:
      type: object
      additionalProperties: false
      required: [id, productId, name, description, salePriceMinor, startsAt, endsAt, originalPriceMinor, currency, productName, images, discountPercent, serverTime, inventoryId, allocatedQuantity, available, returned, createdBy, createdAt, status, sold, reserved, updatedAt, activatedAt, finalizedAt, cancelledBy, cancelledAt, reason, settlement]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        productId: { $ref: '#/components/schemas/Id' }
        name: { $ref: '#/components/schemas/Name' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 1000}
        salePriceMinor: { $ref: '#/components/schemas/Positive' }
        startsAt: { $ref: '#/components/schemas/SaleDate' }
        endsAt: { $ref: '#/components/schemas/SaleDate' }
        originalPriceMinor: { $ref: '#/components/schemas/Positive' }
        currency: {const: INR}
        productName: { $ref: '#/components/schemas/Name' }
        images: { $ref: '#/components/schemas/ProductImages' }
        discountPercent: {type: integer, minimum: 0, maximum: 99}
        serverTime: { $ref: '#/components/schemas/Date' }
        inventoryId: { $ref: '#/components/schemas/Id' }
        allocatedQuantity: { $ref: '#/components/schemas/Positive' }
        available: { $ref: '#/components/schemas/Stock' }
        returned: { $ref: '#/components/schemas/Stock' }
        createdBy: { $ref: '#/components/schemas/Id' }
        createdAt: { $ref: '#/components/schemas/Date' }
        status: { $ref: '#/components/schemas/SaleStatus' }
        sold: { $ref: '#/components/schemas/Stock' }
        reserved: { $ref: '#/components/schemas/Stock' }
        updatedAt: { $ref: '#/components/schemas/Date' }
        activatedAt: { $ref: '#/components/schemas/NullableDate' }
        finalizedAt: { $ref: '#/components/schemas/NullableDate' }
        cancelledBy: { $ref: '#/components/schemas/NullableId' }
        cancelledAt: { $ref: '#/components/schemas/NullableDate' }
        reason: {anyOf: [{$ref: '#/components/schemas/Reason'}, {type: 'null'}]}
        settlement: {type: string, enum: [OPEN, PENDING, SETTLED]}
    SaleCreationReceipt:
      type: object
      additionalProperties: false
      required: [id, productId, name, description, salePriceMinor, startsAt, endsAt, originalPriceMinor, currency, inventoryId, allocatedQuantity, available, returned, createdBy, createdAt, status]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        productId: { $ref: '#/components/schemas/Id' }
        name: { $ref: '#/components/schemas/Name' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 1000}
        salePriceMinor: { $ref: '#/components/schemas/Positive' }
        startsAt: { $ref: '#/components/schemas/SaleDate' }
        endsAt: { $ref: '#/components/schemas/SaleDate' }
        originalPriceMinor: { $ref: '#/components/schemas/Positive' }
        currency: {const: INR}
        inventoryId: { $ref: '#/components/schemas/Id' }
        allocatedQuantity: { $ref: '#/components/schemas/Positive' }
        available: { $ref: '#/components/schemas/Stock' }
        returned: { $ref: '#/components/schemas/Stock' }
        createdBy: { $ref: '#/components/schemas/Id' }
        createdAt: { $ref: '#/components/schemas/Date' }
        status: {const: SCHEDULED}
    CancellationReceipt:
      type: object
      additionalProperties: false
      required: [id, productId, name, description, salePriceMinor, startsAt, endsAt, originalPriceMinor, currency, inventoryId, allocatedQuantity, available, returned, createdBy, createdAt, status, cancelledAt, cancelledBy, reason]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        productId: { $ref: '#/components/schemas/Id' }
        name: { $ref: '#/components/schemas/Name' }
        description: {type: [string, 'null'], minLength: 1, maxLength: 1000}
        salePriceMinor: { $ref: '#/components/schemas/Positive' }
        startsAt: { $ref: '#/components/schemas/SaleDate' }
        endsAt: { $ref: '#/components/schemas/SaleDate' }
        originalPriceMinor: { $ref: '#/components/schemas/Positive' }
        currency: {const: INR}
        inventoryId: { $ref: '#/components/schemas/Id' }
        allocatedQuantity: { $ref: '#/components/schemas/Positive' }
        available: { $ref: '#/components/schemas/Stock' }
        returned: { $ref: '#/components/schemas/Stock' }
        createdBy: { $ref: '#/components/schemas/Id' }
        createdAt: { $ref: '#/components/schemas/Date' }
        status: {const: CANCELLED}
        cancelledAt: { $ref: '#/components/schemas/Date' }
        cancelledBy: { $ref: '#/components/schemas/Id' }
        reason: { $ref: '#/components/schemas/Reason' }
    NewSale:
      type: object
      additionalProperties: false
      required: [productId, startsAt, endsAt, priceMinor, allocation]
      properties:
        productId: { $ref: '#/components/schemas/Id' }
        startsAt: { $ref: '#/components/schemas/SaleDate' }
        endsAt: { $ref: '#/components/schemas/SaleDate' }
        priceMinor: { $ref: '#/components/schemas/Positive' }
        allocation: { $ref: '#/components/schemas/Positive' }
    Sale:
      type: object
      additionalProperties: false
      required: [id, productId, startsAt, endsAt, priceMinor, allocation, state, available]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        productId: { $ref: '#/components/schemas/Id' }
        startsAt: { $ref: '#/components/schemas/Date' }
        endsAt: { $ref: '#/components/schemas/Date' }
        priceMinor: { $ref: '#/components/schemas/Positive' }
        allocation: { $ref: '#/components/schemas/Positive' }
        state: { $ref: '#/components/schemas/State' }
        available: { $ref: '#/components/schemas/Stock' }
    NewOrder:
      type: object
      additionalProperties: false
      required: [saleId, quantity]
      properties:
        saleId: { $ref: '#/components/schemas/Id' }
        quantity: {type: integer, const: 1}
    Order:
      type: object
      additionalProperties: false
      required: [id, customerId, saleId, quantity, priceMinor, status, createdAt, expiresAt, resolvedAt]
      properties:
        id: { $ref: '#/components/schemas/Id' }
        customerId: { $ref: '#/components/schemas/Id' }
        saleId: { $ref: '#/components/schemas/Id' }
        quantity: {type: integer, const: 1}
        priceMinor: { $ref: '#/components/schemas/Positive' }
        status: { $ref: '#/components/schemas/Status' }
        createdAt: { $ref: '#/components/schemas/Date' }
        expiresAt: { $ref: '#/components/schemas/Date' }
        resolvedAt: { $ref: '#/components/schemas/NullableDate' }
    Stats:
      type: object
      additionalProperties: false
      required: [confirmedOrders, unitsSold, grossMinor]
      properties:
        confirmedOrders: {type: integer, minimum: 0}
        unitsSold: {type: integer, minimum: 0}
        grossMinor: {type: integer, minimum: 0}
    Meta:
      type: object
      additionalProperties: false
      required: [page, limit, hasNext]
      properties:
        page: {type: integer, minimum: 1}
        limit: {type: integer, minimum: 1, maximum: 100}
        hasNext: {type: boolean}
    Error:
      type: object
      additionalProperties: false
      required: [code, message]
      properties:
        code: {type: string}
        message: {type: string}
        details: {$ref: '#/components/schemas/Readiness'}
    Failure:
      type: object
      additionalProperties: false
      required: [error, requestId]
      properties:
        error: { $ref: '#/components/schemas/Error' }
        requestId: {type: string}
```
