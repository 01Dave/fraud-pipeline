import Redis from 'ioredis';
import { Pool } from 'pg';
import { config } from '../shared/config';
import { connectQueue, DEAD, MAIN, RETRY } from '../shared/queue';
import { scorePayment } from './score';

const MAX_ATTEMPTS = 5;

async function main() {
  const db = new Pool({ connectionString: config.workerDb });
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  const { channel, send } = await connectQueue();
  await channel.prefetch(10);

  const fail = async (body: string, reason: string) => {
    await send(DEAD, body);
    await db.query('INSERT INTO failed_payments (body, reason) VALUES ($1, $2)', [body, reason]);
  };

  await channel.consume(MAIN, async (message) => {
    if (!message) return;
    const body = message.content.toString();
    const attempts = Number(message.properties.headers?.attempts ?? 0);
    try {
      let id: unknown;
      try {
        id = JSON.parse(body).id;
      } catch {
        /* handled below */
      }
      if (typeof id !== 'string') await fail(body, 'invalid message');
      else await scorePayment(db, redis, id);
      channel.ack(message);
    } catch (error) {
      const reason = (error as Error).message;
      console.error(`attempt ${attempts + 1} failed: ${reason}`);
      try {
        if (attempts + 1 >= MAX_ATTEMPTS) await fail(body, reason);
        else await send(RETRY, body, attempts + 1);
        channel.ack(message);
      } catch {
        setTimeout(() => channel.nack(message, false, true), 5000);
      }
    }
  });

  // Sweeper: queue payments that were stored but never scored.
  setInterval(async () => {
    try {
      const { rows } = await db.query(
        `SELECT t.id FROM transactions t LEFT JOIN scores s ON s.transaction_id = t.id
         WHERE s.transaction_id IS NULL AND t.received_at < now() - interval '60 seconds' LIMIT 500`,
      );
      for (const row of rows) await send(MAIN, JSON.stringify({ id: row.id }));
    } catch (error) {
      console.error('sweeper:', (error as Error).message);
    }
  }, 30_000);

  console.log('worker ready');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
