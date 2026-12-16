# OrderFlow API Architecture

## Architectural boundaries

- **NestJS** provides HTTP transport, dependency injection, module composition and application lifecycle.
- **PostgreSQL** is the source of truth for relational data, notification records and Outbox events.
- **Prisma** defines the data model, migrations and database access.
- **Redis** provides the backing store for BullMQ and the Redis infrastructure connection.
- **BullMQ** transports asynchronous notification jobs from the dispatcher to the worker.

## Internal order creation

`CreateOrderService.execute(userId, input)` accepts an optional description and a non-empty list of items. A trusted caller provides the user ID separately and supplies each product name, positive integer quantity and positive unit price as a decimal string with up to two fractional digits. The service calculates the total using Prisma Decimal and rejects values outside NUMERIC(12,2).

There is no public order endpoint. An HTTP integration will need authenticated ownership and a trusted price source.

## Transactional Outbox

The Outbox prevents the database write and event record from becoming separate operations.

### Order transaction

1. Start a Prisma interactive transaction.
2. Verify the user is active and persist the pending order and its items.
3. Call `OutboxService.append(transaction, input)` with that same client to record `ORDER_CREATED` for the order with `{ userId, orderId }`.
4. Commit the order, items and event together.

Integration tests verify rollback both when PostgreSQL rejects the event insert and when an error occurs after insertion but before commit. A successful transaction leaves a pending event for the dispatcher. The order service never publishes directly to Redis.

## Dispatcher and publication

`OutboxDispatcherService` polls periodically when `OUTBOX_DISPATCHER_ENABLED` is enabled. The interval is controlled by `OUTBOX_POLL_INTERVAL_MS`.

For each polling cycle it:

1. Selects eligible `PENDING` events and expired `PROCESSING` leases.
2. Reserves rows in PostgreSQL using `FOR UPDATE SKIP LOCKED`, so concurrent dispatcher instances do not claim the same row in the same reservation window.
3. Sets the status to `PROCESSING`, increments the publication attempt count and records `locked_at`.
4. Publishes a BullMQ job using the deterministic ID `outbox-{eventId}`.
5. Marks the Outbox row `PUBLISHED` after the queue accepts the job, and clears the lease.

`PUBLISHED` means accepted by BullMQ; it does **not** mean that the notification worker has completed processing. This distinction keeps queue publication state separate from consumer execution state.

If publication fails, the dispatcher returns the row to `PENDING` with a future `available_at`, applying exponential backoff. After the configured maximum publication attempts, the row becomes `FAILED`. Expired leases allow recovery if a dispatcher exits while holding a reservation.

Relevant defaults are defined in `messaging.constants.ts`: batch size 25, lease duration 30 seconds, maximum 8 publication attempts, base retry delay 1 second, maximum retry delay 60 seconds and polling interval 1 second.

## BullMQ worker and idempotency

`MessagingService` publishes `ORDER_CREATED` and `ORDER_STATUS_CHANGED` events to the `notifications` queue. The job payload contains `eventId`, `eventType`, `userId` and `orderId`.

`NotificationProcessor` consumes jobs and delegates persistence to `NotificationService`.

A job may be delivered or retried more than once. The consumer therefore uses `Notification.sourceEventId`, protected by a PostgreSQL unique constraint, as the idempotency key. The service checks for an existing notification and handles a concurrent unique-constraint conflict as an already-processed event. This makes the database write idempotent even when queue delivery is repeated.

BullMQ processing retries and Outbox publication retries are separate:

- **Outbox retry:** handles failure to publish a job to Redis/BullMQ and updates the Outbox row.
- **BullMQ retry:** handles failure while processing a job and is configured through the queue's `defaultJobOptions`.

A successful enqueue is not equivalent to successful notification processing. Failed BullMQ jobs are retained according to the queue configuration for inspection.

## Data model

- `User` 1:N `Order`
- `Order` 1:N `OrderItem`
- `User` 1:N `Notification`
- `Order` 1:N `Notification` (optional relation)
- `OutboxEvent` stores integration-event metadata and JSON payloads.
- `Notification.sourceEventId` optionally references one Outbox event and is unique.

Money is represented by PostgreSQL `NUMERIC(12,2)` / Prisma `Decimal`. Business use cases should validate and calculate monetary values on the server rather than trust client-supplied totals.

## Redis responsibilities

Redis is currently used as BullMQ's queue backend. The Redis module also provides an application-level Redis connection abstraction for future cache use cases. Cache behavior should be added only alongside a concrete read path, with explicit key namespacing, TTL and invalidation rules.

The BullMQ connection is configured separately from the application Redis service because queue workers have different connection requirements from ordinary cache commands.

## Reliability considerations

- PostgreSQL remains the durable source of truth for business state and Outbox records.
- The queue may deliver a job more than once; consumers must remain idempotent.
- Deterministic BullMQ job IDs reduce duplicate enqueueing while a corresponding job is retained, but do not replace database idempotency.
- Dispatcher leases support recovery after process interruption.
- Publication retry exhaustion leaves the Outbox event in `FAILED` for operational inspection and future replay tooling.
- Production deployment should use durable PostgreSQL backups, protected Redis networking, appropriate persistence/capacity settings, secrets management, monitoring and a deliberate worker scaling strategy.
