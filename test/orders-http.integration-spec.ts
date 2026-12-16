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
import { OutboxService } from '../src/modules/messaging/outbox.service';
import { ChangeOrderStatusService } from '../src/modules/orders/change-order-status.service';
import { PlaceOrderService } from '../src/modules/orders/place-order.service';

vi.hoisted(() => vi.stubEnv('OUTBOX_DISPATCHER_ENABLED', 'false'));

const keyboard = { productCode: 'KEYBOARD', quantity: 2 };
const input = { items: [keyboard, { productCode: 'MOUSE', quantity: 1 }] };

describe('Customer orders (HTTP integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let customer: string;
  let other: string;
  let admin: string;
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
    admin = await register();
    await prisma.user.update({ where: { id: ids[2] }, data: { role: 'ADMIN' } });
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

  async function createPendingOrder(): Promise<string> {
    const result = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', customer)
      .send(input)
      .expect(201);
    return result.body.id;
  }

  function change(id: string, token: string, status: string) {
    return request(app.getHttpServer())
      .patch(`/api/orders/${id}/status`)
      .set('Authorization', token)
      .send({ status });
  }

  function history(id: string, token = customer) {
    return request(app.getHttpServer())
      .get(`/api/orders/${id}/history`)
      .set('Authorization', token);
  }

  it('returns the recorded transitions only to the owner, without internal identifiers', async () => {
    const id = await createPendingOrder();
    await request(app.getHttpServer()).get(`/api/orders/${id}/history`).expect(401);
    await history(id, other).expect(404);
    await history(id, admin).expect(404);
    await history(randomUUID()).expect(404);
    await history('invalid').expect(400);
    await change(id, admin, 'PROCESSING').expect(200);
    await change(id, admin, 'COMPLETED').expect(200);

    const { body } = await history(id).expect(200);
    expect(body).toEqual([
      { previousStatus: null, status: 'PENDING', actorRole: 'USER', changedAt: expect.any(String) },
      {
        previousStatus: 'PENDING',
        status: 'PROCESSING',
        actorRole: 'ADMIN',
        changedAt: expect.any(String),
      },
      {
        previousStatus: 'PROCESSING',
        status: 'COMPLETED',
        actorRole: 'ADMIN',
        changedAt: expect.any(String),
      },
    ]);
    const rows = await prisma.orderStatusEntry.findMany({
      where: { orderId: id },
      orderBy: { id: 'asc' },
      select: { actorId: true, changedAt: true },
    });
    expect(rows.map((row) => row.actorId)).toEqual([ids[0], ids[2], ids[2]]);
    rows.forEach((row, index) => expect(row.changedAt.toISOString()).toBe(body[index].changedAt));
  });

  it('does not invent a creation record for a pre-history order', async () => {
    const { id } = await prisma.order.create({
      data: { userId: ids[0], code: 'OF-' + randomUUID().slice(0, 18) },
    });
    await history(id).expect(200, []);
    await change(id, customer, 'CANCELED').expect(200);
    const { body } = await history(id).expect(200);
    expect(body).toEqual([
      {
        previousStatus: 'PENDING',
        status: 'CANCELED',
        actorRole: 'USER',
        changedAt: expect.any(String),
      },
    ]);
  });

  it('only lets a customer cancel their own pending order once', async () => {
    const id = await createPendingOrder();
    await request(app.getHttpServer())
      .patch(`/api/orders/${id}/status`)
      .send({ status: 'CANCELED' })
      .expect(401);
    await change(id, other, 'CANCELED').expect(404);
    await change(id, customer, 'PROCESSING').expect(403);
    await change(id, admin, 'CANCELED').expect(403);
    await change(id, customer, 'PENDING').expect(400);
    await change(id, customer, 'CANCELED').expect(200, { id, status: 'CANCELED' });
    await change(id, customer, 'CANCELED').expect(409);
    await change(id, admin, 'PROCESSING').expect(409);
    const events = await prisma.outboxEvent.findMany({
      where: { aggregateId: id, eventType: 'ORDER_STATUS_CHANGED' },
    });
    expect(events).toHaveLength(1);
    expect(events[0].payload).toEqual({ userId: ids[0], orderId: id, status: 'CANCELED' });
  });

  it('preserves both status snapshots when the admin advances before delivery', async () => {
    const id = await createPendingOrder();
    await change(id, admin, 'COMPLETED').expect(409);
    await change(id, admin, 'PROCESSING').expect(200, { id, status: 'PROCESSING' });
    await change(id, customer, 'CANCELED').expect(409);
    await change(id, admin, 'COMPLETED').expect(200, { id, status: 'COMPLETED' });
    await change(id, admin, 'PROCESSING').expect(409);
    await app.get(OutboxDispatcherService).dispatchPendingEvents();
    await vi.waitFor(
      async () => {
        const response = await request(app.getHttpServer())
          .get('/api/notifications')
          .set('Authorization', customer)
          .expect(200);
        const updates = response.body.filter(
          (entry: { orderId: string; type: string }) =>
            entry.orderId === id && entry.type === 'ORDER_STATUS_CHANGED',
        );
        expect(updates).toHaveLength(2);
        expect(updates).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ message: expect.stringContaining('PROCESSING') }),
            expect.objectContaining({ message: expect.stringContaining('COMPLETED') }),
          ]),
        );
      },
      { timeout: 8000 },
    );
    await request(app.getHttpServer())
      .get('/api/notifications')
      .set('Authorization', admin)
      .expect(200, []);
  });

  it('commits only one status event when cancellation and processing race', async () => {
    const id = await createPendingOrder();
    const responses = await Promise.all([
      change(id, customer, 'CANCELED'),
      change(id, admin, 'PROCESSING'),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const order = await prisma.order.findUniqueOrThrow({ where: { id } });
    const events = await prisma.outboxEvent.findMany({
      where: { aggregateId: id, eventType: 'ORDER_STATUS_CHANGED' },
    });
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ status: order.status });
    const { body } = await history(id).expect(200);
    expect(body).toHaveLength(2);
    expect(body[1].status).toBe(order.status);
  });

  it('rolls back the status if event persistence fails', async () => {
    const id = await createPendingOrder();
    const append = vi
      .spyOn(app.get(OutboxService), 'append')
      .mockRejectedValueOnce(new Error('event failed'));
    try {
      await expect(
        app.get(ChangeOrderStatusService).execute({ id: ids[0], role: 'USER' }, id, 'CANCELED'),
      ).rejects.toThrow('event failed');
    } finally {
      append.mockRestore();
    }
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    const { body } = await history(id).expect(200);
    expect(body).toEqual([expect.objectContaining({ previousStatus: null, status: 'PENDING' })]);
    expect(
      await prisma.outboxEvent.count({
        where: { aggregateId: id, eventType: 'ORDER_STATUS_CHANGED' },
      }),
    ).toBe(0);
  });

  describe('Idempotency-Key', () => {
    function submit(key: string, body: object = input, token = customer) {
      return request(app.getHttpServer())
        .post('/api/orders')
        .set('Authorization', token)
        .set('Idempotency-Key', key)
        .send(body);
    }

    it('commits one order, event and notification for six concurrent attempts', async () => {
      const key = randomUUID();
      const description = randomUUID();
      const responses = await Promise.all(
        Array.from({ length: 6 }, () => submit(key, { ...input, description })),
      );
      expect(responses.map((result) => result.status).sort()).toEqual([
        200, 200, 200, 200, 200, 201,
      ]);
      const order = responses[0].body;
      for (const response of responses) expect(response.body).toEqual(order);
      expect(order).not.toHaveProperty('request');
      expect(await prisma.order.count({ where: { userId: ids[0], description } })).toBe(1);
      expect(await prisma.orderItem.count({ where: { orderId: order.id } })).toBe(2);
      expect(await prisma.orderStatusEntry.count({ where: { orderId: order.id } })).toBe(1);
      const events = await prisma.outboxEvent.findMany({ where: { aggregateId: order.id } });
      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe('ORDER_CREATED');
      await app.get(OutboxDispatcherService).dispatchPendingEvents();
      await vi.waitFor(
        async () => {
          expect(await prisma.notification.count({ where: { orderId: order.id } })).toBe(1);
        },
        { timeout: 8000 },
      );
    });

    it('replays reordered lines, isolates accounts and returns the current order status', async () => {
      const key = randomUUID();
      const original = await submit(key).expect(201);
      await submit(key, { items: [...input.items].reverse() }).expect(200, original.body);
      await submit(key, { ...input, description: 'different' }).expect(409);
      await submit(key, { items: [{ ...keyboard, quantity: 3 }] }).expect(409);
      const independent = await submit(key, input, other).expect(201);
      expect(independent.body.userId).toBe(ids[1]);
      expect(independent.body.id).not.toBe(original.body.id);
      await change(original.body.id, customer, 'CANCELED').expect(200);
      const replay = await submit(key).expect(200);
      expect(replay.body).toMatchObject({ id: original.body.id, status: 'CANCELED' });
    });

    it('rejects concurrent conflicting payloads and preserves the winning request', async () => {
      const key = randomUUID();
      const attempts = [input, { items: [keyboard] }];
      const results = await Promise.all(attempts.map((body) => submit(key, body)));
      expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
      const winner = results.findIndex((result) => result.status === 201);
      await submit(key, attempts[winner]).expect(200, results[winner].body);
      await submit(key, attempts[1 - winner]).expect(409);
    });

    it('does not reserve the key when the outbox write rolls back', async () => {
      const key = randomUUID();
      const before = await prisma.orderRequest.count({ where: { order: { userId: ids[0] } } });
      const append = vi
        .spyOn(app.get(OutboxService), 'append')
        .mockRejectedValueOnce(new Error('outbox failed'));
      try {
        await expect(app.get(PlaceOrderService).execute(ids[0], input, key)).rejects.toThrow(
          'outbox failed',
        );
      } finally {
        append.mockRestore();
      }
      expect(await prisma.orderRequest.count({ where: { order: { userId: ids[0] } } })).toBe(
        before,
      );
      const created = await submit(key).expect(201);
      await submit(key).expect(200, created.body);
    });

    it('rejects invalid keys and keeps requests without a key independent', async () => {
      await submit('invalid key').expect(400);
      await submit('a'.repeat(129)).expect(400);
      const first = await createPendingOrder();
      expect(await createPendingOrder()).not.toBe(first);
    });
  });
});
