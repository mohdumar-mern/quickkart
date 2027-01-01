# QuickKart authentication and sessions

Phase 03 implements the six [authentication operations](API.md) under `/api/v1/auth`. The default browser origin is `http://localhost:5173`. The API is at `http://localhost:3000`. Use the same hostname consistently so the host-only cookie reaches the API.

## Who owns what

The users module validates account state, hashes passwords and returns a limited profile. The auth module issues access JWTs and manages the two [session collections](DATABASE.md). Express guards enforce authentication and roles. Redis stores temporary request counters. Losing those counters cannot log a customer in or restore a revoked session.

```mermaid
flowchart LR
    Client[Browser or Postman] --> Routes[Auth routes]
    Routes --> Limits[Per-IP rate limits]
    Limits --> Redis[(Redis)]
    Limits --> Memory[Local fallback]
    Routes --> Auth[Auth service]
    Auth --> Users[User service]
    Auth --> Sessions[Session service]
    Auth --> JWT[Access token service]
    Users --> DB[(MongoDB replica set)]
    Sessions --> DB
```

## Registration and login

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant M as MongoDB
    C->>A: Register name, email and password
    A->>A: Validate fields and hash password
    A->>M: Insert CUSTOMER with normalized email
    alt Duplicate email
        M-->>A: Unique constraint violation
        A-->>C: 409 EMAIL_TAKEN
    else Created
        A-->>C: 201 safe profile
    end
    C->>A: Login with email and password
    A->>M: Read account and password hash
    A->>A: Verify Argon2id and check active status
    alt Credentials accepted
        A->>M: Commit family and first token digest
        A-->>C: 200 profile and access JWT plus HttpOnly cookie
    else Denied
        A-->>C: 401 INVALID_CREDENTIALS
    end
```

**Register** with `POST /api/v1/auth/register`. The example below uses a placeholder. Supply a unique test passphrase locally.

```json
{"name":"Test Customer","email":"buyer@example.test","password":"<local passphrase>"}
```

Trim the name and normalize email by trimming and lowercasing. A strict Zod schema rejects extra fields such as role or account status. A MongoDB unique index decides the winner of simultaneous registrations. Returning 409 for a duplicate email meets the product contract but reveals that the address exists.

**Login** with `POST /api/v1/auth/login` using just the email and password. Preserve spaces, punctuation, case and Unicode exactly. Both endpoints accept 12–128 well-formed Unicode code points without composition rules. Argon2id uses library-generated salts, 19 MiB memory, two iterations and parallelism one, following [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). Tune under realistic concurrency before deployment. Unknown emails go through a dummy hash verification. Unknown, disabled and incorrect-password cases return the same 401, reducing account enumeration without promising identical timing.

A successful login returns the following shape. The refresh credential travels only in Set-Cookie.

```json
{
  "data":{
    "user":{"id":"000000000000000000000001","name":"Test Customer","email":"buyer@example.test","role":"CUSTOMER"},
    "accessToken":"<redacted>",
    "expiresIn":900
  },
  "requestId":"req-example"
}
```

## Access and authorization

Use `Authorization: Bearer <accessToken>` for `GET /api/v1/auth/me` and `POST /api/v1/auth/logout-all`. The client keeps the access token in memory. Login and refresh issue an HS256 JWT with a unique `jti`, `purpose=access`, user ID `sub`, family ID `sid`, issuance time, expiration, issuer and audience. The configured lifetime defaults to 900 seconds and is capped at the family's remaining lifetime. Use a separate random key for every environment. The [JWT validation recommendations](https://www.rfc-editor.org/rfc/rfc8725.html) inform the algorithm allowlist and claim checks.

`authenticate(auth)` verifies the token before trusting its contents. It then requires a matching unrevoked family, a future deadline and an active user. The typed request context contains a safe profile and session ID. `/me` returns only the profile. `authorize('ADMIN')` restricts an authenticated route to admins. `authorize('CUSTOMER','ADMIN')` accepts either role. A missing identity returns 401 and insufficient permissions return 403. The [admin product routes](PRODUCTS.md) enforce this guard. Tests also mount private fixtures.

Looking up the account and family on every protected request costs database reads. It makes logout and role changes effective on the next authorization check. A request already authorized can finish. MongoDB unavailability fails closed. Disabling an account blocks use while disabled. Revoke its families separately if the block should persist after reactivation.

## Rotation and replay

A login creates one family with an absolute lifetime of at most seven days. The family ID remains unchanged. Each opaque cookie contains 32 cryptographically random bytes encoded as base64url. The database stores only a SHA-256 digest for lookup. Unlike a human password, this random value has high entropy. The database keeps every consumed digest until the family expires, allowing reuse detection across several rotations.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Auth service
    participant M as MongoDB
    C->>A: POST refresh with cookie and Origin
    A->>M: Find digest and live family in transaction
    alt Unknown, expired or revoked
        A-->>C: 401
    else Already consumed
        A->>M: Set REUSE and commit revocation
        M-->>A: Committed
        A-->>C: 401 SESSION_REVOKED
    else Current and active
        A->>M: Check account and conditionally advance family pointer
        A->>M: Mark consumed and insert successor with original deadline
        M-->>A: Commit
        A-->>C: New access JWT and replacement cookie
    end
```

