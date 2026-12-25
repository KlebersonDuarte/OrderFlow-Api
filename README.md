# OrderFlow API

Backend-only order-management API built with NestJS, TypeScript, Prisma, PostgreSQL, Redis and BullMQ. The project demonstrates a Transactional Outbox dispatcher and an idempotent notification worker.

## Current scope

Implemented in the current branch:

- NestJS application foundation, environment validation and Swagger.
- Prisma schema and migrations for users, orders, order items, notifications and outbox events.
- PostgreSQL as the source of truth.
- Registration, Redis-backed sessions, authenticated product catalog, customer orders and notifications.
- Server-calculated decimal totals, atomic order creation and role-based status changes with Outbox events.
- Redis connection infrastructure and BullMQ notification queue.
- Transactional Outbox append service, polling dispatcher, row reservation with `FOR UPDATE SKIP LOCKED`, leases and publication retries.
- Notification worker with database-level idempotency through the unique `Notification.sourceEventId` constraint.
- Health endpoint and automated unit, HTTP E2E and infrastructure integration tests.
- GitHub Actions pipeline for lint, tests, migrations and production build.

The API derives the customer ID from the current session. Product codes resolve to names and prices in `src/config/product-catalog.ts`. Changes to this file require a new build and leave existing order items unchanged.

## Technology stack

- Node.js 24 LTS and TypeScript
- NestJS 12
- Prisma 7 with PostgreSQL 17
- Redis 7.4 and BullMQ
- Vitest and Supertest
- Docker Compose and GitHub Actions

## Requirements

- Node.js 24
- npm
- Docker Desktop with Docker Compose

## Run locally (Windows PowerShell)

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
npm ci
docker compose up -d --wait
npm run prisma:generate
npx prisma migrate deploy
npm run start:dev
```

The API listens on `http://localhost:3000`.

## HTTP endpoints

- Swagger UI: `http://localhost:3000/api/docs`
- Liveness: `GET http://localhost:3000/api/health/live`
- Readiness: `GET http://localhost:3000/api/health`

Liveness checks that the HTTP process responds. Readiness requires Redis to respond to PING and PostgreSQL to resolve the application tables, including `order_requests` and `order_status_history`. A failed check or a dependency timeout of two seconds returns HTTP 503. If PostgreSQL is reachable but readiness reports it down, confirm the selected database and run `npx prisma migrate status`. Apply the committed migrations before starting a new version.

### Customer workflow

All routes use the `/api` prefix. In Swagger, register and log in, then paste the returned `accessToken` into **Authorize**. Sessions expire after one hour. Registration and login each accept up to 20 requests per IP per minute.

| Method and path | Access and behavior |
| --- | --- |
| `POST /auth/register` | Public. Send name, email and a password of 15–128 characters. Creates a USER. |
| `POST /auth/login` | Public. Send email and password to receive a Bearer token. |
| `GET /auth/me` | Current profile. |
| `POST /auth/logout` | Revoke the current session. |
| `GET /products` | Authenticated catalog with product codes and decimal unit prices. |
| `POST /orders` | Create a pending order for the current user. |
| `GET /orders` and `GET /orders/{id}` | Own orders only. The detail includes item snapshots. |
| `GET /orders/{id}/history` | Own status history, oldest first. Returns the previous and resulting statuses, actor role and timestamp. |
| `PATCH /orders/{id}/status` | Send a target status. A USER can cancel their own pending order. An ADMIN can advance orders one step. |
| `GET /admin/orders` | ADMIN only. View open orders oldest first, with optional `status=PENDING` or `status=PROCESSING` and exact `code` filters. |
| `GET /notifications` | Own notifications. Use `read=true` or `read=false` to filter by read state. |
| `GET /notifications/unread-count` | Number of unread notifications across all pages, returned as `{"count":2}`. |
| `PATCH /notifications/{id}/read` | Mark an owned notification as read. Repeated calls preserve the first `readAt` value. |

Order and notification lists accept `page` and `pageSize`, defaulting to 1 and 20 with up to 100 records per page. Submit each product code once. Prices, totals, owner IDs and status are rejected in creation requests.

```json
{
  "items": [
    { "productCode": "KEYBOARD", "quantity": 2 },
    { "productCode": "MOUSE", "quantity": 1 }
  ]
}
```

With the example catalog the expected total is `"300.90"`. To cancel, send `{"status":"CANCELED"}` to the status route while the order is pending. A separately provisioned ADMIN may advance `PENDING → PROCESSING → COMPLETED`. The test suite provisions its own administrator in the isolated database. No public role assignment endpoint exists.

