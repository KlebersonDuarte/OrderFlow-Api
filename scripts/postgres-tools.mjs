import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function postgresTools(directory, project) {
  function exec(args, stdin = 'ignore', stdout = 'pipe') {
    const options = project ? ['-p', project] : [];
    return execFileSync(
      'docker',
      ['compose', ...options, '-f', 'compose.yaml', 'exec', '-T', 'postgres', ...args],
      {
        windowsHide: true,
        stdio: [stdin, stdout, 'inherit'],
        encoding: 'utf8',
      },
    )?.trim();
  }

  async function backup() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'orderflow-' + randomUUID() + '.dump');
    const user = exec(['printenv', 'POSTGRES_USER']);
    const database = exec(['printenv', 'POSTGRES_DB']);
    const fd = openSync(file, 'wx', 0o600);
    try {
      exec(
        ['pg_dump', '-U', user, '-d', database, '--format=custom', '--no-password'],
        'ignore',
        fd,
      );
    } finally {
      closeSync(fd);
    }
    writeFileSync(file + '.sha256', (await checksum(file)) + '\n', { flag: 'wx', mode: 0o600 });
    return file;
  }

  async function restore(file) {
    const expected = readFileSync(file + '.sha256', 'utf8').trim();
    if (expected !== (await checksum(file))) throw new Error('Backup checksum mismatch');
    const user = exec(['printenv', 'POSTGRES_USER']);
    const database = 'orderflow_restore_' + randomUUID().replaceAll('-', '');
    const fd = openSync(file, 'r');
    try {
      exec(['createdb', '-U', user, '--no-password', '--template=template0', database]);
      exec(
        [
          'pg_restore',
          '-U',
          user,
          '-d',
          database,
          '--no-password',
          '--single-transaction',
          '--exit-on-error',
          '--no-owner',
          '--no-privileges',
        ],
        fd,
      );
    } finally {
      closeSync(fd);
    }
    return database;
  }

  return { backup, restore };
}