The transaction uses snapshot reads, majority writes and a five-second retry budget. An insert failure rolls back both the pointer change and consumption. Competing requests write the same family, so only one can create a successor. The loser observes reuse after retry. It returns a sentinel from the transaction so MongoDB commits revocation before the HTTP handler receives an authentication error. This follows the replay response described in [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14).

**The strict policy can sign out a legitimate client.** A retry after a lost response or two simultaneous refreshes may invalidate even the winner's newly issued credentials. Coordinate a single in-flight refresh promise, use cross-tab coordination where needed, and require a fresh login after a replay response. Never automatically replay the same cookie on an ambiguous refresh.

## Logout and expiry

- `POST /logout` under the auth prefix uses the cookie. It revokes its family and clears the cookie. An expired access JWT is irrelevant. Repeated calls succeed even without a cookie. Without a cookie the server cannot identify a family to revoke.
- `POST /logout-all` requires Bearer authentication and revokes all active families for that user in one transaction. Other accounts remain active. Both logout routes clear the cookie with matching attributes.
- Expiration is enforced explicitly on access and refresh. MongoDB TTL indexes eventually delete family and token history. No queue or scheduled job is needed for validity.
- Administrator password resets use the trusted operator CLI below. There is no public recovery or password change endpoint.

## Cookie, CSRF and rate limits

The default refresh cookie is named `refresh`. It is HttpOnly, SameSite=Strict, host-only, scoped to `/api/v1/auth` and expires at the original session deadline. Production sets Secure and requires HTTPS. Local Compose uses development mode on loopback HTTP. A frontend should use `credentials: 'include'` for cookie requests and keep bearer credentials out of local storage. Use same-site frontend and API hosts in production.

Every auth POST checks the exact Origin against `CORS_ORIGINS`, including login and logout-all. Missing, null or untrusted origins receive 403. This server check complements browser CORS and SameSite protections. See [OWASP origin checks](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html). Non-browser clients can supply Origin, so it cannot establish identity.

Registration, login and refresh have separate 60-second IP counters with defaults of 5, 10 and 30. A 429 includes `Retry-After` in seconds. The limits count attempts regardless of account existence. Express leaves proxy trust disabled. Before deploying behind a proxy, restrict trust to the known proxy hops and verify the actual client address. Shared networks can exhaust one counter.

When Redis fails, the API logs the fallback and enforces an independent in-memory allowance per process. Switching stores, restarts and multiple instances can increase the effective allowance. MongoDB session checks stay in force.

## Provision an administrator

This operator-only command inserts a new ADMIN using the same validation and hashing as customer creation. It never updates or promotes an existing account. Verify the intended MongoDB target and start the replica set before running it. Use PowerShell 7 in `backend/` after `npm ci` and `npm run env:setup`. Supply the password interactively and clear the temporary environment variables.

