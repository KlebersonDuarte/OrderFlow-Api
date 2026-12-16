import console from 'node:console';
import process from 'node:process';
import { scheduledBackup } from './scheduled-backup.mjs';

const service = scheduledBackup();
const args = process.argv.slice(2);
if (args[0] === 'start' && args.length === 1) {
  service.start();
  console.log(
    'Backup scheduler healthy. Keep a secure offline copy of .secrets/identity/orderflow.agekey.',
  );
} else if (args[0] === 'stop' && args.length === 1) {
  service.stop();
} else if (args[0] === 'restore' && args.length === 2) {
  console.log('Restored into a new database', service.restore(args[1]));
} else {
  throw new Error('Use db:backup:start, db:backup:stop or db:restore:encrypted -- <filename>');
}