The admin queue uses the same pagination as the customer list. It includes item names, quantities and prices. Customer IDs, private descriptions and account details are excluded. Copy the order ID into the status route to advance it. Canceled and completed orders leave the queue. The regular `GET /orders` endpoint remains scoped to the current account even for an admin.

The history begins at creation for new orders. Existing orders show only changes recorded after the history migration. An empty history means no recorded changes. Use the order detail for the current status.

### Retrying order creation

Set the optional `Idempotency-Key` header on `POST /api/orders`. Generate a new UUID for each intended purchase and reuse it only when retrying that purchase. A key is case-sensitive and accepts 1–128 letters (ASCII), digits, dots, underscores, colons or hyphens.

| Request | Result |
| --- | --- |
| First successful request for this user and key | 201 with the new order |
| Same key, description, product codes and quantities, in any item order | 200 with the original order ID, stored prices and current status |
| Same user and key with different order data | 409, no additional order |
| Another user with the same key | Independent purchase |
| Missing key | Each accepted request creates a separate order |

The key remains associated with the order, including after cancellation. Failed transactions leave the key available for retry. Apply the committed migrations before using the header on an existing development database.

## Environment variables

| Variable | Purpose | Example |
|---|---|---|
| `NODE_ENV` | Runtime environment | `development` |
| `PORT` | HTTP port | `3000` |
| `DATABASE_URL` | PostgreSQL connection | `postgresql://...` |
| `REDIS_URL` | Redis connection | `redis://localhost:6379` |
| `OUTBOX_DISPATCHER_ENABLED` | Enables background Outbox polling | `true` |
| `OUTBOX_POLL_INTERVAL_MS` | Dispatcher polling interval | `1000` |

Use `.env.example` as a template. Never commit `.env` or production credentials.

## Database migrations

Apply committed migrations to a database:

```powershell
npx prisma migrate deploy
```

Create a new migration during local development after changing `prisma/schema.prisma`:

```powershell
npm run prisma:migrate -- --name describe_change
```

Validate the schema and regenerate Prisma Client:

```powershell
npm run prisma:validate
npm run prisma:generate
```

### Backup and restore with Docker Compose

#### Scheduled encrypted snapshots

Start PostgreSQL in this project's Compose stack, then run `npm run db:backup:start`. This starts only the backup service, checks the key pair and waits for the first healthy snapshot. The scheduler takes a snapshot on startup and waits `BACKUP_INTERVAL_SECONDS` after each success (default 86400, or 24 hours). Keep Docker and PostgreSQL running. On failure it retries after five minutes. Use `docker compose --profile backup ps` and `docker compose --profile backup logs backup` to monitor it. Stop it with `npm run db:backup:stop`.

The backup service streams a PostgreSQL custom dump directly through age, then publishes the encrypted file under `backups/encrypted/`. The scheduled container mounts only the public recipient directory and the archive directory. The first start generates a private key at `.secrets/identity/orderflow.agekey`. Keep a secure offline copy of this key separately from the archives. The private key and backup directory are ignored by Git. The scheduler never deletes older backups. Monitor free space and plan off-device copies.

To restore a **trusted** encrypted archive, place it in `backups/encrypted/` and pass just the filename. The temporary restore container mounts the private key directory read-only, checks the archive before creating a database, and imports into a new `orderflow_restore_*` database. The API connection remains unchanged.

```powershell
npm.cmd run db:restore:encrypted -- "orderflow-<timestamp>-<uuid>.dump.age"
```

#### Manual unencrypted export

With the project's PostgreSQL service running, `npm run db:backup` uses the container's database and user to produce a custom-format archive and SHA-256 sidecar in the ignored `backups/` directory. It targets the Compose service, independent of `DATABASE_URL`. Keep both files together. Restrict access to this directory and store encrypted copies off the host. An archive without a checksum is incomplete.

To restore a trusted archive, use the path printed by the backup command:

```powershell
npm.cmd run db:restore -- ".\backups\orderflow-<uuid>.dump"
```

Restore verifies the checksum before creating a new `orderflow_restore_*` database. It imports in a single transaction, without restoring role ownership or grants. It never changes the running API's connection or overwrites an existing database. A failed import can leave an empty database. Verify the recovered data and permissions before any cutover. A checksum detects corruption but cannot authenticate a source. This logical backup excludes Redis, cluster roles and changes made after the snapshot.

Run `npm run test:backup` for a disposable rehearsal with synthetic records. It verifies two scheduled encrypted snapshots and a manual export, compares the restored tables, checks the history sequence and schema, and rejects damaged files. It does not access the development database.

