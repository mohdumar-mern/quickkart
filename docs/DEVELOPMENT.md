# QuickKart development guide

Start with the [two local workflows](../README.md). Run Docker commands from the repository root and npm commands from `backend/`. The local stack uses MongoDB 8.0, Redis 7.4 and Node 26.15.1. The host and container API share one database. Stop one API before switching to the other on the same port.

## Environment

Run `npm run env:setup` in `backend/` before starting either workflow. The script fills missing example keys, generates a development JWT key without displaying it and preserves existing values. Host scripts read `backend/.env` with shell overrides. Compose loads that file at runtime and overrides the API port, environment, version and internal database addresses. Local files are excluded from the image. Never paste the output of `docker compose config` or container environment dumps. Use `docker compose config --quiet`.

| Setting | Host example | Purpose |
|---|---|---|
| NODE_ENV | development | development, test or production. Interactive development uses pino-pretty. Other modes emit JSON. |
| PORT | 3000 | TCP port 1–65535 |
| API_VERSION | v1 | Prefix for versioned endpoints, e.g. `/api/v1/health` |
| MONGODB_URI | `mongodb://127.0.0.1:27019/quickkart?replicaSet=rs0&directConnection=true` | Required database with a writable replica-set primary |
| REDIS_URL | `redis://127.0.0.1:6381` | HTTP client address, also accepts rediss |
| LOG_LEVEL | info | trace, debug, info, warn, error or fatal |
| CORS_ORIGINS | `http://localhost:5173` | Comma-separated exact HTTP(S) origins without paths or trailing slashes. Empty blocks all auth POSTs. |
| JWT_ACCESS_SECRET | generated locally | 32 random bytes encoded as 43 unpadded base64url characters. Supply independently generated production key material through a secrets manager. |
| JWT_ACCESS_EXPIRES_IN | 900 | Access lifetime in seconds, maximum 900 |
| JWT_ISSUER | quickkart | Exact issuer verified on every JWT |
| JWT_AUDIENCE | quickkart-api | Exact intended recipient |
| REFRESH_TOKEN_EXPIRES_IN | 604800 | Absolute login lifetime in seconds, maximum seven days |
| REFRESH_COOKIE_NAME | refresh | Host-only cookie name |
| AUTH_REGISTER_LIMIT | 5 | Registrations per client IP per minute |
| AUTH_LOGIN_LIMIT | 10 | Login attempts per client IP per minute |
| AUTH_REFRESH_LIMIT | 30 | Refresh attempts per client IP per minute |

