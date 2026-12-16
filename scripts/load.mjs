import assert from 'node:assert/strict';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../dist/app.module.js';
import { configureHttp } from '../dist/configure-http.js';
import { PrismaService } from '../dist/database/prisma.service.js';
import { assertLoadGoals, loadGoals } from './load-goals.mjs';

const levels = [1, 8, loadGoals.clients];
const iterations = 10;

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => Math.ceil(sorted[Math.ceil(p * sorted.length) - 1]);
  return {
    requests: sorted.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
  };
}

export async function runLoad() {
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'fatal'],
    abortOnError: false,
  });
  try {
    configureHttp(app);
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api';
    async function call(path, expected, body, headers = {}, samples) {
      const start = performance.now();
      const response = await globalThis.fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: globalThis.AbortSignal.timeout(10000),
      });
      const result = await response.json();
      assert.equal(response.status, expected, path + ' returned ' + response.status);
      samples?.push(performance.now() - start);
      return result;
    }

    const sessions = [];
    for (let i = 0; i < Math.max(...levels); i++) {
      const credentials = { email: randomUUID() + '@example.test', password: randomUUID() };
      await call('/auth/register', 201, { ...credentials, name: 'Load test' });
      const session = await call('/auth/login', 200, credentials);
      sessions.push({ authorization: 'Bearer ' + session.accessToken });
    }

    const prisma = app.get(PrismaService);
    const orders = new Set();
    let peak;
    for (const concurrency of levels) {
      const create = [],
        replay = [],
        read = [];
      const started = performance.now();
      const results = await Promise.allSettled(
        sessions.slice(0, concurrency).map(async (session) => {
          for (let i = 0; i < iterations; i++) {
            const headers = { ...session, 'Idempotency-Key': randomUUID() };
            const body = { items: [{ productCode: 'MOUSE', quantity: 2 }] };
            const order = await call('/orders', 201, body, headers, create);
            assert.equal(order.totalAmount, '119.80');
            orders.add(order.id);
            assert.equal((await call('/orders', 200, body, headers, replay)).id, order.id);
            assert.equal(
              (await call('/orders/' + order.id, 200, undefined, session, read)).id,
              order.id,
            );
          }
        }),
      );
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length)
        throw new AggregateError(
          failed.map((item) => item.reason),
          'Load test failed',
        );
      const elapsed = performance.now() - started;
      const all = [...create, ...replay, ...read];
      const requestsPerSecond = (all.length * 1000) / elapsed;
      if (concurrency === loadGoals.clients) peak = { requestsPerSecond, ...summarize(all) };
      console.log(
        JSON.stringify({
          concurrency,
          requestsPerSecond: Number(requestsPerSecond.toFixed(2)),
          ...summarize(all),
          create: summarize(create),
          replay: summarize(replay),
          read: summarize(read),
        }),
      );
    }

    const drainStart = performance.now();
    const expected = levels.reduce((sum, n) => sum + n * iterations, 0);
    assert.equal(orders.size, expected);
    assert.equal(await prisma.order.count(), expected);
    assert.equal(await prisma.outboxEvent.count(), expected);
    const deadline = Date.now() + 60000;
    let delivered = 0;
    while (Date.now() < deadline) {
      delivered = await prisma.outboxEvent.count({
        where: { status: 'PUBLISHED', notification: { isNot: null } },
      });
      if (delivered === expected) break;
      await delay(250);
    }
    assert.equal(delivered, expected);
    assert.equal(await prisma.notification.count(), expected);
    const drainMs = Math.ceil(performance.now() - drainStart);
    console.log(JSON.stringify({ orders: expected, delivered, errors: 0, drainMs, loadGoals }));
    assertLoadGoals({ ...peak, drainMs });
  } finally {
    await app.close();
  }
}
