import express from 'express';
import { Pool } from 'pg';
import { config } from '../shared/config';
import { paymentSchema, verify } from '../shared/payment';
import { connectQueue, MAIN } from '../shared/queue';

async function main() {
  const db = new Pool({ connectionString: config.ingestDb });
  const queue = await connectQueue();
  const app = express();

  // Keys are cached briefly so that a revoked key stops working within 15 seconds.
  const keys = new Map<string, { secret: string | null; at: number }>();
  async function secretFor(bankId: string) {
    const hit = keys.get(bankId);
    if (hit && Date.now() - hit.at < 10_000) return hit.secret;
    const { rows } = await db.query('SELECT secret FROM bank_keys WHERE bank_id = $1 AND revoked_at IS NULL', [bankId]);
    const secret: string | null = rows[0]?.secret ?? null;
    if (secret) keys.set(bankId, { secret, at: Date.now() });
    return secret;
  }

  app.post('/transactions', express.raw({ type: 'application/json', limit: '16kb' }), async (req, res) => {
    const bankId = req.header('x-bank-id') ?? '';
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const secret = await secretFor(bankId);
    if (!secret || !verify(secret, req.header('x-timestamp') ?? '', body, req.header('x-signature') ?? '')) {
      return res.status(401).json({ error: 'bad signature' });
    }

    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'body is not JSON' });
    }
    const parsed = paymentSchema.safeParse(json);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues });
    const p = parsed.data;
    if (Date.parse(p.occurredAt) > Date.now() + 5 * 60_000) {
      return res.status(400).json({ error: 'occurredAt is in the future' });
    }

    const values = [p.id, bankId, p.customerCode, p.recipientId, p.deviceId, p.amountKobo, p.occurredAt];
    const inserted = await db.query(
      `INSERT INTO transactions (id, bank_id, customer_code, recipient_id, device_id, amount_kobo, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
      values,
    );
    if (inserted.rowCount === 0) {
      const same = await db.query(
        `SELECT 1 FROM transactions WHERE id=$1 AND bank_id=$2 AND customer_code=$3 AND recipient_id=$4
         AND device_id=$5 AND amount_kobo=$6 AND occurred_at=$7`,
        values,
      );
      if (same.rowCount === 0) return res.status(409).json({ error: 'id already used for a different payment' });
    } else {
      // The payment is stored. If publishing fails, the worker's sweeper queues it later.
      await queue.send(MAIN, JSON.stringify({ id: p.id })).catch((e) => console.error('publish failed', e.message));
    }
    return res.status(202).json({ received: p.id, duplicate: inserted.rowCount === 0 });
  });

  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err.message);
    res.status(503).json({ error: 'try again' });
  });

  app.listen(config.port, () => console.log(`ingest listening on ${config.port}`));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
