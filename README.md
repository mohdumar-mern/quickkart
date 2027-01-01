# QuickKart

**Under development · Phase 06 · Flash sales and inventory settlement**

QuickKart is a flash-sale and inventory platform under development. Express serves health checks, customer registration, login, current user, refresh rotation and logout. Visitors can search active products. Admins can create, edit, archive, restore and inspect products. MongoDB owns sessions and Redis shares rate limits across instances. Admins can adjust general stock, inspect movements, schedule discounted sales and cancel upcoming campaigns. Visitors can browse [flash sales](http://127.0.0.1:3000/api/v1/flash-sales). Ordering, workers, frontend and load tests remain planned.

## The problem

A sale has one unit left. Two customers reserve it at once, one connection times out and a delayed expiration job runs twice. QuickKart's design gives each request a definite outcome and makes every stock change traceable to an order or an admin action.

## Engineering objectives

- Prevent overselling with guarded writes and MongoDB transactions.
- Reserve one unit per customer per sale for ten minutes. Resolve confirmation, cancellation and expiration exactly once at the inventory level.
- Replay successful requests safely after a lost response.
- Recover missed expiration jobs directly from MongoDB when Redis returns or remains offline.
- Reconcile a controlled test of 10,000 buyers competing for 100 units. This is a planned test, with no measured results yet.

## Planned features

Customers will browse timed discounts, reserve a unit, simulate payment or cancel, and review order history. Admins will also monitor orders and confirmed sales.

## Architecture

A React client will call a versioned Express API behind Nginx. The API and worker will share one modular TypeScript backend. MongoDB will own inventory, orders and retry records. A sale receives stock by transferring units from a product's general bucket. A reservation moves one of those units from available to reserved.

BullMQ will schedule expiration through Redis. A separate scan of pending orders will recover missed deliveries. Both paths use the same conditional state transition, so repeated delivery cannot release the same reservation twice.

| Area | Planned technologies |
|---|---|
| Backend | Node.js active LTS, Express.js, strict TypeScript, Mongoose, Zod, Pino, JWT |
| Data and jobs | MongoDB replica set, Redis, BullMQ |
| Frontend | React, Vite, TypeScript, Tailwind CSS, TanStack Query |
| Verification | Jest, Supertest, k6 |
| Deployment | Docker, Docker Compose, Nginx, GitHub Actions, future Linux VPS |
| Documentation | Markdown, Mermaid, OpenAPI 3.1 |

## Run locally

Use Docker Desktop in Linux container mode or Docker Engine with modern Compose supporting `--wait` and optional dependencies. For host development use Node.js **26.15.1** from [.nvmrc](.nvmrc) and npm 11. Node 26 is the [active LTS line](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json) selected for this phase. Commands below start in the repository root. Choose one API workflow at a time.

### Full stack in Compose

```sh
npm --prefix backend run env:setup
docker compose config --quiet
docker compose up -d --build --wait --wait-timeout 120
docker compose ps
```

Open [liveness](http://127.0.0.1:3000/health) and [readiness](http://127.0.0.1:3000/health/ready). The first step uses Node and npm to generate an ignored `backend/.env` with a random signing key. Repeating it preserves existing values. Compose overrides the host addresses with its internal service names. Avoid printing resolved Compose configuration because it includes credentials. Use `docker compose stop` to stop the project while retaining data.

### API on the host

If the containerized API is running, stop it with `docker compose stop api` to free port 3000. Run the following in PowerShell.

```powershell
docker compose up -d --wait --wait-timeout 120 mongo redis
Set-Location backend
npm ci
npm run env:setup
npm run dev
```

On Linux or macOS use `cd backend` for the directory change. The development runner watches TypeScript and uses readable logs. To exercise the production build, stop the watcher, run `npm run build` from `backend/`, set `NODE_ENV=production` in the shell and run `npm start`. The container starts the compiled server directly as a non-root user.

### Try authentication

Import the [Postman collection](docs/postman/QuickKart.postman_collection.json) and [local environment](docs/postman/QuickKart.local.postman_environment.json). Set a fresh test email and password locally. Follow the [authentication guide](docs/AUTHENTICATION.md) for refresh rotation, CSRF, operator provisioning and manual tests. To correct an existing administrator password, run `npm run admin:reset-password` from `backend/` in an interactive terminal. See the [PowerShell reset instructions](docs/AUTHENTICATION.md#reset-an-administrator-password). Every auth POST requires a trusted Origin header. Keep access tokens in memory and let the cookie jar handle refresh tokens.

### Try the catalog

Browse [active products](http://127.0.0.1:3000/api/v1/products) or [search by prefix](http://127.0.0.1:3000/api/v1/products?search=iphone&sortBy=price&sortOrder=asc). The list starts empty on a fresh database. Use an existing active ADMIN and run `npm run seed:products` from `backend/` with a temporary `ADMIN_EMAIL` in development. See [product setup and Postman sequence](docs/PRODUCTS.md). Prices use integer INR paise. New products start with zero general stock. Public `available` is null until an older product has a bucket.

### Flash sales

The API scans MongoDB on startup and ten seconds after each completed pass. From `backend/`, preview due work with `npm run flash-sales:reconcile -- --dry-run` or process one batch with `npm run flash-sales:reconcile`. Preview optional development demos with `npm run seed:flash-sales -- --dry-run` after setting ADMIN_EMAIL and preparing eligible stock. See [flash sales](docs/FLASH_SALES.md) for the short demo and Postman sequence.

### Inventory

From `backend/`, preview existing products with `npm run inventory:backfill -- --dry-run`. Review the target and counts before applying `npm run inventory:backfill`. Run `npm run inventory:reconcile` to verify balances. Optional `npm run seed:inventory` adds development demo stock once. See the [operator guide and Postman workflow](docs/INVENTORY.md) for prerequisites and Phase 04 demo selection. Startup never backfills or seeds products.

### Checks and diagnostics

Run these commands from `backend/` after `npm ci`. Unit tests run without services. Integration, combined and coverage runs require the two Compose data services.

```sh
npm run format:check
npm run lint
npm run typecheck
npm run test:unit
npm run build
npm run test:integration
npm test
npm run test:coverage
```

`GET /health` returns 200 while the process is alive. `GET /health/ready` returns 200 with `ready` or `degraded` when only Redis is down. An unavailable MongoDB primary or shutdown produces 503 while the listener remains reachable. The default versioned aliases are `/api/v1/health` and `/api/v1/health/ready`.

If startup stalls, check `docker version`, `docker compose ps` and `docker compose logs --tail 80 mongo redis api` from the root. The MongoDB host URI must use `127.0.0.1:27019` with `replicaSet=rs0&directConnection=true`. Verify election with `docker compose exec mongo mongosh --quiet --eval "db.hello().isWritablePrimary"`. See [development and troubleshooting](docs/DEVELOPMENT.md) for environment settings, recovery and design decisions.

## Documentation

| Start here | Purpose |
|---|---|
| [Product requirements](docs/PRD.md) | Users, scope and acceptance criteria |
| [Products](docs/PRODUCTS.md) | Catalog, admin operations, seed data and Postman sequence |
| [Authentication](docs/AUTHENTICATION.md) | Sessions, role checks, security decisions and Postman instructions |
| [Business rules](docs/BUSINESS_RULES.md) | Stock accounting, sale windows and order decisions |
| [High-level design](docs/HLD.md) | Components, deployment and failure handling |
| [Flash sales](docs/FLASH_SALES.md) | Scheduling, cancellation, recovery and paired transfers |
| [Inventory](docs/INVENTORY.md) | Adjustments, replay, backfill, seed and reconciliation |
| [Low-level design](docs/LLD.md) | Reservation, retry and recovery algorithms |
| [Database design](docs/DATABASE.md) | Collections, indexes and worked inventory example |
| [REST API and OpenAPI draft](docs/API.md) | Routes, payloads, errors and replay behavior |
| [Testing strategy](docs/TESTING.md) | Race tests, failure injection and reproducible workload |
| [Development guide](docs/DEVELOPMENT.md) | Host and container networking, diagnostics and configuration |
| [Three-day roadmap](docs/ROADMAP.md) | Priorities and implementation milestones |
| [Agent instructions](AGENTS.md) | Repository conventions and verification expectations |
