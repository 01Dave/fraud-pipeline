import type { PoolClient } from 'pg';

/**
 * Adds a payment to what is normal for its customer.
 * The caller must be in a transaction and hold the lock on the customer's profile row.
 */
export async function addToNormal(
  client: PoolClient,
  p: { customer_code: string; recipient_id: string; device_id: string; amount_kobo: string; occurred_at: Date },
) {
  const profile = (
    await client.query('SELECT * FROM customer_profiles WHERE customer_code = $1', [p.customer_code])
  ).rows[0];
  const amount = Number(p.amount_kobo);
  const count = profile.count + 1;
  const logAmount = Math.log(amount);
  const delta = logAmount - profile.mean_log;
  const meanLog = profile.mean_log + delta / count;
  await client.query(
    `UPDATE customer_profiles SET count=$2, mean_amount=$3, mean_log=$4, m2_log=$5,
     max_amount=greatest(max_amount, $6) WHERE customer_code=$1`,
    [
      p.customer_code,
      count,
      profile.mean_amount + (amount - profile.mean_amount) / count,
      meanLog,
      profile.m2_log + delta * (logAmount - meanLog),
      amount,
    ],
  );
  await client.query(
    `INSERT INTO customer_recipients VALUES ($1,$2,$3) ON CONFLICT (customer_code, recipient_id)
     DO UPDATE SET first_seen_at = least(customer_recipients.first_seen_at, excluded.first_seen_at)`,
    [p.customer_code, p.recipient_id, p.occurred_at],
  );
  await client.query('INSERT INTO customer_devices VALUES ($1,$2) ON CONFLICT DO NOTHING', [p.customer_code, p.device_id]);
}
