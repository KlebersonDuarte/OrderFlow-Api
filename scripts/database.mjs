import console from 'node:console';
import { resolve } from 'node:path';
import process from 'node:process';
import { postgresTools } from './postgres-tools.mjs';

const tools = postgresTools(resolve('backups'));
const args = process.argv.slice(2);
if (args[0] === 'backup' && args.length === 1) {
  console.log('Backup and checksum created for', await tools.backup());
} else if (args[0] === 'restore' && args.length === 2) {
  console.log('Restored to a new database', await tools.restore(resolve(args[1])));
} else {
  throw new Error('Use npm run db:backup or npm run db:restore -- <trusted-file.dump>');
}
