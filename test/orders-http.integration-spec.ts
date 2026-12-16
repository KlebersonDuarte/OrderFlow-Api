import { INestApplication } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureHttp } from '../src/configure-http';
import { PrismaService } from '../src/database/prisma.service';
import { NOTIFICATIONS_QUEUE } from '../src/modules/messaging/messaging.constants';
import { OutboxDispatcherService } from '../src/modules/messaging/outbox-dispatcher.service';

vi.hoisted(() => vi.stubEnv('OUTBOX_DISPATCHER_ENABLED', 'false'));

const keyboard = { productCode: 'KEYBOARD', quantity: 2 };
const input = { items: [keyboard, { productCode: 'MOUSE', quantity: 1 }] };

describe('Customer orders (HTTP integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let customer: string;
  let other: string;
  const ids: string[] = [];
  const tokens: string[] = [];

  async function register() {
    const http = request(app.getHttpServer());
    const login = { email: `orders-${randomUUID()}@example.test`, password: randomUUID() };
    const user = await http
      .post('/api/auth/register')
      .send({ ...login, name: 'Order test' })
      .expect(201);
    ids.push(user.body.id);
    const session = await http.post('/api/auth/login').send(login).expect(200);
    const bearer = 'Bearer ' + session.body.accessToken;
    tokens.push(bearer);
    return bearer;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureHttp(app);
    await app.init();
    prisma = app.get(PrismaService);
    customer = await register();
    other = await register();
  });

  afterAll(async () => {
    try {
      for (const token of tokens) {
        await request(app.getHttpServer())
          .post('/api/auth/logout')
          .set('Authorization', token)
          .expect(204);
      }
      const userId = { in: ids };
      const orders = await prisma.order.findMany({ where: { userId }, select: { id: true } });
      const where = { aggregateId: { in: orders.map((order) => order.id) } };
      const events = await prisma.outboxEvent.findMany({ where, select: { id: true } });
      const queue = app.get<Queue>(getQueueToken(NOTIFICATIONS_QUEUE));
      for (const event of events) {
        const job = await queue.getJob(`outbox-${event.id}`);
        if (job) {
          await vi.waitFor(async () => expect(await job.getState()).toBe('completed'), {
            timeout: 5000,
          });
          await job.remove();
        }
      }
      await prisma.notification.deleteMany({ where: { userId } });
      await prisma.outboxEvent.deleteMany({ where });
      await prisma.order.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    } finally {
      vi.unstubAllEnvs();
      await app?.close();
    }
  });

  it('requires authentication for products, orders and notifications', async () => {
    const http = request(app.getHttpServer());
    for (const path of ['products', 'orders', `orders/${randomUUID()}`, 'notifications']) {
      await http.get('/api/' + path).expect(401);
    }
    await http.post('/api/orders').send(input).expect(401);
  });

  it('rejects unknown codes, invalid items, overflow and client-controlled fields', async () => {
    const http = request(app.getHttpServer());
    for (const invalid of [
      { items: [] },
      { items: [null] },
      { items: [keyboard, keyboard] },
      { items: [{ ...keyboard, productCode: 'UNKNOWN' }] },
      { items: [{ ...keyboard, quantity: 0 }] },
      { items: [{ ...keyboard, quantity: 1.2 }] },
      { items: [{ ...keyboard, quantity: 2147483647 }] },
      { items: [{ ...keyboard, unitPrice: '0.01' }] },
      { items: [{ ...keyboard, productName: 'Custom' }] },
      { ...input, totalAmount: 1 },
      { ...input, userId: ids[1] },
      { ...input, status: 'COMPLETED' },
    ]) {
      await http.post('/api/orders').set('Authorization', customer).send(invalid).expect(400);
    }
    expect(await prisma.order.count({ where: { userId: { in: ids } } })).toBe(0);
  });

  it('uses catalog prices and scopes orders and notifications to their owner', async () => {
    const http = request(app.getHttpServer());
    const catalog = await http.get('/api/products').set('Authorization', customer).expect(200);
    expect(catalog.body).toContainEqual({
      productCode: 'KEYBOARD',
      productName: 'Teclado',
      unitPrice: '120.50',
    });
    const { body: order } = await http
      .post('/api/orders')
      .set('Authorization', customer)
      .send(input)
      .expect(201);
    expect(order).toMatchObject({ userId: ids[0], status: 'PENDING', totalAmount: '300.90' });
    expect(order.items).toHaveLength(2);
    const path = '/api/orders/' + order.id;
    await http.get(path).set('Authorization', other).expect(404);
    const details = await http.get(path).set('Authorization', customer).expect(200);
    expect(details.body.items).toEqual(expect.arrayContaining(order.items));
    await http.get('/api/orders').set('Authorization', other).expect(200, []);
    const list = await http
      .get('/api/orders?pageSize=1')
      .set('Authorization', customer)
      .expect(200);
    expect(list.body[0].id).toBe(order.id);
    await http.get('/api/orders?page=2&pageSize=1').set('Authorization', customer).expect(200, []);
    await http.get('/api/orders?pageSize=101').set('Authorization', customer).expect(400);
    await http
      .get('/api/orders?userId=' + ids[0])
      .set('Authorization', other)
      .expect(400);

    await app.get(OutboxDispatcherService).dispatchPendingEvents();
    await vi.waitFor(
      async () => {
        const notifications = await http
          .get('/api/notifications')
          .set('Authorization', customer)
          .expect(200);
        expect(notifications.body).toEqual([
          expect.objectContaining({ orderId: order.id, type: 'ORDER_CREATED' }),
        ]);
      },
      { timeout: 8000 },
    );
    await http.get('/api/notifications').set('Authorization', other).expect(200, []);
  });
});
