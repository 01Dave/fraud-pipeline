import 'dotenv/config';

const env = (name: string, fallback: string) => process.env[name] ?? fallback;

export const config = {
  port: Number(env('PORT', '3000')),
  consolePort: Number(env('CONSOLE_PORT', '3001')),
  consoleDb: env('CONSOLE_DATABASE_URL', 'postgres://fraud_console:console_dev@localhost:5432/fraud'),
  adminDb: env('ADMIN_DATABASE_URL', 'postgres://fraud:fraud@localhost:5432/fraud'),
  ingestDb: env('INGEST_DATABASE_URL', 'postgres://fraud_ingest:ingest_dev@localhost:5432/fraud'),
  workerDb: env('WORKER_DATABASE_URL', 'postgres://fraud_worker:worker_dev@localhost:5432/fraud'),
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
  amqpUrl: env('AMQP_URL', 'amqp://localhost'),
};
