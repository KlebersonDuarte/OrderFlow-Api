import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './password';

describe('Password hashing', () => {
  it('uses independent salts and verifies the exact password', async () => {
    const password = '  senha de teste com espaços  ';
    const hash = await hashPassword(password);
    expect(hash).not.toBe(await hashPassword(password));
    expect(hash).not.toContain(password);
    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword(password.trim(), hash)).toBe(false);
  });

  it('rejects missing and malformed stored hashes', async () => {
    expect(await verifyPassword('example')).toBe(false);
    expect(await verifyPassword('example', 'invalid')).toBe(false);
  });
});
