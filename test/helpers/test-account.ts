import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/database/prisma.service';
import type { UserRole } from '../../src/generated/prisma/client';
import { AuthService } from '../../src/modules/auth/auth.service';

export async function createTestAccount(app: INestApplication, role: UserRole = 'USER') {
  const auth = app.get(AuthService);
  const prisma = app.get(PrismaService);
  const login = { email: `orderflow-${randomUUID()}@example.test`, password: randomUUID() };
  const { id } = await auth.register({ ...login, name: 'Integration test' });
  try {
    if (role === 'ADMIN') {
      await prisma.user.update({ where: { id }, data: { role } });
    }
    const { accessToken } = await auth.login(login);
    return {
      id,
      authorization: `Bearer ${accessToken}`,
      async close() {
        await auth.logout(accessToken);
        await prisma.user.delete({ where: { id } });
      },
    };
  } catch (error) {
    await prisma.user.delete({ where: { id } });
    throw error;
  }
}

export type TestAccount = Awaited<ReturnType<typeof createTestAccount>>;
