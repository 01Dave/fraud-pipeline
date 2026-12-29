// Pure scoring: no database, clock or network, so every rule can be unit tested.

export interface Features {
  amountKobo: number;
  history: number; // earlier payments in the profile
  meanAmount: number;
  meanLog: number;
  stdLog: number;
  maxAmount: number;
  last10Min: number; // payments in 10 minutes, this one included
  knownRecipient: boolean;
  newRecipients24h: number;
  newRecipientsTotal24h: number;
  onWatchlist: boolean;
  payersToRecipient24h: number; // customers paying this recipient for the first time
  knownDevice: boolean;
  toNewRecipientCount7d: number;
  toNewRecipientTotal7d: number;
}

export interface Sign {
  code: string;
  points: number;
  reason: string;
}

export const MIN_HISTORY = 5;
export const CASE_THRESHOLD = 60;
export const URGENT_THRESHOLD = 80;
const NEW_CUSTOMER_LARGE_KOBO = 500_000 * 100;
const MIN_STD_LOG = 0.25; // stops a very steady customer producing huge z-scores

export function evaluate(f: Features, ruleSet: 1 | 2 = 1): { total: number; signs: Sign[] } {
  const signs: Sign[] = [];
  const add = (code: string, points: number, reason: string) => signs.push({ code, points, reason });
  const enough = f.history >= MIN_HISTORY;
  const times = enough ? f.amountKobo / f.meanAmount : 0;

  if (times > 5) {
    const z = (Math.log(f.amountKobo) - f.meanLog) / Math.max(f.stdLog, MIN_STD_LOG);
    const usual = `${times.toFixed(1)} times the usual amount`;
    if (f.amountKobo > 3 * f.maxAmount) add('VERY_UNUSUAL_AMOUNT', 45, `${usual}, far above any past payment`);
    else if (z > 3) add('UNUSUAL_AMOUNT', 35, `${usual}, far outside the usual range`);
    else add('LARGE_AMOUNT', 15, usual);
  }

  if (f.last10Min > 10) add('PAYMENT_FLOOD', 60, `${f.last10Min} payments in 10 minutes`);
  else if (f.last10Min > 5) add('MANY_PAYMENTS', 30, `${f.last10Min} payments in 10 minutes`);

  // Only the highest of the recipient signs counts.
  if (f.onWatchlist) add('WATCHLIST', 60, 'Recipient was part of a confirmed fraud');
  else if (enough && f.newRecipients24h >= 4 && f.newRecipientsTotal24h > 10 * f.meanAmount)
    add('MANY_NEW_RECIPIENTS', 60, `${f.newRecipients24h} new recipients in 24 hours`);
  else if (!f.knownRecipient && times > 2) add('NEW_RECIPIENT', 20, 'First payment to this recipient, over twice the usual amount');

  if (f.payersToRecipient24h > 5)
    add('MANY_PAYING_ONE', 40, `${f.payersToRecipient24h} customers started paying this recipient in 24 hours`);

  if (enough && !f.knownDevice && (times > 2 || f.last10Min > 5))
    add('NEW_DEVICE', 30, 'Device not used before');

  if (!enough && f.amountKobo >= NEW_CUSTOMER_LARGE_KOBO)
    add('NEW_CUSTOMER_LARGE', 15, 'Large amount from a customer with little history');

  if (ruleSet === 2 && enough && f.toNewRecipientCount7d >= 5 && f.toNewRecipientTotal7d > 10 * f.meanAmount)
    add('SLOW_BUILD_UP', 60, `${f.toNewRecipientCount7d} payments to a new recipient in a week`);

  return { total: Math.min(100, signs.reduce((sum, s) => sum + s.points, 0)), signs };
}
