import { evaluate, Features } from '../src/rules/engine';
import { sign, verify } from '../src/shared/payment';

const usual: Features = {
  amountKobo: 1_000_000,
  history: 20,
  meanAmount: 1_000_000,
  meanLog: Math.log(1_000_000),
  stdLog: 0.3,
  maxAmount: 2_000_000,
  last10Min: 1,
  knownRecipient: true,
  newRecipients24h: 0,
  newRecipientsTotal24h: 0,
  onWatchlist: false,
  payersToRecipient24h: 0,
  knownDevice: true,
  toNewRecipientCount7d: 0,
  toNewRecipientTotal7d: 0,
};
const run = (change: Partial<Features>, set: 1 | 2 = 1) => evaluate({ ...usual, ...change }, set);
const codes = (change: Partial<Features>, set: 1 | 2 = 1) => run(change, set).signs.map((s) => s.code);

test('a usual payment scores nothing', () => expect(run({}).total).toBe(0));

test('only the highest amount sign counts', () => {
  expect(codes({ amountKobo: 5_500_000, stdLog: 0.8 })).toEqual(['LARGE_AMOUNT']); // a customer whose amounts vary a lot
  expect(codes({ amountKobo: 5_500_000, maxAmount: 1_800_000 })).toEqual(['VERY_UNUSUAL_AMOUNT']);
  expect(codes({ amountKobo: 5_500_000 })).toEqual(['UNUSUAL_AMOUNT']);
});

test('speed limits are "more than"', () => {
  expect(run({ last10Min: 5 }).total).toBe(0);
  expect(run({ last10Min: 6 }).total).toBe(30);
  expect(run({ last10Min: 11 }).total).toBe(60);
});

test('watchlist replaces the other recipient signs', () => {
  expect(codes({ onWatchlist: true, knownRecipient: false, amountKobo: 3_000_000 })).toEqual(['WATCHLIST']);
});

test('amount signs wait for history', () => {
  expect(run({ history: 4, amountKobo: 9_000_000, knownDevice: false }).total).toBe(0);
  expect(codes({ history: 0, amountKobo: 50_000_000 })).toEqual(['NEW_CUSTOMER_LARGE']);
});

test('slow build-up is off in rule set 1', () => {
  const change = { toNewRecipientCount7d: 5, toNewRecipientTotal7d: 11_000_000 };
  expect(run(change).total).toBe(0);
  expect(run(change, 2).total).toBe(60);
});

test('score stops at 100', () => {
  expect(run({ onWatchlist: true, last10Min: 12, amountKobo: 30_000_000, knownDevice: false }).total).toBe(100);
});

test('signature rejects changed bodies and old timestamps', () => {
  const now = 1_000_000_000;
  const good = sign('k', String(now), '{}');
  expect(verify('k', String(now), '{}', good, now)).toBe(true);
  expect(verify('k', String(now), '{ }', good, now)).toBe(false);
  expect(verify('k', String(now), '{}', good, now + 6 * 60_000)).toBe(false);
  expect(verify('k', 'abc', '{}', sign('k', 'abc', '{}'), now)).toBe(false);
});
