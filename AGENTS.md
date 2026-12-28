# Working on QuickKart

QuickKart is a flash-sale and inventory platform. Its primary engineering objective is correct stock and order processing under concurrency, retries and interrupted work. Start with the [README](README.md), [business rules](docs/BUSINESS_RULES.md) and documents relevant to the requested change.

## Before editing

- Inspect the current workspace, applicable instructions, Git status, relevant code, tests, manifests and configuration. Distinguish plans in the documentation from working features.
- Implement the requested scope. Preserve unrelated edits, untracked files and existing user choices. Avoid broad formatting, renames, placeholder files and speculative scaffolding.
- Check actual configured scripts and tooling before running or documenting commands. Never invent a command, a passing check, an implementation claim or a benchmark result.

## Architecture and TypeScript

- Keep one modular monolith with feature-based modules and shared domain logic for the API and worker. Controllers translate HTTP, services enforce business rules and persistence functions perform explicit queries.
- Keep models private to their feature. Call exported functions across module boundaries. Use direct dependencies unless injection makes a boundary such as time, queue delivery or testing clearer. Avoid generic base repositories and unnecessary service layers.
- Use strict TypeScript. Narrow `unknown` at external boundaries, parse with Zod and use explicit types for public contracts. Avoid unchecked casts, non-null assertions and `any`. Model order states as a closed union and handle them exhaustively.
- Use camelCase for variables, functions and JSON fields, PascalCase for types and React components, UPPER_SNAKE_CASE for domain codes and kebab-case for new backend file names. Follow local conventions in established modules.
- Use descriptive verbs for state changes and consistent suffixes such as `Id`, `At` and `Minor`. Preserve the status names from the [API contract](docs/API.md).

## Data and reliability

- Treat MongoDB as authoritative for stock, sessions, deadlines and idempotency. Redis caches and queue deliveries may disappear or repeat. Never decrement cached stock to authorize a purchase.
- Use UTC instants and server-calculated integer minor units. Validate ranges, schema relationships and resulting counters. Keep indexes and migration steps explicit and verify required uniqueness before traffic.
- Guard stock changes and state transitions with atomic predicates. Commit all dependent writes, including movements and successful key bindings, in one replica-set transaction. Pass the same session to every operation and execute them sequentially.
- Retry transient failures within a bound. Resolve unknown commits by commit retry and durable lookup. Resample time on callback retry. Keep queue calls, HTTP responses and other external side effects outside the transaction.
- Maintain the conservation equations in [DATABASE.md](docs/DATABASE.md). Never use TTL deletion to restore stock. Preserve direct reconciliation and idempotent workers. Follow the [transaction design](docs/LLD.md) when changing lifecycle behavior.

## Errors, observability and security

- Map typed domain errors centrally to stable HTTP status and error codes. Keep expected business rejections distinct from infrastructure failures. Return safe messages with a request ID. Never leak stack traces or raw database errors.
- Use Pino structured events with request or job ID, operation, relevant resource IDs, duration, outcome and retry count. Log unexpected failures with diagnostic context. Redact secrets, cookies, tokens, passwords and sensitive personal data.
- Validate body, route, query and headers. Enforce authenticated identity, role and ownership server-side. Allowlist update fields and query operators. Never trust client-supplied prices, roles or deadlines.
- Use maintained password hashing and JWT libraries. Validate token type, audience, issuer and expiry. Rotate refresh tokens, check session revocation and protect cookie operations from cross-origin requests. Keep secrets outside source control and test artifacts.

## Dependencies and Git

- Follow the existing package manager, lockfile and supported active Node.js LTS. Add a dependency only for a concrete scoped need. Check compatibility, maintenance and security. Keep manifest and lockfile changes together and avoid incidental upgrades.
- Keep diffs focused. Review changed files and untracked additions before handoff. Use Conventional Commits with a meaningful scope when appropriate. Do not commit, push, rewrite history or discard user changes without authorization.

## Verification and definition of done

1. Map the change to an acceptance criterion. Add or update focused tests for the normal path, failure paths and relevant boundary cases.
2. Run relevant configured type, lint, build and test checks. Use Jest and Supertest where configured. Verify transaction, uniqueness and concurrency behavior against a real MongoDB replica set. Exercise BullMQ and Redis for delivery or outage changes.
3. For inventory changes, assert conservation, rollback, duplicate request behavior, last-unit contention and one terminal effect. Follow the [test plan](docs/TESTING.md) for load tests and separate observed results from targets.
4. Update affected requirements, rules, API and OpenAPI schemas, indexes, diagrams, tests, roadmap and README together. For documentation changes check links, examples, state names and cross-document consistency.
5. Inspect the final diff for unrelated edits, secrets and generated files. Report what changed, checks actually run, their outcomes, unverified items, assumptions and remaining risks. State any blocker precisely.
