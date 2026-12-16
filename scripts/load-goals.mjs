import assert from 'node:assert/strict';

export const loadGoals = {
  clients: 16,
  minRequestsPerSecond: 100,
  maxP95Ms: 500,
  maxDrainMs: 30000,
};

export function assertLoadGoals({ requestsPerSecond, p95Ms, drainMs }) {
  assert.ok(
    Number.isFinite(requestsPerSecond) && requestsPerSecond >= loadGoals.minRequestsPerSecond,
    'Throughput below target',
  );
  assert.ok(Number.isFinite(p95Ms) && p95Ms <= loadGoals.maxP95Ms, 'HTTP p95 above target');
  assert.ok(
    Number.isFinite(drainMs) && drainMs <= loadGoals.maxDrainMs,
    'Delivery time above target',
  );
}
