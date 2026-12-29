import type { Pool } from 'pg';
import type Redis from 'ioredis';
import { CASE_THRESHOLD, evaluate, Features, URGENT_THRESHOLD } from '../rules/engine';

const TEN_MIN = 10 * 60_000;

/** Scores one stored payment. Returns null if it was already scored. */
export async function scorePayment(db: Pool, redis: Redis, id: string, ruleSet: 1 | 2 = 1) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const tx = (await client.query('SELECT * FROM transactions WHERE id = $1', [id])).rows[0];
    if (!tx) throw new Error(`unknown payment ${id}`);
    const customer: string = tx.customer_code;
    const amount = Number(tx.amount_kobo);
    const at: Date = tx.occurred_at;

    // Lock the profile so two workers cannot update one customer at once.
    await client.query('INSERT INTO customer_profiles (customer_code) VALUES ($1) ON CONFLICT DO NOTHING', [customer]);
    const profile = (
      await client.query('SELECT * FROM customer_profiles WHERE customer_code = $1 FOR UPDATE', [customer])
    ).rows[0];
    if ((await client.query('SELECT 1 FROM scores WHERE transaction_id = $1', [id])).rowCount) {
      await client.query('ROLLBACK');
      return null;
    }

    // Keyed by payment ID, so a redelivery is not counted twice.
    const key = `speed:${customer}`;
    await redis.zadd(key, at.getTime(), id);
    await redis.expire(key, 3600);
    const last10Min = await redis.zcount(key, at.getTime() - TEN_MIN, at.getTime());

    const exists = async (sql: string, args: unknown[]) => Boolean((await client.query(sql, args)).rowCount);
    const day = new Date(at.getTime() - 24 * 3600_000);
    const week = new Date(at.getTime() - 7 * 24 * 3600_000);

    // Recipients this customer first paid inside the last 24 hours (or never cleared).
    const fresh = (
      await client.query(
        `SELECT count(DISTINCT t.recipient_id)::int AS n, coalesce(sum(t.amount_kobo),0)::float8 AS total
         FROM transactions t LEFT JOIN customer_recipients r USING (customer_code, recipient_id)
         WHERE t.customer_code = $1 AND t.occurred_at BETWEEN $2 AND $3
           AND (r.first_seen_at IS NULL OR r.first_seen_at >= $2)`,
        [customer, day, at],
      )
    ).rows[0];
    const payers = (
      await client.query(
        `SELECT count(DISTINCT t.customer_code)::int AS n
         FROM transactions t LEFT JOIN customer_recipients r USING (customer_code, recipient_id)
         WHERE t.recipient_id = $1 AND t.occurred_at BETWEEN $2 AND $3
           AND (r.first_seen_at IS NULL OR r.first_seen_at >= $2)`,
        [tx.recipient_id, day, at],
      )
    ).rows[0];
    const slow = (
      await client.query(
        `SELECT count(*)::int AS n, coalesce(sum(t.amount_kobo),0)::float8 AS total
         FROM transactions t LEFT JOIN customer_recipients r USING (customer_code, recipient_id)
         WHERE t.customer_code = $1 AND t.recipient_id = $2 AND t.occurred_at BETWEEN $3 AND $4
           AND (r.first_seen_at IS NULL OR r.first_seen_at >= $3)`,
        [customer, tx.recipient_id, week, at],
      )
    ).rows[0];

    const features: Features = {
      amountKobo: amount,
      history: profile.count,
      meanAmount: profile.mean_amount,
      meanLog: profile.mean_log,
      stdLog: profile.count > 1 ? Math.sqrt(profile.m2_log / (profile.count - 1)) : 0,
      maxAmount: Number(profile.max_amount),
      last10Min,
      knownRecipient: await exists('SELECT 1 FROM customer_recipients WHERE customer_code=$1 AND recipient_id=$2', [
        customer,
        tx.recipient_id,
      ]),
      newRecipients24h: fresh.n,
      newRecipientsTotal24h: fresh.total,
      onWatchlist: await exists('SELECT 1 FROM watchlist WHERE recipient_id=$1 AND expires_at > $2', [tx.recipient_id, at]),
      payersToRecipient24h: payers.n,
      knownDevice: await exists('SELECT 1 FROM customer_devices WHERE customer_code=$1 AND device_id=$2', [
        customer,
        tx.device_id,
      ]),
      toNewRecipientCount7d: slow.n,
      toNewRecipientTotal7d: slow.total,
    };
    const { total, signs } = evaluate(features, ruleSet);

    let caseId: string | null = null;
    if (total >= CASE_THRESHOLD) {
      const hours = total >= URGENT_THRESHOLD ? 1 : 24;
      caseId = (
        await client.query(
          `INSERT INTO cases (customer_code, score, due_at) VALUES ($1, $2, now() + make_interval(hours => $3))
           ON CONFLICT (customer_code) WHERE status = 'OPEN'
           DO UPDATE SET score = greatest(cases.score, excluded.score), due_at = least(cases.due_at, excluded.due_at)
           RETURNING id`,
          [customer, total, hours],
        )
      ).rows[0].id;
    } else {
      // Only unflagged payments become part of what is normal. Flagged ones wait for a person.
      const count = profile.count + 1;
      const logAmount = Math.log(amount);
      const delta = logAmount - profile.mean_log;
      const meanLog = profile.mean_log + delta / count;
      await client.query(
        `UPDATE customer_profiles SET count=$2, mean_amount=$3, mean_log=$4, m2_log=$5,
         max_amount=greatest(max_amount, $6) WHERE customer_code=$1`,
        [
          customer,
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
        [customer, tx.recipient_id, at],
      );
      await client.query('INSERT INTO customer_devices VALUES ($1,$2) ON CONFLICT DO NOTHING', [customer, tx.device_id]);
    }

    await client.query(
      'INSERT INTO scores (transaction_id, rule_set_version, total, signs, case_id) VALUES ($1,$2,$3,$4,$5)',
      [id, ruleSet, total, JSON.stringify(signs), caseId],
    );
    await client.query('COMMIT');
    return { total, signs, caseId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
