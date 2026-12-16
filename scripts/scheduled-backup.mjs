import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

export function scheduledBackup({ project, root = process.cwd(), environment = process.env } = {}) {
  const archives = resolve(root, 'backups/encrypted');
  const recipients = resolve(root, '.secrets/recipients');
  const identity = resolve(root, '.secrets/identity');
  const publicKey = join(recipients, 'orderflow.txt');
  const privateKey = join(identity, 'orderflow.agekey');
  const env = {
    ...environment,
    BACKUP_UID: String(process.getuid?.() ?? 70),
    BACKUP_DIRECTORY: archives,
    BACKUP_RECIPIENT_DIRECTORY: recipients,
  };

  function compose(...args) {
    const scope = project ? ['-p', project] : [];
    const result = spawnSync(
      'docker',
      ['compose', ...scope, '-f', 'compose.yaml', '--profile', 'backup', ...args],
      {
        env,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (result.error) throw result.error;
    if (result.status === 42 && args.includes('restore'))
      throw new Error('Archive authentication failed');
    if (result.status !== 0) {
      process.stderr.write(result.stderr);
      throw new Error('Backup command failed: ' + args[0]);
    }
    return result.stdout.trim();
  }

  function keygen(...args) {
    return compose(
      'run',
      '--rm',
      '-T',
      '--no-deps',
      '-v',
      identity + ':/identity',
      '--entrypoint',
      'age-keygen',
      'backup',
      ...args,
    );
  }

  function start() {
    if (compose('ps', '--status', 'running', '--services', 'postgres') !== 'postgres') {
      throw new Error('Start the Compose PostgreSQL service first');
    }
    for (const dir of [archives, recipients, identity])
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    compose('build', 'backup');
    if (!existsSync(privateKey)) {
      if (existsSync(publicKey) || readdirSync(archives).some((name) => name.endsWith('.age'))) {
        throw new Error('Missing backup identity. Recover the original key before starting.');
      }
      keygen('-o', '/identity/orderflow.agekey');
    }
    const recipient = keygen('-y', '/identity/orderflow.agekey');
    if (!/^age1[a-z0-9]+$/.test(recipient)) throw new Error('Invalid age recipient');
    if (!existsSync(publicKey))
      writeFileSync(publicKey, recipient + '\n', { flag: 'wx', mode: 0o600 });
    if (readFileSync(publicKey, 'utf8').trim() !== recipient)
      throw new Error('Backup recipient mismatch');
    compose('up', '-d', '--no-deps', '--wait', '--wait-timeout', '90', 'backup');
  }

  function restore(name) {
    if (!/^orderflow-[a-zA-Z0-9-]+\.dump\.age$/.test(name) || !existsSync(join(archives, name))) {
      throw new Error('Expected an archive filename in backups/encrypted');
    }
    if (!existsSync(privateKey)) throw new Error('Missing original backup identity');
    return compose(
      'run',
      '--rm',
      '-T',
      '--no-deps',
      '-v',
      identity + ':/identity:ro',
      'backup',
      'restore',
      name,
    );
  }

  return { start, restore, archives, stop: () => compose('stop', 'backup') };
}
