import { Express, Request, RequestHandler, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { addToNormal } from '../shared/profile';
import type { Role } from './app';

const decisionBody = z.object({
  outcome: z.enum(['CONFIRMED_FRAUD', 'FALSE_ALARM']),
  comment: z.string().trim().min(3).max(1000),
  // How many payments the person saw, so nobody decides on a case that has since grown.
  paymentsSeen: z.number().int().positive(),
});

const caseId = (req: Request) => (/^\d{1,15}$/.test(String(req.params.id)) ? String(req.params.id) : null);

export function caseRoutes(app: Express, db: Pool, requireRole: (...roles: Role[]) => RequestHandler) {
  const staff = requireRole('analyst', 'supervisor');

  async function inTransaction(res: Response, work: (client: PoolClient) => Promise<[number, object]>) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const [status, body] = await work(client);
      await client.query(status < 400 ? 'COMMIT' : 'ROLLBACK');
      res.status(status).json(body);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  app.get('/cases', staff, async (_req, res) => {
    const { rows } = await db.query(
      `SELECT c.id, c.customer_code, c.score, c.opened_at, c.due_at, u.email AS owner,
              count(s.transaction_id)::int AS payments, max(t.amount_kobo) AS biggest_kobo
       FROM cases c
       JOIN scores s ON s.case_id = c.id
       JOIN transactions t ON t.id = s.transaction_id
       LEFT JOIN users u ON u.id = c.owner_id
       WHERE c.status = 'OPEN'
       GROUP BY c.id, u.email
       ORDER BY c.score DESC, c.due_at
       LIMIT 100`,
    );
    res.json(rows);
  });

  app.get('/cases/:id', staff, async (req, res) => {
    const id = caseId(req);
    const found = id && (await db.query('SELECT * FROM cases WHERE id=$1', [id])).rows[0];
    if (!found) return res.status(404).json({ error: 'no such case' });
    const payments = await db.query(
      `SELECT t.id, t.amount_kobo, t.recipient_id, t.device_id, t.occurred_at, s.total, s.signs
       FROM scores s JOIN transactions t ON t.id = s.transaction_id WHERE s.case_id=$1 ORDER BY t.occurred_at`,
      [id],
    );
    const usual = await db.query(
      'SELECT count, mean_amount, max_amount FROM customer_profiles WHERE customer_code=$1',
      [found.customer_code],
    );
    const decisions = await db.query(
      `SELECT d.outcome, d.comment, d.decided_at, u.email FROM decisions d JOIN users u ON u.id = d.user_id
       WHERE d.case_id=$1 ORDER BY d.id`,
      [id],
    );
    return res.json({ ...found, usual: usual.rows[0], payments: payments.rows, decisions: decisions.rows });
  });

  app.post('/cases/:id/take', staff, async (req, res) => {
    const id = caseId(req);
    if (!id) return res.status(404).json({ error: 'no such case' });
    const userId = res.locals.user.id;
    return inTransaction(res, async (client) => {
      // One statement, so two people cannot both take the case.
      const taken = await client.query(
        `UPDATE cases SET owner_id=$2 WHERE id=$1 AND status='OPEN' AND (owner_id IS NULL OR owner_id=$2)`,
        [id, userId],
      );
      if (!taken.rowCount) return [409, { error: 'case is closed, taken or does not exist' }];
      await client.query('INSERT INTO audit_log (user_id, event, detail) VALUES ($1,$2,$3)', [userId, 'case_taken', { case: id }]);
      return [200, { taken: id }];
    });
  });

  app.post('/cases/:id/decision', staff, async (req, res) => {
    const id = caseId(req);
    const body = decisionBody.safeParse(req.body);
    if (!id) return res.status(404).json({ error: 'no such case' });
    if (!body.success) return res.status(400).json({ error: 'outcome, comment and paymentsSeen are required' });
    const { outcome, comment, paymentsSeen } = body.data;
    const userId = res.locals.user.id;

    return inTransaction(res, async (client) => {
      const found = (await client.query('SELECT customer_code FROM cases WHERE id=$1', [id])).rows[0];
      if (!found) return [404, { error: 'no such case' }];
      // Same lock order as the scoring worker (profile, then case), so no new payment can slip in.
      await client.query('SELECT 1 FROM customer_profiles WHERE customer_code=$1 FOR UPDATE', [found.customer_code]);
      const open = (await client.query('SELECT status, owner_id FROM cases WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (open.status !== 'OPEN') return [409, { error: 'case is already closed' }];
      if (open.owner_id !== userId) return [409, { error: 'take the case first' }];

      const { rows: payments } = await client.query(
        `SELECT t.* FROM scores s JOIN transactions t ON t.id = s.transaction_id
         WHERE s.case_id=$1 ORDER BY t.occurred_at`,
        [id],
      );
      if (payments.length !== paymentsSeen) return [409, { error: 'the case has changed, review it again' }];

      if (outcome === 'CONFIRMED_FRAUD') {
        await client.query(
          `INSERT INTO watchlist (recipient_id, expires_at)
           SELECT DISTINCT t.recipient_id, now() + interval '90 days'
           FROM scores s JOIN transactions t ON t.id = s.transaction_id WHERE s.case_id=$1
           ON CONFLICT (recipient_id) DO UPDATE SET expires_at = excluded.expires_at`,
          [id],
        );
      } else {
        for (const payment of payments) await addToNormal(client, payment);
      }
      await client.query('UPDATE cases SET status=$2 WHERE id=$1', [id, outcome]);
      await client.query('INSERT INTO decisions (case_id, user_id, outcome, comment) VALUES ($1,$2,$3,$4)', [
        id,
        userId,
        outcome,
        comment,
      ]);
      await client.query('INSERT INTO audit_log (user_id, event, detail) VALUES ($1,$2,$3)', [
        userId,
        'case_decided',
        { case: id, outcome },
      ]);
      return [200, { case: id, status: outcome }];
    });
  });
}
