# QuickKart products · Phases 04–06

The catalog implements the product portions of FR-003 and FR-004. See [business rules](BUSINESS_RULES.md), [indexes and migration](DATABASE.md#products) and the [OpenAPI contract](API.md).

## HTTP operations

Use the configured prefix, normally `/api/v1`. Every success includes `data` and `requestId`. Lists also include `meta`. Admin routes require a valid Bearer access token, a live session and an active ADMIN account. Only auth POSTs require the trusted Origin.

| Method | Path | Access | Result |
|---|---|---|---|
| GET | /products | Public | 200 active catalog |
| GET | /products/{id} | Public | 200 active detail |
| GET | /admin/products | ADMIN | 200 catalog including audit metadata |
| POST | /admin/products | ADMIN | 201 created product |
| PATCH | /admin/products/{id} | ADMIN | 200 edited product |
| DELETE | /admin/products/{id} | ADMIN | 200 archived product |
| PATCH | /admin/products/{id}/restore | ADMIN | 200 active product |

The original draft routes `POST /products`, `PATCH /products/{id}` and `POST /products/{id}/archive` use the same admin guards and handlers. Restore extends the draft's irreversible archive rule. Archive and restore take no body.

## Create and edit

Send JSON with required `name`, `sku` and `priceMinor`. The price is positive integer INR paise from 1 through 2,147,483,647. For example, ₹69,999 is 6,999,900 paise. Omitted currency defaults to INR.

```json
{
  "sku": "apple-ip16-128-blk",
  "name": "Apple iPhone 16",
  "description": "128GB storage",
  "category": "Smartphones",
  "brand": "Apple",
  "priceMinor": 6999900,
  "currency": "INR",
  "images": ["https://example.com/iphone16.webp"]
}
```

Trim text. Names allow 1–120 characters, brand and category 1–80, and plain descriptions 1–4000. Treat the description as text when rendering. SKU accepts 1–40 ASCII letters, digits or hyphens and is stored uppercase. The immutable slug appends the full product ID to a URL-safe version of the original name, with `product` as fallback. Detail URLs use the 24-hex ID.

The create response looks like this.

```json
{
  "data": {
    "id": "000000000000000000000003",
    "sku": "APPLE-IP16-128-BLK",
    "slug": "apple-iphone-16-000000000000000000000003",
    "name": "Apple iPhone 16",
    "description": "128GB storage",
    "category": "Smartphones",
    "brand": "Apple",
    "priceMinor": 6999900,
    "currency": "INR",
    "images": ["https://example.com/iphone16.webp"],
    "status": "ACTIVE",
    "archivedAt": null,
    "createdBy": "00000000000000000000000a",
    "updatedBy": "00000000000000000000000a",
    "createdAt": "2027-01-01T10:00:00.000Z",
    "updatedAt": "2027-01-01T10:00:00.000Z"
  },
  "requestId": "example-create"
}
```

Public and admin responses share id, sku, slug, name, description, category, brand, priceMinor, currency and images. Public responses add available. Admin responses add the six fields from status through updatedAt above. All responses omit revision, search keys and Mongoose internals.

PATCH accepts one or more of name, description, category, brand, priceMinor and images. Clear an optional text field with null. Images default to an empty array and replace as a whole. Allow up to eight distinct, normalized HTTPS URLs of at most 2048 characters each, without embedded credentials. The server never fetches images. Unknown fields, inventory, sale pricing, lifecycle fields and audit inputs are rejected.

```json
{"priceMinor":6899900,"description":null,"images":[]}
```

## Visibility and concurrent writes

- Creation inserts an ACTIVE product and an empty general inventory bucket at revision zero in one transaction. Failure rolls both back. The authenticated operator supplies both audit references. MongoDB decides duplicate normalized SKUs even across simultaneous requests or archived products.
- Edits validate the merged values and write only when the product is ACTIVE at the revision read by the server. A successful edit updates search keys and actor and increments revision atomically. This protects an in-flight edit from a concurrent edit or archive/restore cycle. Stock adjustments increment the same revision without changing the product edit actor or timestamp. A concurrent edit may therefore require a reload. Sequential edits can still replace earlier values. No client version is required.
- Archive and restore condition on the opposite state. Each real change increments revision and updates the actor and timestamp. Archive sets archivedAt. Restore clears it. Repeating the current state returns 200 without a write. If another transition changes the state before a failed guard can be resolved, reload after 409.
- Missing or hidden public details return 404. Malformed input returns 400. Missing or invalid authentication returns 401 and a wrong role returns 403. Conflicts return 409 with SKU_TAKEN, SLUG_TAKEN, PRODUCT_ARCHIVED or PRODUCT_CONFLICT. The last includes revision exhaustion. After an uncertain response check the admin list by SKU before retrying. See [errors](API.md#errors).

## Browse

Public list and detail responses add `available`. The general bucket supplies true above zero and false at zero. Missing buckets yield null. One projected batch lookup serves the entire page. The admin product shape is unchanged. Use the [inventory API](INVENTORY.md) for exact counts.

| Parameter | Behavior |
|---|---|
| q | Literal case-insensitive prefix of the entire name |
| search | Literal case-insensitive prefix of the entire name, SKU, brand or category, or one whitespace-delimited word in those fields |
| category, brand | Case-insensitive exact matches |
| minPrice, maxPrice | Inclusive positive paise, lower bound ≤ upper bound |
| sortBy, sortOrder | name (default), price or createdAt, with asc (default) or desc |
| page, limit | Page 1–1000, default 1. Limit 1–100, default 20 |
| status | Admin only. ALL by default, or ACTIVE or ARCHIVED |

Use either q or search, 1–120 trimmed characters. Omit both to browse everything visible. Text keys use NFC normalization and lowercase. Regex punctuation is escaped. There is no arbitrary substring, stemming, description or fuzzy matching. For example, `search=iph` finds Apple iPhone, while `q=iph` requires the name to begin with iph. Filters combine with AND. Repeated, nested and unknown parameters fail validation.

```http
GET /api/v1/products?q=apple
GET /api/v1/products?search=iphone&brand=apple&category=smartphones&minPrice=100000&maxPrice=10000000&sortBy=price&sortOrder=asc&page=1&limit=20
GET /api/v1/products?sortBy=createdAt&sortOrder=desc
GET /api/v1/admin/products?status=ARCHIVED&search=apple-ip16
```

MongoDB applies visibility and filters before offset and limit. The ID breaks ties in the same direction. One extra row determines hasNext with no separate count. Pages may shift after edits or inserts. A valid page with no matches returns an empty list.

```json
{"data":[],"meta":{"page":1,"limit":20,"hasNext":false},"requestId":"example-page"}
```

## Development seed

Start [local services](../README.md) and verify the intended database. Use an existing active admin or follow [operator provisioning](AUTHENTICATION.md#provision-an-administrator) to explicitly create one. Registration always creates customers. From `backend/` with the development environment configured, run in PowerShell.

```powershell
try {
    $env:ADMIN_EMAIL = Read-Host 'Existing administrator email'
    npm run seed:products
} finally {
    Remove-Item Env:ADMIN_EMAIL -ErrorAction SilentlyContinue
}
```

The command requires NODE_ENV=development, resolves an existing ADMIN and inserts up to 30 deterministic demo products across six categories. New fixture products have an internal demo marker for optional inventory seeding. It skips occupied SKUs, including user-owned and archived products. Rerun after interruptions. No automatic seed, password, additional configuration file, deletion or account creation is involved.

## Manual verification

Use a disposable database. Import the [collection](postman/QuickKart.postman_collection.json) and [environment](postman/QuickKart.local.postman_environment.json). Set baseUrl and origin per [authentication](AUTHENTICATION.md#manual-postman-walkthrough). Set a fresh customer email, name and password, plus local adminEmail and adminPassword. Leave both tokens, productId and productSku blank. Keep the cookie jar enabled. Never export populated credentials.

1. Run **01 — Health** and **02 — Authentication**. Finish customer logout-all before admin login.
2. Run **03 — Public Products**. Seed beforehand for populated filter and pagination examples. Empty pages are valid.
3. Run **04 — Admin Products**. The script captures adminAccessToken separately, generates a new SKU and saves the returned productId. Verify the edit, archived 404, hidden search result, admin listing, restored public detail and logout.
4. Run **05 — Negative Tests** with the same productId and productSku. It checks invalid filters, anonymous access, customer denial, duplicate SKU, invalid price and inventory injection. It logs out between roles. Each full run leaves a restored product. Use a fresh customer email for another run and respect auth rate limits.

## Inventory and flash sales

Run the [explicit backfill](INVENTORY.md) for Phase 04 products, including archived records. Archived stock remains readable to admins. New adjustments require restoration. Continue with Postman folders 06 and 07 for inventory. [Sale creation](FLASH_SALES.md) writes the product revision before checking overlap. A scheduled or active promotion blocks archival and changes to priceMinor with PRODUCT_IN_USE. Other metadata remains editable. A pending return blocks archival with FLASH_SALE_SETTLEMENT_PENDING. Cancellation or completed settlement clears the corresponding restriction. Public product availability still reflects general stock. Sale detail reports separate promotional availability. Outstanding reservations after sale end retain their deadlines and frozen prices even after archive. Restore never reallocates units or restarts a sale. See [transaction design](LLD.md#product-and-sale-transactions).