## Messaging flow

1. A business use case writes its domain record and an `OutboxEvent` within the same Prisma transaction using `OutboxService.append(transaction, input)`.
2. `OutboxDispatcherService` polls eligible rows, reserves them using PostgreSQL row locks and a lease, then publishes a deterministic job to BullMQ.
3. Once BullMQ accepts the job, the dispatcher marks the Outbox row as `PUBLISHED`. This means **published to the queue**, not completed by the worker.
4. `NotificationProcessor` consumes the job and delegates notification creation to `NotificationService`.
5. `Notification.sourceEventId` is unique, making repeated delivery idempotent at the database boundary.

The dispatcher and the worker have separate retry mechanisms: publication retries update the Outbox record; processing retries are managed by BullMQ. See [the architecture notes](docs/architecture.md) for details.

### Monitoring and recovery

The application emits JSON logs. Match a response's `X-Request-Id` to `message.requestId` and follow delivery records by `message.eventId`. Keep access to logs restricted. Successful manual retries record the internal administrator ID.

Use an active ADMIN session for the following routes. Failure lists support `page` and `pageSize` (maximum 100). They omit payloads, raw errors and customer information.

| Request | Purpose |
| --- | --- |
| `GET /api/admin/messaging` | Inspect pending, processing and failed publication counts, expired leases, oldest ready time, queue pause state and job counts. |
| `GET /api/admin/messaging/outbox/failed` | Find a failed publication by its `id`. |
| `POST /api/admin/messaging/outbox/{eventId}/retry` | Return a failed publication to PENDING for the dispatcher. |
| `GET /api/admin/messaging/notifications/failed` | Find a failed worker job by its `eventId`. |
| `POST /api/admin/messaging/notifications/{eventId}/retry` | Retry the retained failed job using its original event. |

Investigate the cause before retrying. Check dependency readiness, dispatcher configuration, queue pause state and worker logs. Send a single POST without a body to the affected stage. HTTP 202 acknowledges scheduling. Check the queue again and look for a notification creation or duplicate log. A missing record returns 404 and an incompatible state returns 409. Expired leases are recovered by the dispatcher. Jobs without a valid matching event ID require separate investigation.

Counts reflect the state when queried. Completed jobs expire according to BullMQ retention. The overview also reports current `alerts`. The background monitor emits JSON records on state changes. Monitor `/api/health` independently to detect a stopped process.

To enable external alerts, inject `ALERT_WEBHOOK_URL` as a secret in the API environment or the ignored local `.env` and restart the API. Use a trusted HTTPS receiver accepting JSON POSTs. Do not put credentials in the URL user-info field. Redirects are rejected. The sender stays disabled if the URL is blank or `NODE_ENV=test`.

The receiver gets `id`, `service` (`orderflow-api`), `code`, `state` (`opened` or `resolved`) and an ISO timestamp. Deduplicate by the `Idempotency-Key` header, which matches `id`. The sender tries up to three times on network errors, 408, 429 and 5xx responses, with a three-second timeout per attempt. Exhaustion emits `messaging.webhook_failed` without exposing the destination or response. Delivery is best effort per API process. While sending, only the latest pending state per code is retained. Pending alerts do not survive restarts.

| Alert code | Check |
| --- | --- |
| `OUTBOX_FAILED`, `NOTIFICATION_FAILED` | Review the corresponding failure list before retrying. |
| `LEASE_EXPIRED`, `OUTBOX_DELAYED` | Inspect dispatcher availability and publication throughput. |
| `QUEUE_PAUSED`, `DELIVERY_OVERDUE` | Check the queue, worker logs and Redis connectivity. |
| `MONITOR_STALLED`, `MONITOR_FAILED` | The previous sample is still running or a check failed. These monitor errors appear in logs. |

### Recovery after Redis data loss

The monitor samples every 30 seconds by default. Set `MESSAGING_MONITOR_INTERVAL_MS=0` to disable periodic checks or choose 1000–3600000 ms. `MESSAGING_STALE_AFTER_MS` controls the grace period for late deliveries and pending publication alerts, default 60000 ms (range 1000–86400000).

With the dispatcher enabled, the monitor checks up to 25 overdue published events per cycle. An event without a notification or a Redis job returns to PENDING for normal publication. Existing failed jobs still require a deliberate retry. Sessions lost with Redis require a new login. Rate-limit counters also start over. Recovery depends on the original PostgreSQL records.

Run `npm run test:redis-recovery` to publish 26 orders to a paused queue and restart the compiled app with a fresh Redis instance, preserving the temporary PostgreSQL database. The drill verifies automatic delivery, alert resolution and the customer's unread count. Both Redis instances are disposable.

