import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const code = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const paymentSchema = z.object({
  id: code,
  customerCode: code,
  recipientId: code,
  deviceId: code,
  amountKobo: z.number().int().positive().max(1_000_000_000_000),
  occurredAt: z.iso.datetime(),
});
export type Payment = z.infer<typeof paymentSchema>;

export const sign = (secret: string, timestamp: string, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

export function verify(secret: string, timestamp: string, body: string, signature: string, now = Date.now()) {
  if (!(Math.abs(now - Number(timestamp)) <= 5 * 60_000)) return false;
  const expected = Buffer.from(sign(secret, timestamp, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
