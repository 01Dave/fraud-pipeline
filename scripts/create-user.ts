// Usage: npm run create-user -- email role    (the password is read from NEW_PASSWORD)
import { Client } from 'pg';
import { hashPassword, newTotpSecret } from '../src/auth/crypto';
import { config } from '../src/shared/config';

const ROLES = ['analyst', 'supervisor', 'rules_manager', 'administrator'];

async function main() {
  const [email, role] = process.argv.slice(2);
  const password = process.env.NEW_PASSWORD ?? '';
  if (!email?.includes('@') || !ROLES.includes(role) || password.length < 12) {
    throw new Error(`give an email, a role (${ROLES.join(', ')}) and NEW_PASSWORD of 12 or more characters`);
  }
  const secret = newTotpSecret();
  const db = new Client({ connectionString: config.adminDb });
  await db.connect();
  await db.query('INSERT INTO users (email, password_hash, role, totp_secret) VALUES ($1,$2,$3,$4)', [
    email.toLowerCase(),
    await hashPassword(password),
    role,
    secret,
  ]);
  await db.end();
  console.log(`created ${email} (${role})`);
  console.log(`Add this key to your authenticator app (time-based): ${secret}`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
