import * as amqp from 'amqplib';
import { config } from './config';

export const MAIN = 'payments';
export const RETRY = 'payments.retry';
export const DEAD = 'payments.dead';

export async function connectQueue() {
  const connection = await amqp.connect(config.amqpUrl);
  const channel = await connection.createConfirmChannel();
  await channel.assertQueue(DEAD, { durable: true });
  await channel.assertQueue(MAIN, { durable: true });
  // Messages wait here for 5 seconds, then return to the main queue.
  await channel.assertQueue(RETRY, {
    durable: true,
    messageTtl: 5000,
    deadLetterExchange: '',
    deadLetterRoutingKey: MAIN,
  });
  const send = (queue: string, body: string, attempts = 0) =>
    new Promise<void>((resolve, reject) => {
      channel.sendToQueue(queue, Buffer.from(body), { persistent: true, headers: { attempts } }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
  return { connection, channel, send };
}
