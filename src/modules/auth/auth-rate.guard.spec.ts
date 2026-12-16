import { ExecutionContext } from '@nestjs/common';
import { expect, it, vi } from 'vitest';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AuthRateGuard } from './auth-rate.guard';

it('limits a single auth route to 20 requests per IP per minute', async () => {
  const redis = { incrementWindow: vi.fn().mockResolvedValueOnce(20).mockResolvedValueOnce(21) };
  const guard = new AuthRateGuard(redis as unknown as RedisService);
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ ip: '127.0.0.1' }) }),
    getHandler: () => ({ name: 'login' }),
  } as unknown as ExecutionContext;

  await expect(guard.canActivate(context)).resolves.toBe(true);
  expect(redis.incrementWindow).toHaveBeenCalledWith(
    expect.stringMatching(/^orderflow:auth:attempts:login:[a-f0-9]{64}$/),
    60,
  );
  await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 429 });
});
