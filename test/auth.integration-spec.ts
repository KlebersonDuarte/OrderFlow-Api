import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureHttp } from '../src/configure-http';
import { PrismaService } from '../src/database/prisma.service';

describe('Authentication (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const credentials = { email: `auth-${randomUUID()}@example.test`, password: randomUUID() };
  const registration = { ...credentials, name: ' Test User ' };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureHttp(app);
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    try {
      await prisma?.user.deleteMany({ where: { email: credentials.email } });
    } finally {
      await app?.close();
    }
  });

  it('rejects privilege fields and invalid input before registration', async () => {
    const http = request(app.getHttpServer());
    for (const invalid of [
      { role: 'ADMIN' },
      { isActive: false },
      { name: '  ' },
      { password: 'short' },
      { email: 'invalid' },
    ]) {
      await http
        .post('/api/auth/register')
        .send({ ...registration, ...invalid })
        .expect(400);
    }
    expect(await prisma.user.count({ where: { email: credentials.email } })).toBe(0);
  });

  it('normalizes email, protects the profile and revokes the session on logout', async () => {
    const http = request(app.getHttpServer());
    const { body: user } = await http
      .post('/api/auth/register')
      .send({ ...registration, email: ` ${credentials.email.toUpperCase()} ` })
      .expect(201);
    expect(user).toEqual({
      id: expect.any(String),
      name: 'Test User',
      email: credentials.email,
      role: 'USER',
    });
    await http.post('/api/auth/register').send(registration).expect(409);
    const wrong = await http
      .post('/api/auth/login')
      .send({ ...credentials, password: randomUUID() })
      .expect(401);
    const unknown = await http
      .post('/api/auth/login')
      .send({ ...credentials, email: `unknown-${credentials.email}` })
      .expect(401);
    expect(unknown.body).toEqual(wrong.body);

    const { body } = await http
      .post('/api/auth/login')
      .send(credentials)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(body).toEqual({
      accessToken: expect.stringMatching(/^[a-f0-9]{64}$/),
      expiresIn: 3600,
      tokenType: 'Bearer',
    });
    await http.get('/api/auth/me').expect(401);
    await http.get('/api/auth/me').auth('0'.repeat(64), { type: 'bearer' }).expect(401);
    await http.get('/api/auth/me').auth(body.accessToken, { type: 'bearer' }).expect(200, user);
    await http.post('/api/auth/logout').auth(body.accessToken, { type: 'bearer' }).expect(204);
    await http.get('/api/auth/me').auth(body.accessToken, { type: 'bearer' }).expect(401);

    const session = await http.post('/api/auth/login').send(credentials).expect(200);
    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    await http.get('/api/auth/me').auth(session.body.accessToken, { type: 'bearer' }).expect(401);
    await http.post('/api/auth/login').send(credentials).expect(401, wrong.body);
    await prisma.user.update({ where: { id: user.id }, data: { isActive: true } });
    await http.get('/api/auth/me').auth(session.body.accessToken, { type: 'bearer' }).expect(401);
  });
});
