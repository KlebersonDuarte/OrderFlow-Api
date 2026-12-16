import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureHttp } from '../src/configure-http';
import { PrismaService } from '../src/database/prisma.service';
import { createTestAccount, type TestAccount } from './helpers/test-account';

describe('Notification inbox (HTTP integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: TestAccount;
  let other: TestAccount;
  const path = '/api/notifications';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureHttp(app);
    await app.init();
    prisma = app.get(PrismaService);
    owner = await createTestAccount(app);
    other = await createTestAccount(app);
  });

  afterAll(async () => {
    try {
      await other?.close();
      await owner?.close();
    } finally {
      await app?.close();
    }
  });

  function notify(account: TestAccount) {
    return prisma.notification.create({
      data: { userId: account.id, type: 'ORDER_CREATED', title: 'Pedido criado', message: 'Teste' },
    });
  }

  it('requires a session and rejects malformed IDs and ambiguous filters', async () => {
    const http = request(app.getHttpServer());
    await http.get(path + '/unread-count').expect(401);
    await http.patch(`${path}/${randomUUID()}/read`).expect(401);
    await http
      .patch(path + '/invalid/read')
      .set('Authorization', owner.authorization)
      .expect(400);
    await http
      .get(path + '?read=no')
      .set('Authorization', owner.authorization)
      .expect(400);
    await http
      .get(path + '?userId=' + other.id)
      .set('Authorization', owner.authorization)
      .expect(400);
  });

  it('cannot mark a notification owned by another account', async () => {
    const { id } = await notify(other);
    const http = request(app.getHttpServer());
    for (const target of [id, randomUUID()]) {
      await http
        .patch(`${path}/${target}/read`)
        .set('Authorization', owner.authorization)
        .expect(404);
    }
    expect((await prisma.notification.findUniqueOrThrow({ where: { id } })).readAt).toBeNull();
  });

  it('counts across pages and preserves one timestamp during concurrent reads and retries', async () => {
    const { id } = await notify(owner);
    const second = await notify(owner);
    const http = request(app.getHttpServer());
    const get = (suffix: string) =>
      http.get(path + suffix).set('Authorization', owner.authorization);
    const mark = () =>
      http.patch(`${path}/${id}/read`).set('Authorization', owner.authorization).expect(200);
    await get('/unread-count').expect(200, { count: 2 });
    expect((await get('?read=false&pageSize=1').expect(200)).body).toHaveLength(1);
    const [a, b] = await Promise.all([mark(), mark()]);
    expect(a.body.id).toBe(id);
    expect(new Date(a.body.readAt).toISOString()).toBe(a.body.readAt);
    expect(b.body).toEqual(a.body);
    expect((await mark()).body).toEqual(a.body);
    await get('/unread-count').expect(200, { count: 1 });
    expect((await get('?read=true').expect(200)).body).toEqual([expect.objectContaining(a.body)]);
    expect((await get('?read=false').expect(200)).body).toEqual([
      expect.objectContaining({ id: second.id }),
    ]);
    expect((await get('').expect(200)).body).toHaveLength(2);
  });
});
