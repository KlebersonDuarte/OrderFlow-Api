import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import process from 'node:process';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const verify = args[0] === '--verify';
const load = args[0] === '--load';
const backup = args[0] === '--backup';
const recovery = args[0] === '--redis-recovery';
if ((verify || load || backup || recovery) && (!process.env.npm_execpath || args.length !== 1)) {
  throw new Error('Use npm scripts without filters or npm run test:isolated -- <filter>.');
}

const project = 'orderflow-test-' + randomUUID();
const env = {
  ...process.env,
  NODE_ENV: 'test',
  POSTGRES_DB: 'orderflow_test',
  POSTGRES_USER: 'orderflow_test',
  POSTGRES_PASSWORD: randomUUID(),
  OUTBOX_DISPATCHER_ENABLED: 'true',
};

const freshRedis = `
  fresh-redis:
    image: redis:7.4-alpine
    ports:
      - "127.0.0.1::6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 2s
      timeout: 3s
      retries: 10
`;

const override = `
services:
  postgres:
    ports: !override
      - "127.0.0.1::5432"
  redis:
    ports: !override
      - "127.0.0.1::6379"
${recovery ? freshRedis : ''}
`;

function run(command, args, input, capture = false) {
  const result = spawnSync(command, args, {
    env,
    input,
    encoding: 'utf8',
    stdio: ['pipe', capture ? 'pipe' : 'inherit', 'inherit'],
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.signal ?? result.status})`);
  }
  return result.stdout?.trim();
}

function compose(...args) {
  return run(
    'docker',
    ['compose', '-p', project, '-f', 'compose.yaml', '-f', '-', ...args],
    override,
    args[0] === 'port',
  );
}

function address(service, port) {
  const value = compose('port', service, port);
  if (!/^127\.0\.0\.1:\d+$/.test(value)) throw new Error(`Unexpected ${service} address`);
  return value;
}

// Run the project's installed CLIs directly, including on Windows, without a shell or downloads.
function cli(name, ...args) {
  const manifest = require.resolve(`${name}/package.json`);
  const entry = resolve(dirname(manifest), require(manifest).bin[name]);
  run(process.execPath, [entry, ...args]);
}

console.log(`Temporary Compose project: ${project}`);
try {
  compose('up', '-d', '--wait', '--wait-timeout', '90');
  const db = address('postgres', '5432');
  env.DATABASE_URL = `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@${db}/${env.POSTGRES_DB}?schema=public`;
  env.REDIS_URL = `redis://${address('redis', '6379')}`;

  if (verify) cli('prisma', 'validate');
  cli('prisma', 'generate');
  cli('prisma', 'migrate', 'deploy');
  if (backup) {
    const { testBackup } = await import('./test-backup.mjs');
    env.DATABASE_URL = await testBackup(project, env);
  }
  cli(
    'prisma',
    'migrate',
    'diff',
    '--from-config-datasource',
    '--to-schema',
    'prisma/schema.prisma',
    '--exit-code',
  );
  if (recovery) {
    run(process.execPath, [env.npm_execpath, 'run', 'build']);
    env.OUTBOX_POLL_INTERVAL_MS = '200';
    env.MESSAGING_MONITOR_INTERVAL_MS = '1000';
    env.MESSAGING_STALE_AFTER_MS = '1000';
    env.DRILL_PASSWORD = randomUUID();
    run(process.execPath, ['scripts/test-redis-recovery.mjs', 'seed']);
    env.REDIS_URL = `redis://${address('fresh-redis', '6379')}`;
    run(process.execPath, ['scripts/test-redis-recovery.mjs', 'recover']);
  } else if (load) {
    run(process.execPath, [env.npm_execpath, 'run', 'build']);
    Object.assign(process.env, env);
    const { runLoad } = await import('./load.mjs');
    await runLoad();
  } else if (verify) {
    for (const script of [
      'typecheck',
      'lint',
      'test:unit',
      'test:e2e',
      'test:integration',
      'build',
    ]) {
      run(process.execPath, [env.npm_execpath, 'run', script]);
    }
  } else if (!backup) {
    cli('vitest', 'run', '--config', 'vitest.integration.config.mts', ...args);
  }
} finally {
  compose('--profile', 'backup', 'down', '--volumes', ...(backup ? ['--rmi', 'local'] : []));
}
