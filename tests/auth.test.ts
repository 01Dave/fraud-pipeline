import { checkPassword, delaySeconds, hashPassword, matchStep, totp } from '../src/auth/crypto';

// The RFC 6238 test key "12345678901234567890" in base32.
const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('codes match the RFC 6238 test values', () => {
  expect(totp(KEY, Math.floor(59 / 30))).toBe('287082');
  expect(totp(KEY, Math.floor(1111111109 / 30))).toBe('081804');
});

test('a code cannot be used twice', () => {
  const now = 59_000;
  expect(matchStep(KEY, '287082', 0, now)).toBe(1);
  expect(matchStep(KEY, '287082', 1, now)).toBeNull();
});

test('passwords are checked against a salted hash', async () => {
  const stored = await hashPassword('correct horse battery');
  expect(await checkPassword('correct horse battery', stored)).toBe(true);
  expect(await checkPassword('wrong', stored)).toBe(false);
  expect(await hashPassword('correct horse battery')).not.toBe(stored);
});

test('delays grow and stop at 15 minutes', () => {
  expect([3, 4, 5, 20].map(delaySeconds)).toEqual([0, 2, 4, 900]);
});
