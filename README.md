# OrderFlow API

Backend-only order-management API built with NestJS, TypeScript, Prisma, PostgreSQL, Redis and BullMQ. The project demonstrates a Transactional Outbox dispatcher and an idempotent notification worker.

## Current scope

Implemented in the current branch:

- NestJS application foundation, environment validation and Swagger.
- Prisma schema and migrations for users, orders, order items, notifications and outbox events.
- PostgreSQL as the source of truth.
- Internal order creation with decimal totals and atomic persistence of orders, items and `ORDER_CREATED` events.
- Redis connection infrastructure and BullMQ notification queue.
- Transactional Outbox append service, polling dispatcher, row reservation with `FOR UPDATE SKIP LOCKED`, leases and publication retries.
- Notification worker with database-level idempotency through the unique `Notification.sourceEventId` constraint.
- Health endpoint and automated unit, HTTP E2E and infrastructure integration tests.
- GitHub Actions pipeline for lint, tests, migrations and production build.

`CreateOrderService.execute(userId, input)` takes an active user ID and item prices from a trusted internal caller. Authentication, Orders REST endpoints and notification queries are still pending.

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
Copy-Item .env.example .env
npm ci
docker compose up -d
npm run prisma:generate
npx prisma migrate deploy
npm run start:dev
```

The API listens on `http://localhost:3000`.

## HTTP endpoints

- Swagger UI: `http://localhost:3000/api/docs`
- Health check: `GET http://localhost:3000/api/health`

The health endpoint reports dependency availability. It is an operational diagnostic, not a substitute for automated tests.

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

## Messaging flow

1. A business use case writes its domain record and an `OutboxEvent` within the same Prisma transaction using `OutboxService.append(transaction, input)`.
2. `OutboxDispatcherService` polls eligible rows, reserves them using PostgreSQL row locks and a lease, then publishes a deterministic job to BullMQ.
3. Once BullMQ accepts the job, the dispatcher marks the Outbox row as `PUBLISHED`. This means **published to the queue**, not completed by the worker.
4. `NotificationProcessor` consumes the job and delegates notification creation to `NotificationService`.
5. `Notification.sourceEventId` is unique, making repeated delivery idempotent at the database boundary.

The dispatcher and the worker have separate retry mechanisms: publication retries update the Outbox record; processing retries are managed by BullMQ. See [the architecture notes](docs/architecture.md) for details.

## Automated tests

### Unit tests

```powershell
npm run test:unit
```

### HTTP end-to-end tests

```powershell
npm run test:e2e
```

### Infrastructure integration tests

Use dedicated test instances of PostgreSQL and Redis. Set `DATABASE_URL` and `REDIS_URL` to those instances before running the commands below. The dispatcher can claim any eligible event and the worker can consume any pending notification in the configured queue.

```powershell
npx prisma migrate deploy
npm run test:integration
```

The integration suite verifies health checks, dispatcher concurrency, order creation and rollback, and real BullMQ processing and replay. To run just the order flow, use `npm run test:integration -- test/create-order.integration-spec.ts` in the same isolated environment.

### Lint and build

```powershell
npm run lint
npm run build
```

### Coverage

```powershell
npm run test:cov
```

## Continuous integration

GitHub Actions runs on pushes to `main`, `feat/**` and `fix/**`, on pull requests targeting `main`, and manually through `workflow_dispatch`. It provisions PostgreSQL and Redis service containers, installs the lockfile with `npm ci`, validates Prisma, applies committed migrations, runs lint and all test suites, and builds the application.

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
  modules/orders/         Internal order creation
prisma/
  migrations/             Committed database migrations
  schema.prisma           Relational data model
test/                     HTTP and integration tests
docs/                     Architecture notes
.github/workflows/        Continuous integration
```
