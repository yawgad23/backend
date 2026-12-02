import { describe, expect, it } from 'vitest';
import { ADMINISTRATOR_OWNER_EMAILS, isAdministratorOwner } from './adminOwners';

const owners = ['yawgad23@gmail.com', 'nanayawgad23@gmail.com'];

describe('server-owned administrator owner identities', () => {
  it('exports exactly the two authorized addresses in a frozen readonly list', () => {
    expect(ADMINISTRATOR_OWNER_EMAILS).toEqual(owners);
    expect(Object.isFrozen(ADMINISTRATOR_OWNER_EMAILS)).toBe(true);
  });

  it.each(owners)('recognizes %s after trimming and case normalization only', (email) => {
    expect(isAdministratorOwner(email)).toBe(true);
    expect(isAdministratorOwner(email.toUpperCase())).toBe(true);
    expect(isAdministratorOwner(` \t${email.toUpperCase()}\r\n`)).toBe(true);
  });

  it.each([
    '', ' ', 'other-admin@example.com', 'rider@example.com',
    'yawgad23+owner@gmail.com', 'nanayawgad23+owner@gmail.com',
    'yawgad23@googlemail.com', 'nanayawgad23@googlemail.com',
    'nanayawgad23@gmail.co', 'nanayawgad23@gmail.com.evil.test',
    'evilnanayawgad23@gmail.com', 'nanayawgad23@gmail.com@evil.test',
    'nanayawgad23 @gmail.com', 'nanayawgad23@gmail.com\u200b',
    'nanayawgad23\u0000@gmail.com', 'nanayawgad23@GMAIL.COM/owner',
    'yawgad23@gmail.com,nanayawgad23@gmail.com',
  ])('does not broaden owner authority to %j', (email) => {
    expect(isAdministratorOwner(email)).toBe(false);
  });

  const nonStringInputs: unknown[] = [
    undefined, null, false, true, 0, 23, NaN, {}, [], owners,
    { email: owners[1], role: 'owner' }, new String(owners[1]),
    Symbol('owner'), () => owners[1],
    { toString: () => owners[1] },
    { toString: () => { throw new Error('must not coerce untrusted values'); } },
  ];
  it.each(nonStringInputs.map((value): [unknown] => [value]))('rejects non-string input %# without coercing it', (value) => {
    expect(isAdministratorOwner(value)).toBe(false);
  });
});
