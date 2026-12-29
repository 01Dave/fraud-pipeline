import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { config } from '../src/shared/config';

async function main() {
  const db = new Client({ connectionString: config.adminDb });
  await db.connect();
  await db.query(readFileSync(join(__dirname, '../db/schema.sql'), 'utf8'));
  await db.end();
  console.log('database ready');
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
