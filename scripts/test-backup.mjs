import assert from 'node:assert/strict';
import console from 'node:console';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { Client } from 'pg';
import { postgresTools } from './postgres-tools.mjs';

const tables = [
  'users',
  'orders',
  'order_items',
  'order_requests',
  'order_status_history',
  'outbox_events',
  'notifications',
  '_prisma_migrations',
];

async function snapshot(client) {
  const data = {};
  for (const table of tables) {
    const { rows } = await client.query('SELECT * FROM "' + table + '" ORDER BY 1');
    assert.ok(rows.length > 0, 'Missing fixture in ' + table);
    data[table] = rows;
  }
  return data;
}

export async function testBackup(project, connectionString) {
  const directory = mkdtempSync(join(tmpdir(), 'orderflow-test-'));
  const { backup, restore } = postgresTools(directory, project);
  const source = new Client({ connectionString });
  try {
    await source.connect();
    await source.query(`
      INSERT INTO users (id,name,email,password_hash,updated_at)
      VALUES (gen_random_uuid(),'Backup test','backup@example.test','fixture',now());
      INSERT INTO orders (id,code,total_amount,user_id,updated_at)
      SELECT gen_random_uuid(),'OF-BACKUP',119.80,id,now() FROM users;
      INSERT INTO order_items (id,order_id,product_name,quantity,unit_price)
      SELECT gen_random_uuid(),id,'Mouse',2,59.90 FROM orders;
      INSERT INTO order_requests (key_hash,request_hash,order_id)
      SELECT repeat('a',64),repeat('b',64),id FROM orders;
      INSERT INTO order_status_history (order_id,actor_id,actor_role,status)
      SELECT id,user_id,'USER',status FROM orders;
      INSERT INTO outbox_events (id,aggregate_type,aggregate_id,event_type,payload,status,published_at,updated_at)
      SELECT gen_random_uuid(),'order',id,'ORDER_CREATED',jsonb_build_object('orderId',id,'userId',user_id),'PUBLISHED',now(),now() FROM orders;
      INSERT INTO notifications (id,user_id,order_id,source_event_id,type,title,message)
      SELECT gen_random_uuid(),o.user_id,o.id,e.id,'ORDER_CREATED','Pedido criado','Notificação de teste'
      FROM orders o JOIN outbox_events e ON e.aggregate_id=o.id;
    `);
    const original = await snapshot(source);
    const file = await backup();
    await source.query("UPDATE orders SET description = 'after backup'");
    const target = new URL(connectionString);
    target.pathname = '/' + (await restore(file));
    const restored = new Client({ connectionString: target.href });
    try {
      await restored.connect();
      assert.deepEqual(await snapshot(restored), original);
      const sequence = await restored.query(
        "SELECT nextval(pg_get_serial_sequence('order_status_history','id')) AS id",
      );
      assert.equal(sequence.rows[0].id, '2');
    } finally {
      await restored.end();
    }
    assert.equal((await snapshot(source)).orders[0].description, 'after backup');
    appendFileSync(file, 'damaged');
    await assert.rejects(restore(file), /checksum mismatch/);
    console.log(
      'PASS restored eight tables and history sequence, preserved source, rejected damaged archive',
    );
    return target.href;
  } finally {
    await source.end();
    rmSync(directory, { recursive: true, force: true });
  }
}