```powershell
try {
    $env:ADMIN_NAME = Read-Host 'Administrator name'
    $env:ADMIN_EMAIL = Read-Host 'Administrator email'
    $env:ADMIN_PASSWORD = Read-Host 'Administrator passphrase' -MaskInput
    npm run admin:create
} finally {
    Remove-Item Env:ADMIN_PASSWORD, Env:ADMIN_EMAIL, Env:ADMIN_NAME -ErrorAction SilentlyContinue
}
```

Keep these values outside command arguments, saved environment files, logs and Postman exports. Run the command only when provisioning is intended. Node receives environment values in plaintext for the life of the process.

## Reset an administrator password

Use a trusted local terminal with the backend dependencies installed. Check that `backend/.env` and any shell overrides point to the intended replica set. The operator running this command has database write access. From Windows PowerShell run the following.

```powershell
Set-Location E:\quickkart
docker compose up -d --build --wait --wait-timeout 120
Set-Location backend
npm.cmd run admin:reset-password
```

The Compose step updates the local API to enforce credential versions on concurrent logins. If you run the API on the host, start only MongoDB with `docker compose up -d --wait mongo` and restart the updated host API. The CLI itself only connects to MongoDB.

1. Enter the existing administrator email and press Enter. All prompts hide input, including the email. Characters and asterisks stay invisible.
2. Enter a new 12–128 character password, then enter it again exactly. Spaces are significant. Press Ctrl+C during a prompt to cancel.
3. Wait for the success message. Sign in again using the new password. Update your private local Postman adminPassword value if applicable and discard stale tokens.

The command rejects arguments and redirected streams. It ignores ADMIN_EMAIL and ADMIN_PASSWORD. Avoid placing passwords in command lines, environment files or chat. An invalid email, mismatched confirmation, missing account or customer account causes a nonzero exit without changing credentials. A reset preserves the account ID, role, enabled or disabled status, catalog and existing history.

The CLI uses the registration Argon2id settings. A single transaction updates the password hash and passwordChangedAt, then revokes all previously unrevoked session families for the account. A failed revocation rolls back the password change. Pre-existing revoked families retain their reason. New families carry the passwordChangedAt value observed at verification. Access and refresh check that version so a delayed login with the previous password cannot create usable credentials. Older families without a version remain compatible and are explicitly revoked on reset. Requests authorized before the reset may finish.

## Manual Postman walkthrough

The first two folders contain the original ten requests. Run them first, then follow the [product walkthrough](PRODUCTS.md) for folders 03–05.

1. Follow [local setup](../README.md) and start the stack. Import the [collection](postman/QuickKart.postman_collection.json) and [environment](postman/QuickKart.local.postman_environment.json) in Postman.
2. Select **QuickKart local**. Keep `baseUrl=http://localhost:3000` and `origin=http://localhost:5173`. Set `name`, a fresh `email` and a local test `password`. Leave `accessToken` blank. Keep the [cookie jar](https://learning.postman.com/docs/use/send-requests/response-data/cookies/) enabled. Never share populated environment values.
3. Run **Health** and **Readiness** with both services healthy. Expect 200 and ready.
4. Run **Register** once. Expect a 201 customer profile. A second registration with the same address returns 409.
5. Run **Login**. Its test saves the access JWT in the selected environment. Postman stores the refresh cookie automatically. Run **Current user** and confirm the profile.
6. Run **Refresh token** once, followed by **Current user after rotation**. Both return 200. Let Postman replace the cookie.
7. Run **Logout**. Confirm 200 and a cleared access variable. A separate current-user request without a fresh login now returns 401.
8. Run **Login again**, then **Logout all**. The environment token is cleared again. To run the entire collection another time, choose a new test email and respect the request limits.

The collection uses local variables to JSON-encode input and never copies refresh tokens into environment variables. Postman does not enforce every browser security restriction. Test browser behavior again when a UI exists.
