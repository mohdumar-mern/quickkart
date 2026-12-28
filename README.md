# QuickKart

**Under development · Phase 01 · Planning and technical documentation**

QuickKart is a proposed flash-sale and inventory platform. The project will demonstrate how a backend can accept concurrent orders for limited stock, survive retries and recover reservations after interrupted background work. The application, development environment and benchmarks have yet to be implemented.

## The problem

A sale has one unit left. Two customers reserve it at once, one connection times out and a delayed expiration job runs twice. QuickKart's design gives each request a definite outcome and makes every stock change traceable to an order or an admin action.

## Engineering objectives

- Prevent overselling with guarded writes and MongoDB transactions.
- Reserve one unit per customer per sale for ten minutes. Resolve confirmation, cancellation and expiration exactly once at the inventory level.
- Replay successful requests safely after a lost response.
- Recover missed expiration jobs directly from MongoDB when Redis returns or remains offline.
- Reconcile a controlled test of 10,000 buyers competing for 100 units. This is a planned test, with no measured results yet.

## Planned features

Customers will browse products and timed discounts, authenticate, reserve a unit, simulate payment or cancel, and review order history. Admins will manage products, adjust stock, allocate sale inventory, inspect movements and monitor orders and confirmed sales.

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

The [Node.js release schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json) places Node.js 26 in Active LTS for December 2026. Recheck the schedule and pin a supported patch when bootstrapping. There are no configured project commands yet.

## Documentation

| Start here | Purpose |
|---|---|
| [Product requirements](docs/PRD.md) | Users, scope and acceptance criteria |
| [Business rules](docs/BUSINESS_RULES.md) | Stock accounting, sale windows and order decisions |
| [High-level design](docs/HLD.md) | Components, deployment and failure handling |
| [Low-level design](docs/LLD.md) | Reservation, retry and recovery algorithms |
| [Database design](docs/DATABASE.md) | Collections, indexes and worked inventory example |
| [REST API and OpenAPI draft](docs/API.md) | Routes, payloads, errors and replay behavior |
| [Testing strategy](docs/TESTING.md) | Race tests, failure injection and reproducible workload |
| [Three-day roadmap](docs/ROADMAP.md) | Priorities and implementation milestones |
| [Agent instructions](AGENTS.md) | Repository conventions and verification expectations |
