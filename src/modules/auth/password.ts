import { Buffer } from 'node:buffer';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const HASH_PREFIX = 'scrypt$32768$8$3';
const HASH_FORMAT = /^scrypt\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})$/;

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
    scrypt(password, salt, 32, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt);
  return [HASH_PREFIX, salt.toString('hex'), key.toString('hex')].join('$');
}

export async function verifyPassword(password: string, stored?: string): Promise<boolean> {
  const match = stored?.match(HASH_FORMAT);
  // Do the same expensive work for unknown accounts and invalid stored hashes.
  const salt = match ? Buffer.from(match[1], 'hex') : randomBytes(16);
  const key = await deriveKey(password, salt);
  return !!match && timingSafeEqual(key, Buffer.from(match[2], 'hex'));
}
