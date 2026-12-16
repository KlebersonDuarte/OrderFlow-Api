import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertLoadGoals } from './load-goals.mjs';

const limits = { requestsPerSecond: 100, p95Ms: 500, drainMs: 30000 };

test('accepts the exact load limits', () => assertLoadGoals(limits));
test('rejects low throughput before rounding', () => {
  assert.throws(() => assertLoadGoals({ ...limits, requestsPerSecond: 99.99 }), /Throughput/);
});
test('rejects high latency and incomplete samples', () => {
  assert.throws(() => assertLoadGoals({ ...limits, p95Ms: 501 }), /p95/);
  assert.throws(() => assertLoadGoals({}), /Throughput/);
});
test('rejects slow delivery even with fast HTTP', () => {
  assert.throws(() => assertLoadGoals({ ...limits, drainMs: 30001 }), /Delivery/);
});
