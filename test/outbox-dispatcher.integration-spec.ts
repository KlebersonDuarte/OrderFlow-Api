import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { environmentSchema } from '../src/config/env.validation';
import { PrismaModule } from '../src/database/prisma.module';
import { PrismaService } from '../src/database/prisma.service';
import { MessagingModule } from '../src/modules/messaging/messaging.module';
import { NOTIFICATIONS_QUEUE } from '../src/modules/messaging/messaging.constants';
import { MessagingService, OrderNotificationJob } from '../src/modules/messaging/messaging.service';
import { OutboxDispatcherService } from '../src/modules/messaging/outbox-dispatcher.service';

describe('Outbox dispatcher (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let queue: Queue<OrderNotificationJob>;
  let dispatcher: OutboxDispatcherService;
  let configService: ConfigService;
  let messagingService: MessagingService;
  let eventId: string | undefined;
  let previousDispatcherSetting: string | undefined;

  beforeAll(async () => {
    previousDispatcherSetting = process.env.OUTBOX_DISPATCHER_ENABLED;
    process.env.OUTBOX_DISPATCHER_ENABLED = 'false';

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          envFilePath: ['.env.local', '.env'],
          validationSchema: environmentSchema,
          validationOptions: {
            libraryOptions: { abortEarly: false },
          },
        }),
        PrismaModule,
        MessagingModule,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    prisma = app.get(PrismaService);
    queue = app.get<Queue<OrderNotificationJob>>(getQueueToken(NOTIFICATIONS_QUEUE));
    dispatcher = app.get(OutboxDispatcherService);
    configService = app.get(ConfigService);
    messagingService = app.get(MessagingService);
  }, 30_000);

  afterEach(async () => {
    if (!eventId) return;

    const job = await queue.getJob(`outbox-${eventId}`);
    if (job) await job.remove();

    await prisma.outboxEvent.deleteMany({ where: { id: eventId } });
    eventId = undefined;
  });

  afterAll(async () => {
    if (app) await app.close();

    if (previousDispatcherSetting === undefined) {
      delete process.env.OUTBOX_DISPATCHER_ENABLED;
    } else {
      process.env.OUTBOX_DISPATCHER_ENABLED = previousDispatcherSetting;
    }
  });

  it('publishes one job when two dispatcher instances race for the same event', async () => {
    const userId = randomUUID();
    const orderId = randomUUID();
    const event = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'order',
        aggregateId: orderId,
        eventType: 'ORDER_CREATED',
        payload: { userId, orderId },
      },
    });
    eventId = event.id;

    const secondDispatcher = new OutboxDispatcherService(
      configService,
      prisma,
      messagingService,
    );

    const [firstResult, secondResult] = await Promise.all([
      dispatcher.dispatchPendingEvents(),
      secondDispatcher.dispatchPendingEvents(),
    ]);

    expect(firstResult.published + secondResult.published).toBe(1);

    const persistedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });
    expect(persistedEvent?.status).toBe('PUBLISHED');

    const job = await queue.getJob(`outbox-${event.id}`);
    expect(job).toBeDefined();
    expect(job?.data).toMatchObject({
      eventId: event.id,
      eventType: 'ORDER_CREATED',
      userId,
      orderId,
    });
  });
});