## Automated tests

### Full local verification

After `npm ci`, start Docker Desktop with Compose support for `!override`. From the repository root on Windows, run:

```powershell
npm.cmd run verify
```

This command uses disposable PostgreSQL and Redis instances. It validates Prisma, generates the client, applies migrations, checks for schema drift, typechecks the application and tests, runs lint and all three test suites, then builds the application. It stops at the first failure and tears down the temporary Compose project. No local `.env` is required. For a filtered integration run, use `test:isolated` below.

### Local order load test

Run `npm run test:load` with Docker Desktop running. This starts an isolated database and queue, builds the app, then listens on a random loopback port. The script accepts no target URL. Sixteen test customers sign in before timing begins.

Each stage runs 10 purchases per client at 1, 8 and 16 concurrent clients. A purchase makes three sequential HTTP requests to create an order, replay the same key and read the order. The JSON output reports throughput and nearest-rank p50, p95 and p99 latency in milliseconds. The test fails on unexpected responses, mismatched order IDs or totals, duplicate records or incomplete delivery within the 60-second drain window.

The load generator and application share one Node process with routine logs disabled. Compare repeated runs on the same machine. This short closed-loop test does not establish production capacity.

The initial regression targets in `scripts/load-goals.mjs` apply to the 16-client stage across all three request types. The run must sustain at least 100 requests/s with p95 at or below 500 ms. Publication and delivery of every order must finish within 30 seconds of the final stage. Any incorrect response or missing delivery fails the run. These are CI thresholds, not a production SLA. Revisit them after measuring representative traffic on the intended host.

### Unit tests

```powershell
npm run test:unit
```

### HTTP end-to-end tests

```powershell
npm run test:e2e
```

### Infrastructure integration tests

For a local run, start Docker Desktop and use Compose with support for `!override`. Run either command from the repository root after installing dependencies.

```powershell
npm run test:isolated
npm run test:isolated -- test/orders-http.integration-spec.ts
```

Each run creates a temporary Compose project with separate volumes and dynamic loopback ports, generates Prisma Client, deploys all committed migrations and compares the resulting database with the Prisma schema. It runs the integration suite or the selected file and tears down its own project on success or failure. No local environment file is required for this command.

#### Using existing test services or CI

Use dedicated test instances of PostgreSQL and Redis. Set `DATABASE_URL` and `REDIS_URL` to those instances before running the commands below. The dispatcher can claim any eligible event and the worker can consume any pending notification in the configured queue.

```powershell
npx prisma migrate deploy
npm run test:integration
```

The integration suite verifies health checks, dispatcher concurrency, order creation and rollback, and real BullMQ processing and replay. To run just the order flow, use `npm run test:integration -- test/create-order.integration-spec.ts` in the same isolated environment.

### Typecheck, lint and build

```powershell
npm run typecheck
npm run lint
npm run build
```

### Coverage

```powershell
npm run test:cov
```

## Continuous integration

GitHub Actions runs on pushes to `main`, `feat/**` and `fix/**`, on pull requests targeting `main`, and manually through `workflow_dispatch`. It provisions PostgreSQL and Redis service containers, installs the lockfile with `npm ci`, validates Prisma, applies committed migrations, checks for schema drift, typechecks the application and tests, runs lint and all test suites, and builds the application.

A separate CI job runs the isolated backup, order load and Redis recovery drills, including the performance targets above.

## Infrastructure

| Service | Local address | Responsibility |
|---|---|---|
| PostgreSQL 17 | `localhost:5432` | Persistent relational data and Outbox |
| Redis 7.4 | `localhost:6379` | BullMQ queue storage and Redis infrastructure |

The Compose configuration is intended for local development. Production persistence, capacity, authentication, network access and monitoring must be configured for the target hosting platform.

## Project structure

```text
src/
  config/                 Environment validation
  database/               Prisma module and service
  health/                  Health endpoint
  infrastructure/redis/   Redis connection module and service
  modules/messaging/      Outbox, dispatcher, producer and notification worker
  modules/auth/           Registration, login, session and rate guards
  modules/orders/         Catalog, order creation, reads and status changes
  modules/notifications/  Customer notification queries
prisma/
  migrations/             Committed database migrations
  schema.prisma           Relational data model
test/                     HTTP and integration tests
docs/                     Architecture notes
.github/workflows/        Continuous integration
```

## License

The code is available under the [Apache License 2.0](LICENSE). You may use, change and share it, as long as you keep the license and the [credit to the author](NOTICE).
