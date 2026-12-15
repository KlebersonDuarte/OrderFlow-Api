import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { environmentSchema } from '../src/config/env.validation';
import { PrismaModule } from '../src/database/prisma.module';
import { PrismaService } from '../src/database/prisma.service';
import { MessagingService } from '../src/modules/messaging/messaging.service';
import { OutboxDispatcherService } from '../src/modules/messaging/outbox-dispatcher.service';

describe('Outbox dispatcher (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let dispatcher: OutboxDispatcherService;
  let configService: ConfigService;
  let eventId: string | undefined;
  let previousDispatcherSetting: string | undefined;

  const publishOutboxEvent = vi.fn().mockResolvedValue(undefined);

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
      ],
      providers: [
        OutboxDispatcherService,
        {
          provide: MessagingService,
          useValue: { publishOutboxEvent },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    prisma = app.get(PrismaService);
    dispatcher = app.get(OutboxDispatcherService);
    configService = app.get(ConfigService);
  }, 30_000);

  afterEach(async () => {
    if (eventId) {
      await prisma.outboxEvent.deleteMany({ where: { id: eventId } });
      eventId = undefined;
    }

    publishOutboxEvent.mockClear();
  });

  afterAll(async () => {
    if (app) await app.close();

    if (previousDispatcherSetting === undefined) {
      delete process.env.OUTBOX_DISPATCHER_ENABLED;
    } else {
      process.env.OUTBOX_DISPATCHER_ENABLED = previousDispatcherSetting;
    }
  });

  it('claims and publishes an outbox event only once when two dispatchers race', async () => {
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
      app.get(MessagingService),
    );

    const [firstResult, secondResult] = await Promise.all([
      dispatcher.dispatchPendingEvents(),
      secondDispatcher.dispatchPendingEvents(),
    ]);

    expect(firstResult.published + secondResult.published).toBe(1);
    expect(publishOutboxEvent).toHaveBeenCalledTimes(1);
    expect(publishOutboxEvent).toHaveBeenCalledWith({
      id: event.id,
      eventType: 'ORDER_CREATED',
      payload: { userId, orderId },
      attempts: 1,
      lockedAt: expect.any(Date),
    });

    const persistedEvent = await prisma.outboxEvent.findUnique({
      where: { id: event.id },
    });
    expect(persistedEvent?.status).toBe('PUBLISHED');
    expect(persistedEvent?.attempts).toBe(1);
  });
});
