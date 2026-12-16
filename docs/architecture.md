# OrderFlow API Architecture

## Architectural boundaries

- **NestJS** provides HTTP transport, dependency injection, module composition and application lifecycle.
- **PostgreSQL** is the source of truth for relational data, notification records and Outbox events.
- **Prisma** defines the data model, migrations and database access.
- **Redis** provides the backing store for BullMQ and the Redis infrastructure connection.
- **BullMQ** transports asynchronous notification jobs from the dispatcher to the worker.

## Identity and access

Registration normalizes the email and assigns USER. Passwords use asynchronous scrypt with a random 16-byte salt, N=32768, r=8 and p=3. Each login issues a random 32-byte opaque token. Redis maps its SHA-256 digest to the user ID for one hour. Logout removes only the presented session. The guard reloads the active account and role from PostgreSQL on each protected request. An inactive account loses the presented session. Registration and login have separate per-IP Redis counters with a fixed 60-second window. Revisit proxy trust and rate limits before hosting behind a reverse proxy.

## Order creation

`CreateOrderService.execute(userId, input)` accepts an optional description and a non-empty list of items. A trusted caller provides the user ID separately and supplies each product name, positive integer quantity and positive unit price as a decimal string with up to two fractional digits. The service calculates the total using Prisma Decimal and rejects values outside NUMERIC(12,2).

The HTTP controller supplies the authenticated user ID and `PlaceOrderService` resolves product codes against the server catalog. It accepts up to 100 unique item codes. The database retains the item name and price used at checkout. Customer lists are paginated and restricted by owner. Looking up another customer's order returns 404.

## Order request idempotency

`PlaceOrderService` hashes the authenticated user ID and the optional HTTP key together. A second hash covers the description and sorted pairs of product codes and quantities. Looking up the request before resolving catalog prices preserves previous purchases across price changes. A matching retry returns the current order, including the original item prices. A changed request returns 409.

The `order_requests` primary key makes concurrent submissions compete in PostgreSQL. The request row, order, items and creation event share a single transaction. After a uniqueness conflict the losing caller looks up the winning order scoped to the same user. If no matching record exists, the original error propagates. Orders without a key skip this lookup and write. Existing orders need no backfill.

This protects order creation. Worker idempotency separately protects delivery of a given notification event.

## Status changes

A USER can cancel their own PENDING order. ADMIN can move an order from PENDING to PROCESSING and then COMPLETED. The update matches the required previous status and checks ownership for cancellation. A competing write that loses the race returns 409. The same transaction records ORDER_STATUS_CHANGED with the owner, order ID and new status. The worker uses that snapshot even if the order has advanced again. Older events without a status fall back to the current order.

### Operations and history

The admin queue reads only open orders. A Prisma field selection keeps account details, customer IDs and free-text descriptions out of the response. The admin can use a returned ID to request the next status. The conditional update still checks the current state if the queue view has become stale.

Order creation and each transition write an `OrderStatusEntry` in the same transaction as the order and its Outbox event. The actor ID is internal. The owner sees the role recorded at the time, the previous status, the new status and the timestamp. A sequence orders entries even when timestamps match. Historical orders are not backfilled. The history is independent of BullMQ delivery and survives deletion of an actor account with a null actor reference. Deleting the order removes its history.

### Notification inbox

The unread count and list filter by the authenticated owner. Marking a notification as read updates only an unread row belonging to that account. A concurrent or repeated request reads back the first timestamp. Missing and foreign notification IDs both return 404.

## Transactional Outbox

The Outbox prevents the database write and event record from becoming separate operations.

### Order transaction

1. Start a Prisma interactive transaction.
2. Verify the user is active and persist the pending order and its items.
3. Call `OutboxService.append(transaction, input)` with that same client to record `ORDER_CREATED` for the order with `{ userId, orderId }`.
4. Commit the order, items, initial status entry, optional request identity and event together.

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

`MessagingService` publishes `ORDER_CREATED` and `ORDER_STATUS_CHANGED` events to the `notifications` queue. The job payload contains `eventId`, `eventType`, `userId`, `orderId` and an optional `status` snapshot.

`NotificationProcessor` consumes jobs and delegates persistence to `NotificationService`.

