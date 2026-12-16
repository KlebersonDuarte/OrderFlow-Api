import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureHttp } from '../src/configure-http';
import { PrismaService } from '../src/database/prisma.service';
import { createTestAccount, type TestAccount } from './helpers/test-account';

vi.hoisted(() => vi.stubEnv('OUTBOX_DISPATCHER_ENABLED', 'false'));

describe('Admin order queue (HTTP integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: TestAccount;
  let customer: TestAccount;
  const path = '/api/admin/orders';
  const code = () => 'OF-' + randomUUID().slice(0, 18);
  const pending = code();
  const processing = code();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureHttp(app);
    await app.init();
    prisma = app.get(PrismaService);
    admin = await createTestAccount(app, 'ADMIN');
    customer = await createTestAccount(app);
    await prisma.order.create({
      data: {
        code: pending,
        userId: customer.id,
        description: 'Private customer notes',
        totalAmount: '119.80',
        createdAt: new Date('2025-01-01'),
        items: { create: [{ productName: 'Mouse', quantity: 2, unitPrice: '59.90' }] },
      },
    });
    await prisma.order.createMany({
      data: [
        { userId: customer.id, code: processing, status: 'PROCESSING' },
        { userId: customer.id, code: code(), status: 'COMPLETED' },
        { userId: customer.id, code: code(), status: 'CANCELED' },
      ],
    });
  });

  afterAll(async () => {
    try {
      if (customer) {
        const orders = await prisma.order.findMany({
          where: { userId: customer.id },
          select: { id: true },
        });
        await prisma.outboxEvent.deleteMany({
          where: { aggregateId: { in: orders.map((o) => o.id) } },
        });
        await prisma.order.deleteMany({ where: { userId: customer.id } });
        await customer.close();
      }
      await admin?.close();
    } finally {
      vi.unstubAllEnvs();
      await app?.close();
    }
  });

  function list(query = '') {
    return request(app.getHttpServer())
      .get(path + query)
      .set('Authorization', admin.authorization);
  }

  it('blocks anonymous and customer access, and rejects unsupported queue filters', async () => {
    const http = request(app.getHttpServer());
    await http.get(path).expect(401);
    await http.get(path).set('Authorization', customer.authorization).expect(403);
    await list('?status=COMPLETED').expect(400);
    await list('?userId=' + customer.id).expect(400);
    await list('?pageSize=101').expect(400);
    await http.get('/api/orders').set('Authorization', admin.authorization).expect(200, []);
  });

  it('lists only open orders, with operational fields and stable pagination', async () => {
    const { body } = await list().expect(200);
    expect(body).toHaveLength(2);
    expect(body[0]).toEqual({
      id: expect.any(String),
      code: pending,
      status: 'PENDING',
      totalAmount: '119.80',
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      items: [{ productName: 'Mouse', quantity: 2, unitPrice: '59.90' }],
    });
    expect(body[1].code).toBe(processing);
    await list('?page=2&pageSize=1').expect(200, [body[1]]);
    await list('?status=PROCESSING').expect(200, [body[1]]);
    await list('?code=' + pending).expect(200, [body[0]]);
    await list('?status=PROCESSING&code=' + pending).expect(200, []);
  });

  it('lets admin take an order through processing until it leaves the queue', async () => {
    const { body } = await list('?code=' + pending).expect(200);
    const id = body[0].id;
    const update = (status: string) =>
      request(app.getHttpServer())
        .patch(`/api/orders/${id}/status`)
        .set('Authorization', admin.authorization)
        .send({ status })
        .expect(200, { id, status });
    await update('PROCESSING');
    await list('?code=' + pending + '&status=PENDING').expect(200, []);
    await update('COMPLETED');
    await list('?code=' + pending).expect(200, []);
  });
});