For manual checks and the `npm run admin:create` operator command, see [authentication](AUTHENTICATION.md). The admin CLI reads temporary ADMIN_NAME, ADMIN_EMAIL and ADMIN_PASSWORD values. The development-only `npm run seed:products` command uses only ADMIN_EMAIL to resolve an existing active administrator. Keep these inputs outside `.env`. For an existing ADMIN use the [interactive password reset](AUTHENTICATION.md#reset-an-administrator-password) with `npm.cmd run admin:reset-password` in PowerShell. This command reads credentials only from hidden terminal prompts. See [seed and runner instructions](PRODUCTS.md).

For a production-mode host check after `npm run build`, set `$env:NODE_ENV = 'production'` in PowerShell or `export NODE_ENV=production` in a POSIX shell. Run `npm start`. Open a new shell before returning to development. Real deployments must supply secrets privately and use authenticated, protected data services. Local Compose uses unauthenticated data services and loopback-only mappings. Compose runs compiled code with NODE_ENV=development for local HTTP cookies and JSON logs in detached mode. A production API sets Secure and requires HTTPS for browser refresh. This stack is for local development only.

## Network and storage

- MongoDB advertises `mongo:27017` to other containers. The API container uses `mongodb://mongo:27017/quickkart?replicaSet=rs0` and `redis://redis:6379`. The host cannot use Compose DNS. [MongoDB direct connection guidance](https://www.mongodb.com/docs/manual/reference/connection-string-options/) explains the host's single exposed member. Preserve the replica-set parameter. Avoid direct mode in a production multi-member deployment.
- The first MongoDB health probe initializes only an unconfigured replica set. Later probes require a writable `rs0` primary. Compose [waits for that healthy dependency](https://docs.docker.com/compose/how-tos/startup-order/) before launching the API. Redis startup is optional for the API. A full `--wait` still checks all selected services.
- The internal network carries project traffic. An additional project bridge enables loopback port publishing on Docker Desktop. Data lives in `quickkart_mongo-data` and `quickkart_redis-data`. Redis uses append-only persistence with one-second sync and no eviction. Never remove volumes to diagnose a connection issue.
- Only the API container publishes port 3000 on loopback. When running Node directly, the server uses Node's default listen address. Use a trusted development network and local firewall.

## Runtime decisions

- One CommonJS package, Node16 module resolution and an ES2024 target keep tsx, Jest and compiled Node imports aligned. Production compiles only `src/`. The server owns startup and signals. Importing `createApp` has no network side effects.
- MongoDB gets three bounded connection attempts and validates `hello` each time. Probes run in parallel with a 1.5-second deadline. Redis disables offline queuing, limits command retries and performs four reconnect attempts per burst. After exhaustion, the next readiness probe following a 30-second cooldown initiates another attempt. A future BullMQ worker needs a separate client.
- Every HTTP request receives a new ID. The HTTP logger records method, path without query, status and duration. JSON bodies are limited to 64 KiB. Request headers and bodies are omitted. Fatal errors start one shutdown sequence. Allow eight seconds to drain HTTP traffic and fifteen seconds total before forced exit.
- `npm run lint:fix` and `npm run format` edit files. Check-only scripts run in [backend CI](../.github/workflows/backend-ci.yml). npm overrides for glob and minimatch keep transitive Jest tooling on patched versions. Recheck them when upgrading Jest and rerun coverage.
- `npm run test:unit` has no dependency on Docker. Full Jest and integration runs enable Node VM modules so the MongoDB driver can dynamically import the OS module in Jest. Node may emit an experimental warning. Production runs without this flag.
- Integration tests use a fixed loopback URI for `quickkart_test`. They ignore the application's database URI. Each transaction test creates a uniquely named collection, verifies isolation and the external result, ends the session and drops only that collection. Authentication tests use a separate unique `quickkart_test_<random>` database and Redis key prefix. Cleanup checks the exact database name before dropping only the three test collections.

## Product startup

The API creates the product collection with a MongoDB validator and awaits index creation before listening. See [product constraints and migration](DATABASE.md#products) if a pre-existing development collection prevents startup. Product tests use unique `quickkart_test_<random>` databases and remove only the exact generated database after verification. No additional runtime environment keys are required.

## Inventory operations

Startup verifies inventory validators and indexes before accepting traffic. Use the configured loopback replica-set URI when running commands on the host. No new environment keys are needed. Inventory tests use disposable, name-checked databases. See [inventory operations](INVENTORY.md) before writing to an existing database.

| Command from backend | Effect |
|---|---|
| `npm run inventory:backfill -- --dry-run` | Read-only preview of missing buckets |
| `npm run inventory:backfill` | Insert only missing zero general buckets |
| `npm run seed:inventory` | Development only, temporary ADMIN_EMAIL, optional repeated `-- --legacy-id=<productId>` for verified old demos |
| `npm run inventory:reconcile` | Read-only snapshot report, exit 2 on discrepancies |

## Flash sale operations

Use the existing API and replica set. The API starts its own bounded scanner, waits ten seconds between passes and stops on shutdown. No new environment variables, background service or dependencies are required. Startup extends the exact Phase 05 movement validator via collMod and verifies new indexes. For older installations review [database migration](DATABASE.md#flashsales).

| Command from backend | Effect |
|---|---|
| `npm run flash-sales:reconcile -- --dry-run` | Preview one lifecycle batch |
| `npm run flash-sales:reconcile` | Process one batch of due activations and returns |
| `npm run seed:flash-sales -- --dry-run` | Preview up to three development sale slots |
| `npm run seed:flash-sales` | Schedule eligible marked demos with temporary ADMIN_EMAIL |
| `npm run seed:flash-sales -- --short` | One independent 60-second demo, supports an additional --dry-run |

Use [the PowerShell workflow](FLASH_SALES.md) for prerequisites and verification. Inventory reconciliation remains read-only.

## Troubleshooting

| Symptom | Checks |
|---|---|
| Docker daemon unreachable | Start Docker Desktop with Linux containers and verify both client and server in `docker version`. |
| API port conflict | Run `docker compose ps`. Stop the containerized API before using the host runner. For other projects occupying a data port, coordinate the loopback mapping, host settings and isolated test fixture. |
| MongoDB unhealthy | Inspect `docker compose logs --tail 80 mongo` and `docker compose exec mongo mongosh --quiet --eval "rs.status()"`. Verify `rs0`, member `mongo:27017` and PRIMARY. Review an incompatible existing configuration before changing it. |
| Host cannot select primary | Check the published port with `docker compose port mongo 27017`. Confirm the host URI includes both query parameters and a database. A standalone mongod cannot provide the required transactions. |
| Readiness degraded | Check `docker compose exec redis redis-cli ping` for PONG and inspect `docker compose logs --tail 80 redis`. Check readiness again after the retry cooldown. |
| Startup fails before listening | Review named configuration failures or database connection attempts in logs. Check the working directory, Node version and any inherited shell overrides. |
| Windows watch or startup test reports EPERM | Confirm the terminal permits Node child processes. The watcher and startup test each launch a separate Node process. |

Check [the API contract](API.md) for response fields and [testing](TESTING.md) for later acceptance work.