A job may be delivered or retried more than once. The consumer therefore uses `Notification.sourceEventId`, protected by a PostgreSQL unique constraint, as the idempotency key. The service checks for an existing notification and handles a concurrent unique-constraint conflict as an already-processed event. This makes the database write idempotent even when queue delivery is repeated.

BullMQ processing retries and Outbox publication retries are separate:

- **Outbox retry:** handles failure to publish a job to Redis/BullMQ and updates the Outbox row.
- **BullMQ retry:** handles failure while processing a job and is configured through the queue's `defaultJobOptions`.

A successful enqueue is not equivalent to successful notification processing. Failed BullMQ jobs are retained according to the queue configuration for inspection.

## Recovery boundaries

The messaging controller requires both SessionGuard and AdminGuard, shared with the admin order queue. Read operations return operational metadata with caching disabled. The overview samples PostgreSQL and Redis independently. Pending counts include scheduled retries, while `oldestReadyAt` excludes future retries.

For manual publication recovery, one conditional update changes only a FAILED row to PENDING, clears its lease and last error and renews its attempt budget. The dispatcher retains the event ID and payload. For processing recovery, BullMQ atomically checks the failed state and requeues the retained job with fresh attempts. This leaves publication state untouched. Both paths preserve the notification uniqueness key.

### Delivery reconciliation

The monitor uses the same snapshot as the ADMIN overview. Each instance records transitions in its local alert set and skips overlapping checks. A failed sample leaves previous alerts open. The next successful sample resolves cleared conditions. Alert state resets on restart. External collection and paging are deployment concerns.

Only supported PUBLISHED events past the grace period without a linked notification are eligible. A UUID cursor moves through batches to avoid starvation behind retained jobs. A Redis lookup error aborts that batch. When a job is absent, a conditional PostgreSQL update rechecks eligibility before scheduling publication. The dispatcher keeps the original event and deterministic job ID. The unique notification key still protects against a late delivery racing with reconciliation. Disabling the dispatcher also disables automatic requeueing.

## Data model

- `User` 1:N `Order`
- `Order` 1:N `OrderItem`
- `Order` 1:N `OrderStatusEntry`
- `Order` 1:0..1 `OrderRequest`
- `User` 1:N `Notification`
- `Order` 1:N `Notification` (optional relation)
- `OutboxEvent` stores integration-event metadata and JSON payloads.
- `Notification.sourceEventId` optionally references one Outbox event and is unique.

Money is represented by PostgreSQL `NUMERIC(12,2)` / Prisma `Decimal`. Business use cases should validate and calculate monetary values on the server rather than trust client-supplied totals.

## Redis responsibilities

Redis backs BullMQ, session lookups and rate counters. Session keys and counters use separate prefixes and expiration times. If session data is lost, users must log in again.

The BullMQ connection is configured separately from the application Redis service because queue workers have different connection requirements from ordinary cache commands.

## Structured logs

The Nest console logger writes JSON to standard output and standard error. Look up `message.requestId` using the server-generated `X-Request-Id` response header. HTTP completion records include the route template, method, status and duration in milliseconds. The middleware excludes raw URLs, headers and bodies. Unexpected HTTP exceptions return a generic 500 and emit a correlated error record without the original exception.

Use `message.eventId` to correlate Outbox publication, scheduled retries, lost leases and worker outcomes. A worker attempt failure can still be retried. The dispatcher stores a generic publication error instead of raw driver text. Redis and BullMQ retain their own operational state separately from application logs.

## Reliability considerations

Use `GET /api/health/live` for process liveness and `GET /api/health` for readiness. Both responses disable caching. The readiness probes run concurrently with two-second deadlines. Concurrent callers share an outstanding probe. A timed-out probe remains unavailable until the underlying operation settles, limiting work queued at the database or Redis driver. The PostgreSQL probe checks table visibility without reading customer data. Schema comparison during integration testing checks migration drift separately.

- PostgreSQL remains the durable source of truth for business state and Outbox records.
- The queue may deliver a job more than once; consumers must remain idempotent.
- Deterministic BullMQ job IDs reduce duplicate enqueueing while a corresponding job is retained, but do not replace database idempotency.
- Dispatcher leases support recovery after process interruption.
- Publication retry exhaustion leaves the Outbox event in `FAILED` for inspection and individual ADMIN retry.
- Production deployment should use durable PostgreSQL backups, protected Redis networking, appropriate persistence/capacity settings, secrets management, monitoring and a deliberate worker scaling strategy.
