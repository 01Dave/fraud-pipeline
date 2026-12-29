// Sends a practice account takeover through the real system and prints what happened.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { config } from '../shared/config';
import { Payment, sign } from '../shared/payment';

const BANK = 'demo-bank';
const SECRET = 'demo-secret-not-for-production';
const API = `http://localhost:${config.port}/transactions`;

async function main() {
  const db = new Pool({ connectionString: config.adminDb });
  await db.query('INSERT INTO bank_keys (bank_id, secret) VALUES ($1,$2) ON CONFLICT DO NOTHING', [BANK, SECRET]);

  const run = randomUUID().slice(0, 8);
  const customer = `CUST-${run}`;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  async function pay(p: Omit<Payment, 'id' | 'customerCode'>, isFraud: boolean, kind: string) {
    const payment: Payment = { id: randomUUID(), customerCode: customer, ...p };
    await db.query('INSERT INTO sim.labels VALUES ($1,$2,$3)', [payment.id, isFraud, kind]);
    const body = JSON.stringify(payment);
    const timestamp = String(Date.now());
    const res = await fetch(API, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bank-id': BANK,
        'x-timestamp': timestamp,
        'x-signature': sign(SECRET, timestamp, body),
      },
      body,
    });
    if (res.status !== 202) throw new Error(`API answered ${res.status}: ${await res.text()}`);
    // Wait for the score so that history is built in order.
    for (let i = 0; i < 200; i++) {
      const { rows } = await db.query('SELECT total, signs, case_id FROM scores WHERE transaction_id=$1', [payment.id]);
      if (rows[0]) return rows[0];
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('not scored after 10 seconds: is the worker running?');
  }

  console.log(`Customer ${customer}: 8 normal payments`);
  for (let day = 8; day >= 1; day--) {
    await pay(
      { recipientId: `SHOP-${run}`, deviceId: `PHONE-${run}`, amountKobo: (8_000 + day * 500) * 100, occurredAt: ago(day * 1440) },
      false,
      'normal',
    );
  }
  console.log('Attack: new phone, large transfers to strangers');
  for (let i = 1; i <= 3; i++) {
    const score = await pay(
      { recipientId: `STRANGER-${i}-${run}`, deviceId: `NEW-${run}`, amountKobo: 250_000 * 100, occurredAt: ago(4 - i) },
      true,
      'takeover',
    );
    console.log(`  payment ${i}: score ${score.total}, case ${score.case_id ?? 'none'}`);
    for (const s of score.signs) console.log(`    +${s.points} ${s.reason}`);
  }
  await db.end();
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
