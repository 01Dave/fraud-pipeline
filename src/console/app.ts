import express, { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { checkPassword, delaySeconds, hashPassword, hashToken, matchStep, newToken } from '../auth/crypto';
import { caseRoutes } from './cases';

export type Role = 'analyst' | 'supervisor' | 'rules_manager' | 'administrator';

const credentials = z.object({ email: z.email().max(200), password: z.string().min(1).max(200) });
const codeBody = z.object({ challenge: z.string().max(100), code: z.string().regex(/^\d{6}$/) });

export function createApp(db: Pool) {
  const app = express();
  app.use(express.json({ limit: '4kb' }));
  // Compared against when the email is unknown, so both cases take similar time.
  const dummyHash = hashPassword(newToken());

  const audit = (userId: number | null, event: string, detail: object = {}) =>
    db.query('INSERT INTO audit_log (user_id, event, detail) VALUES ($1,$2,$3)', [userId, event, detail]);

  /** Counts a try before checking it, so parallel guesses cannot slip past the delay. */
  async function claimAttempt(userId: number) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const user = (
        await client.query('SELECT failures, locked_until > now() AS locked FROM users WHERE id=$1 FOR UPDATE', [userId])
      ).rows[0];
      if (!user.locked) {
        const failures = user.failures + 1;
        await client.query(
          'UPDATE users SET failures=$2, locked_until=now() + make_interval(secs => $3) WHERE id=$1',
          [userId, failures, delaySeconds(failures)],
        );
      }
      await client.query('COMMIT');
      return !user.locked;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  app.post('/auth/login', async (req, res) => {
    const body = credentials.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'email and password are required' });
    const email = body.data.email.toLowerCase();
    const user = (await db.query('SELECT id, password_hash FROM users WHERE email=$1 AND active', [email])).rows[0];
    if (user && !(await claimAttempt(user.id))) {
      await audit(user.id, 'sign_in_delayed');
      return res.status(429).json({ error: 'wait before trying again' });
    }
    const ok = await checkPassword(body.data.password, user?.password_hash ?? (await dummyHash));
    if (!user || !ok) {
      await audit(user?.id ?? null, 'password_wrong');
      return res.status(401).json({ error: 'wrong email or password' });
    }
    // A right password is not a failure. The count only clears once the code is right too.
    await db.query('UPDATE users SET failures = greatest(failures - 1, 0), locked_until = NULL WHERE id=$1', [user.id]);
    const challenge = newToken();
    await db.query('INSERT INTO sessions (token_hash, user_id, verified) VALUES ($1,$2,false)', [
      hashToken(challenge),
      user.id,
    ]);
    return res.json({ challenge });
  });

  app.post('/auth/code', async (req, res) => {
    const body = codeBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'challenge and 6-digit code are required' });
    const challengeHash = hashToken(body.data.challenge);
    const user = (
      await db.query(
        `SELECT u.id, u.role, u.totp_secret, u.last_totp_step FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash=$1 AND NOT s.verified AND u.active AND s.created_at > now() - interval '5 minutes'`,
        [challengeHash],
      )
    ).rows[0];
    if (!user) return res.status(401).json({ error: 'sign in again' });
    if (!(await claimAttempt(user.id))) return res.status(429).json({ error: 'wait before trying again' });

    const step = matchStep(user.totp_secret, body.data.code, Number(user.last_totp_step));
    // The WHERE clause stops two requests from using the same code.
    const used =
      step !== null &&
      (await db.query(
        'UPDATE users SET last_totp_step=$2, failures=0, locked_until=NULL WHERE id=$1 AND last_totp_step < $2',
        [user.id, step],
      ));
    if (!used || used.rowCount === 0) {
      await audit(user.id, 'code_wrong');
      return res.status(401).json({ error: 'wrong code' });
    }
    const spent = await db.query('DELETE FROM sessions WHERE token_hash=$1', [challengeHash]);
    if (spent.rowCount === 0) return res.status(401).json({ error: 'sign in again' });
    const token = newToken();
    await db.query('INSERT INTO sessions (token_hash, user_id, verified) VALUES ($1,$2,true)', [hashToken(token), user.id]);
    await audit(user.id, 'signed_in');
    return res.json({ token, role: user.role });
  });

  /** Lets a request through for a live session with one of the roles (any role if none given). */
  const requireRole =
    (...roles: Role[]) =>
    async (req: Request, res: Response, next: NextFunction) => {
      const token = req.header('authorization')?.replace(/^Bearer /, '') ?? '';
      const session = (
        await db.query(
          `UPDATE sessions s SET last_seen_at = now() FROM users u
           WHERE s.token_hash=$1 AND u.id = s.user_id AND u.active AND s.verified
             AND s.last_seen_at > now() - interval '30 minutes' AND s.created_at > now() - interval '10 hours'
           RETURNING u.id, u.email, u.role`,
          [hashToken(token)],
        )
      ).rows[0];
      if (!session) return res.status(401).json({ error: 'sign in' });
      if (roles.length && !roles.includes(session.role)) return res.status(403).json({ error: 'not allowed' });
      res.locals.user = session;
      next();
    };

  app.get('/auth/me', requireRole(), (_req, res) => res.json(res.locals.user));

  app.post('/auth/logout', requireRole(), async (req, res) => {
    const token = req.header('authorization')!.replace(/^Bearer /, '');
    await db.query('DELETE FROM sessions WHERE token_hash=$1', [hashToken(token)]);
    await audit(res.locals.user.id, 'signed_out');
    res.status(204).end();
  });

  app.get('/users', requireRole('administrator'), async (_req, res) => {
    res.json((await db.query('SELECT id, email, role, active FROM users ORDER BY id')).rows);
  });

  caseRoutes(app, db, requireRole);

  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.status && err.status < 500) return res.status(err.status).json({ error: 'bad request' });
    console.error(err.message);
    res.status(503).json({ error: 'try again' });
  });

  return app;
}
