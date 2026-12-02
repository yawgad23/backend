import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ db: null as any, auth: {
  verifyIdToken: vi.fn(), getUserByEmail: vi.fn(), getUserByPhoneNumber: vi.fn(),
  createUser: vi.fn(), updateUser: vi.fn(), revokeRefreshTokens: vi.fn(),
} }));
vi.mock('firebase-admin/app', () => ({ getApps: () => [{}], initializeApp: vi.fn(), cert: vi.fn() }));
vi.mock('firebase-admin/firestore', () => ({ getFirestore: () => mocks.db, FieldPath: { documentId: () => '__name__' } }));
vi.mock('firebase-admin/auth', () => ({ getAuth: () => mocks.auth }));
import { registerAdminSettingsRoutes } from './adminSettingsRoutes';
import { createAdministratorAccessProof, registerAdminAccessCodeRoutes } from './adminAccessCode';
import { hasAdministratorEmailAccess } from './adminAuthorization';
import { adminFirestore } from './firebaseAdmin';
import { contactClaimDocumentId } from './accountContactClaims';
import { administratorCreationInput, claimAdministratorCreationAttempt, ADMINISTRATOR_CREATION_LIMITS } from './administratorProvisioning';

const owner = 'yawgad23@gmail.com';
const secondOwner = 'nanayawgad23@gmail.com';
const ownerIdentities = [
  { token: 'owner', email: owner, uid: 'owner-uid' },
  { token: 'second-owner', email: secondOwner, uid: 'second-owner-uid' },
] as const;
const email = 'new-admin@example.com';
const phone = '+233241220725';
const password = 'Test-Only-Strong-Password9';
const body = () => ({ name: 'New Administrator', email, phone, password });
type Ref = { collection: string; id: string };
type Query = { collection: string; filters: Array<[string, any]>; cap: number; start?: string };
type Item = { data: Record<string, any>; version: number };
let store: Map<string, Item>;
let nextId: number;
let failTx: ((writes: Write[]) => boolean) | null;
let loseAcknowledgement: ((writes: Write[]) => boolean) | null;
let beforeCommit: (() => void) | null;
type Write = { ref: Ref; data: any; merge?: boolean; create?: boolean };
const key = (ref: Ref) => `${ref.collection}/${ref.id}`;
function read(collection: string, id = email) { return store.get(`${collection}/${id}`)?.data; }
function put(collection: string, id: string, data: any) {
  const path = `${collection}/${id}`;
  store.set(path, { data: structuredClone(data), version: (store.get(path)?.version || 0) + 1 });
}
function snapshot(ref: Ref, source = store): any {
  const item = source.get(key(ref));
  return { id: ref.id, ref, exists: Boolean(item), data: () => structuredClone(item?.data), get: (field: string) => item?.data[field] };
}
function docs(q: Query, source = store): any[] {
  return [...source.entries()].filter(([path, item]) => path.startsWith(`${q.collection}/`)
    && (!q.start || path.split('/')[1] > q.start)
    && q.filters.every(([field, value]) => item.data[field] === value))
    .sort(([a], [b]) => a.localeCompare(b)).slice(0, q.cap)
    .map(([path]) => snapshot({ collection: q.collection, id: path.split('/')[1] }, source));
}
function query(collection: string, filters: Array<[string, any]> = [], cap = Infinity, start?: string): any {
  const q: Query = { collection, filters, cap, start };
  return { ...q, where: (field: string, _op: string, value: any) => query(collection, [...filters, [field, value]], cap, start),
    limit: (n: number) => query(collection, filters, n, start), orderBy: () => query(collection, filters, cap, start),
    startAfter: (snap: any) => query(collection, filters, cap, snap.id),
    get: async () => { const result = docs(q); return { docs: result, empty: !result.length, size: result.length }; },
    doc: (id = `generated-${++nextId}`) => {
      const ref = { collection, id };
      return { ...ref, get: async () => snapshot(ref), set: async (data: any, options?: any) => put(collection, id, options?.merge ? { ...read(collection, id), ...data } : data) };
    } };
}
async function runTransaction(callback: (tx: any) => Promise<any>) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const view = structuredClone(store);
    const reads = new Map<string, number | undefined>();
    const writes: Write[] = [];
    const tx = {
      get: async (ref: Ref) => {
        expect(writes).toHaveLength(0);
        reads.set(key(ref), view.get(key(ref))?.version);
        return snapshot(ref, view);
      },
      set: (ref: Ref, data: any, options?: any) => writes.push({ ref, data, merge: options?.merge }),
      create: (ref: Ref, data: any) => writes.push({ ref, data, create: true }),
      update: (ref: Ref, data: any) => writes.push({ ref, data, merge: true }),
    };
    const result = await callback(tx);
    const hook = beforeCommit; beforeCommit = null; hook?.();
    if ([...reads].some(([path, version]) => store.get(path)?.version !== version)) continue;
    if (failTx?.(writes)) throw Object.assign(new Error(`injected Firestore failure: ${password}`), { request: { password } });
    for (const write of writes) {
      if (write.create && store.has(key(write.ref))) throw new Error('already exists');
      put(write.ref.collection, write.ref.id, write.merge ? { ...read(write.ref.collection, write.ref.id), ...write.data } : write.data);
    }
    if (loseAcknowledgement?.(writes)) throw new Error(`commit acknowledgement lost: ${password}`);
    return result;
  }
  throw new Error('contention exhausted');
}
let server: ReturnType<ReturnType<typeof express>['listen']>;
let origin: string;
beforeAll(async () => {
  const app = express(); app.use(express.json()); registerAdminAccessCodeRoutes(app); registerAdminSettingsRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
beforeEach(() => {
  vi.clearAllMocks(); store = new Map(); nextId = 0; failTx = beforeCommit = loseAcknowledgement = null;
  mocks.db = { collection: query, runTransaction };
  vi.stubEnv('ADMIN_DASHBOARD_PIN', 'test-code');
  mocks.auth.verifyIdToken.mockImplementation(async (token: string) => {
    if (token === 'bad') throw new Error('invalid');
    if (token === 'owner') return { uid: 'owner-uid', email: owner };
    if (token === 'second-owner') return { uid: 'second-owner-uid', email: secondOwner };
    if (token === 'admin') return { uid: 'other-admin-uid', email: 'other-admin@example.com' };
    return { uid: 'rider', email: 'rider@example.com' };
  });
  const absent = async () => { throw { code: 'auth/user-not-found' }; };
  mocks.auth.getUserByEmail.mockImplementation(absent);
  mocks.auth.getUserByPhoneNumber.mockImplementation(absent);
  mocks.auth.createUser.mockImplementation(async (input: any) => ({ uid: input.uid }));
  mocks.auth.updateUser.mockImplementation(async (uid: string) => ({ uid }));
  mocks.auth.revokeRefreshTokens.mockResolvedValue(undefined);
  put('admin_access', 'other-admin@example.com', { email: 'other-admin@example.com', is_active: true });
});
function headers(token = 'owner', proof?: string) {
  const identity = token === 'second-owner' ? secondOwner
    : token === 'admin' ? 'other-admin@example.com' : token === 'rider' ? 'rider@example.com' : owner;
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
    'x-hy3n-admin-access': proof ?? createAdministratorAccessProof(identity, 'test-code', Date.now() + 60_000) };
}
async function post(input: any = body(), requestHeaders: any = headers()) {
  const response = await fetch(`${origin}/api/admin/administrators`, { method: 'POST', headers: requestHeaders, body: JSON.stringify(input) });
  return { status: response.status, body: await response.json() as any };
}
async function access(isActive: boolean, target = email, token = 'owner') {
  const response = await fetch(`${origin}/api/admin/access/${encodeURIComponent(target)}`, { method: 'PUT', headers: headers(token), body: JSON.stringify({ isActive }) });
  return { status: response.status, body: await response.json() as any };
}
async function get(path: string, requestHeaders: any = headers()) {
  const response = await fetch(`${origin}${path}`, { headers: requestHeaders });
  return { status: response.status, body: await response.json() as any };
}
function assertBlocked() {
  expect(read('admin_access')?.is_active).toBe(false);
  expect(read('admin_access')?.provisioning_status).not.toBe('complete');
}

describe('both server-owned administrator identities', () => {
  it.each(ownerIdentities)('accepts verified $email without database grants and issues an identity-bound code proof', async ({ token, email: ownerEmail }) => {
    const before = structuredClone(store);
    const session = await get('/api/admin/session', headers(token, ''));
    expect(session).toEqual({ status: 200, body: { administrator: ownerEmail, accessCodeRequired: true, accessGranted: false } });
    const verification = await fetch(`${origin}/api/admin/access-code/verify`, {
      method: 'POST', headers: headers(token, ''), body: JSON.stringify({ accessCode: 'test-code' }),
    });
    expect(verification.status).toBe(200);
    const verified = await verification.json() as any;
    expect(verified.accessProof).toEqual(expect.any(String));
    expect((await get('/api/admin/settings', headers(token, verified.accessProof))).body.administrator)
      .toEqual({ email: ownerEmail, canManageAccess: true });
    const otherToken = token === 'owner' ? 'second-owner' : 'owner';
    expect((await get('/api/admin/settings', headers(otherToken, verified.accessProof))).status).toBe(401);
    expect(store).toEqual(before);
    expect(mocks.auth.createUser).not.toHaveBeenCalled(); expect(mocks.auth.updateUser).not.toHaveBeenCalled();
  });

  it.each(ownerIdentities)('overlays both protected owners for $email even when canonical and legacy records disagree', async ({ token, email: ownerEmail }) => {
    for (const [index, protectedEmail] of [owner, secondOwner].entries()) {
      put('admin_access', protectedEmail, { email: protectedEmail, role: 'admin', is_active: false, provisioning_status: 'failed', name: 'Old revoked row' });
      put('admin_access', `legacy-owner-${index}`, { email: ` ${protectedEmail.toUpperCase()} `, role: 'admin', is_active: true });
    }
    put('rider_profiles', 'second-owner-uid', { email: secondOwner, user_id: 'second-owner-uid', name: 'Existing rider', role: 'rider' });
    put('driver_profiles', 'second-owner-existing-driver', { email: secondOwner, user_id: 'existing-driver', role: 'driver' });
    const before = structuredClone(store);
    const settings = await get('/api/admin/settings', headers(token));
    expect(settings.status).toBe(200);
    expect(settings.body.administrator).toEqual({ email: ownerEmail, canManageAccess: true });
    const listing = await get('/api/admin/access', headers(token));
    expect(listing.status).toBe(200);
    for (const protectedEmail of [owner, secondOwner]) {
      const rows = listing.body.administrators.filter((record: any) => record.email === protectedEmail);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: protectedEmail, email: protectedEmail, role: 'owner', isActive: true });
      expect(await hasAdministratorEmailAccess(` ${protectedEmail.toUpperCase()} `)).toBe(true);
    }
    expect(store).toEqual(before);
    expect(mocks.auth.createUser).not.toHaveBeenCalled(); expect(mocks.auth.updateUser).not.toHaveBeenCalled();
    expect(mocks.auth.revokeRefreshTokens).not.toHaveBeenCalled();
  });

  it.each(ownerIdentities)('lists both owner rows for $email when no owner access documents exist', async ({ token }) => {
    const before = structuredClone(store);
    const result = await get('/api/admin/access', headers(token));
    expect(result.status).toBe(200);
    expect(result.body.administrators.filter((record: any) => record.role === 'owner').map((record: any) => record.email).sort())
      .toEqual([owner, secondOwner].sort());
    expect(store).toEqual(before);
  });

  it.each(ownerIdentities.flatMap(({ token }) => [owner, secondOwner].map((target) => ({ token, target }))))
    ('$token cannot revoke protected $target, including normalized input', async ({ token, target }) => {
      put('admin_access', target, { email: target, is_active: false, role: 'admin' });
      const before = structuredClone(store);
      for (const spelling of [target, ` ${target.toUpperCase()} `]) {
        expect((await access(false, spelling, token)).status).toBe(400);
      }
      expect(store).toEqual(before);
      expect(await hasAdministratorEmailAccess(target)).toBe(true);
      expect(mocks.auth.createUser).not.toHaveBeenCalled(); expect(mocks.auth.updateUser).not.toHaveBeenCalled();
      expect(mocks.auth.revokeRefreshTokens).not.toHaveBeenCalled();
    });

  it.each(ownerIdentities)('lets $email manage ordinary access without changing owner accounts, roles, or passwords', async ({ token }) => {
    const existingOwnerRecords = [
      ['admin_access', secondOwner, { email: secondOwner, role: 'admin', is_active: false, user_id: 'second-owner-uid' }],
      ['rider_profiles', 'second-owner-uid', { email: secondOwner, role: 'rider', user_id: 'second-owner-uid' }],
      ['driver_profiles', 'existing-driver', { email: secondOwner, role: 'driver', user_id: 'existing-driver' }],
    ] as const;
    for (const [collection, id, record] of existingOwnerRecords) put(collection, id, record);
    const before = new Map(existingOwnerRecords.map(([collection, id]) => [`${collection}/${id}`, structuredClone(store.get(`${collection}/${id}`))]));
    expect((await access(true, 'managed-admin@example.com', token)).status).toBe(200);
    expect((await access(false, 'managed-admin@example.com', token)).status).toBe(200);
    for (const [path, record] of before) expect(store.get(path)).toEqual(record);
    expect(mocks.auth.createUser).not.toHaveBeenCalled(); expect(mocks.auth.updateUser).not.toHaveBeenCalled();
    expect(mocks.auth.revokeRefreshTokens).not.toHaveBeenCalled();
  });

  it.each([
    'yawgad23+owner@gmail.com', 'nanayawgad23+owner@gmail.com', 'nanayawgad23@gmail.com.evil.test',
    'nanayawgad23@googlemail.com', 'nanayawgad23@gmail.co',
  ])('does not recognize lookalike verified email %s as an owner, even with forged owner fields', async (lookalike) => {
    mocks.auth.verifyIdToken.mockResolvedValue({ uid: 'lookalike-uid', email: lookalike, role: 'owner', ownerEmail: secondOwner });
    const requestHeaders = headers('lookalike', createAdministratorAccessProof(lookalike, 'test-code', Date.now() + 60_000));
    expect((await get('/api/admin/settings', requestHeaders)).status).toBe(403);
    put('admin_access', lookalike, { email: lookalike, role: 'owner', is_active: true });
    const before = structuredClone(store);
    const settings = await get('/api/admin/settings', requestHeaders);
    expect(settings.status).toBe(200);
    expect(settings.body.administrator).toEqual({ email: lookalike, canManageAccess: false });
    expect((await get('/api/admin/access', requestHeaders)).status).toBe(403);
    expect((await post({ ...body(), role: 'owner', ownerEmail: secondOwner, uid: 'second-owner-uid' }, requestHeaders)).status).toBe(403);
    expect(store).toEqual(before); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });

  it('keeps ordinary administrator settings access but rejects owner-only listing, creation, and updates', async () => {
    const before = structuredClone(store);
    const settings = await get('/api/admin/settings', headers('admin'));
    expect(settings.status).toBe(200);
    expect(settings.body.administrator).toEqual({ email: 'other-admin@example.com', canManageAccess: false });
    expect((await get('/api/admin/access', headers('admin'))).status).toBe(403);
    expect((await post(body(), headers('admin'))).status).toBe(403);
    expect((await access(true, email, 'admin')).status).toBe(403);
    expect(store).toEqual(before); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
});

describe('administrator creation protected route and validation', () => {
  it.each([
    ['anonymous', {}, 401], ['bad token', headers('bad'), 401], ['non-admin', headers('rider'), 403],
    ['non-owner admin', headers('admin'), 403], ['missing proof', headers('owner', ''), 401],
    ['invalid proof', headers('owner', 'invalid'), 401],
    ['another identity proof', headers('owner', createAdministratorAccessProof('other-admin@example.com', 'test-code', Date.now() + 60_000)), 401],
    ['second owner missing proof', headers('second-owner', ''), 401],
    ['second owner invalid proof', headers('second-owner', 'invalid'), 401],
    ['second owner with first owner proof', headers('second-owner', createAdministratorAccessProof(owner, 'test-code', Date.now() + 60_000)), 401],
    ['first owner with second owner proof', headers('owner', createAdministratorAccessProof(secondOwner, 'test-code', Date.now() + 60_000)), 401],
  ])('rejects %s before any write or Auth creation', async (_label, requestHeaders, status) => {
    const before = structuredClone(store);
    const result = await post(body(), requestHeaders);
    expect(result.status).toBe(status); expect(result.body.error).toBeTruthy();
    expect(store).toEqual(before); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('fails closed on authorization storage failure without creating a limit or account', async () => {
    vi.spyOn(adminFirestore, 'get').mockRejectedValue(new Error('authorization store down'));
    const before = structuredClone(store);
    expect((await post(body(), headers('admin'))).status).toBe(401);
    expect(store).toEqual(before); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it.each(ownerIdentities)('creates only a new disabled Auth account for $email then enables it and returns the exact safe contract', async ({ token, email: ownerEmail }) => {
    const result = await post({ ...body(), name: '  New Administrator  ', email: '  NEW-ADMIN@EXAMPLE.COM ' }, headers(token));
    expect(result.status).toBe(201);
    expect(result.body).toEqual({ administrator: { id: email, email, name: 'New Administrator', phone, role: 'admin', isActive: true, userId: expect.stringMatching(/^admin_/) } });
    const uid = result.body.administrator.userId;
    expect(mocks.auth.createUser).toHaveBeenCalledWith({ uid, email, phoneNumber: phone, displayName: 'New Administrator', password, disabled: true });
    expect(mocks.auth.updateUser).toHaveBeenCalledWith(uid, { disabled: false });
    expect(read('admin_access')).toMatchObject({ provisioning_status: 'complete', is_active: true, user_id: uid, created_by: ownerEmail, updated_by: ownerEmail });
    expect([...store.keys()].filter((path) => path.startsWith('account_contact_claims/'))).toHaveLength(4);
    expect(JSON.stringify([...store])).not.toContain(password);
    expect(read(ADMINISTRATOR_CREATION_LIMITS, [...store.keys()].find((path) => path.startsWith(`${ADMINISTRATOR_CREATION_LIMITS}/`))!.split('/')[1])?.attempts).toHaveLength(1);
    expect(await hasAdministratorEmailAccess(email)).toBe(true);
  });
  const invalid: Array<[string, any]> = [
    ['name missing', { name: undefined }], ['blank name', { name: '  ' }], ['name too long', { name: 'A'.repeat(121) }], ['name object', { name: {} }],
    ['email missing', { email: undefined }], ['bad email', { email: 'bad' }], ['email slash', { email: 'x/y@example.com' }],
    ['email too long', { email: `${'a'.repeat(250)}@example.com` }], ['phone missing', { phone: undefined }],
    ['Ghana trunk zero', { phone: '+233024122072' }],
    ['local phone', { phone: '0241220725' }], ['phone spaces', { phone: '+233 241220725' }], ['Ghana wrong length', { phone: '+23312345' }],
    ['phone too short', { phone: '+1234567' }], ['phone leading zero', { phone: '+0233241220725' }], ['phone too long', { phone: '+1234567890123456' }],
    ['password missing', { password: undefined }], ['short password', { password: 'Abcdef1!' }],
    ['no upper', { password: 'abcdefghijk9!' }], ['no lower', { password: 'ABCDEFGHIJK9!' }],
    ['no number', { password: 'Abcdefghijkl!' }], ['no symbol', { password: 'Abcdefghijkl9' }],
    ['spaces are not symbol', { password: 'Abcdefghijk9 ' }], ['too long', { password: `Ab1!${'x'.repeat(125)}` }], ['password object', { password: { value: password } }],
  ];
  it.each(invalid)('rejects %s with a fixed error and no provisioning', async (_label, patch) => {
    const result = await post({ ...body(), ...patch });
    expect(result.status).toBe(400); expect(result.body.code).toBe('INVALID_ADMINISTRATOR_INPUT');
    expect(result.body.error).not.toContain(password); expect(read('admin_access')).toBeUndefined();
    expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('accepts non-Ghana E164 numbers and boundary password lengths without trimming', () => {
    expect(administratorCreationInput({ ...body(), phone: '+14155552671', password: 'Ab1!12345678' }).phone).toBe('+14155552671');
    expect(administratorCreationInput({ ...body(), password: `Ab1!${'x'.repeat(124)}` }).password).toHaveLength(128);
    expect(administratorCreationInput({ ...body(), password: ` ${password} ` }).password).toBe(` ${password} `);
  });
  it('strips untrusted role, owner, UID, and activation values', async () => {
    const result = await post({ ...body(), role: 'owner', uid: 'owner-uid', isActive: true, ownerEmail: owner });
    expect(result.status).toBe(201); expect(result.body.administrator.role).toBe('admin');
    expect(mocks.auth.createUser.mock.calls[0][0].uid).not.toBe('owner-uid');
  });
});

describe('distributed fail-closed owner rate limit', () => {
  it.each(ownerIdentities)('counts validation failures for $email and permits only 10 attempts per 15 minutes', async ({ token }) => {
    for (let index = 0; index < 10; index++) expect((await post({}, headers(token))).status).toBe(400);
    expect((await post(body(), headers(token))).status).toBe(429); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('keeps the owners in distinct verified-UID rate buckets and ignores all caller-supplied owner identity fields', async () => {
    for (const { token, uid, email: ownerEmail } of ownerIdentities) {
      const requestHeaders = { ...headers(token), 'x-user-id': 'forged-common-uid', 'x-owner-email': secondOwner };
      const input = { ...body(), password: '', uid: 'forged-common-uid', userId: 'forged-common-uid', email: ownerEmail, ownerEmail: secondOwner };
      expect((await post(input, requestHeaders)).status).toBe(400);
      const digest = createHash('sha256').update(uid).digest('hex');
      expect(read(ADMINISTRATOR_CREATION_LIMITS, digest)?.attempts).toHaveLength(1);
    }
    const paths = [...store.keys()].filter((path) => path.startsWith(`${ADMINISTRATOR_CREATION_LIMITS}/`));
    expect(paths).toHaveLength(2);
    expect(read(ADMINISTRATOR_CREATION_LIMITS, createHash('sha256').update('forged-common-uid').digest('hex'))).toBeUndefined();
    for (let index = 1; index < 10; index++) expect((await post({}, headers('owner'))).status).toBe(400);
    expect((await post({}, headers('owner'))).status).toBe(429);
    expect((await post({}, headers('second-owner'))).status).toBe(400);
    expect(read(ADMINISTRATOR_CREATION_LIMITS, createHash('sha256').update('second-owner-uid').digest('hex'))?.attempts).toHaveLength(2);
    expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('serializes concurrent requests through transactions', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => claimAdministratorCreationAttempt('owner-uid').then(() => 200, (e) => e.status)));
    expect(results.filter((status) => status === 200)).toHaveLength(10);
    expect(results.filter((status) => status === 429)).toHaveLength(2);
  });
  it('uses verified UID rather than caller supplied UID, and supports stable identity fallback', async () => {
    await post({ ...body(), uid: 'forged', password: '' });
    const keys = [...store.keys()].filter((path) => path.startsWith(`${ADMINISTRATOR_CREATION_LIMITS}/`));
    expect(keys).toHaveLength(1); expect(keys[0]).not.toContain('owner-uid');
    mocks.auth.verifyIdToken.mockResolvedValue({ email: owner });
    expect((await post({})).status).toBe(400);
    expect([...store.keys()].filter((path) => path.startsWith(`${ADMINISTRATOR_CREATION_LIMITS}/`))).toHaveLength(2);
  });
  it('expires old attempts and rejects malformed persisted limits', async () => {
    const now = Date.now(); const date = vi.spyOn(Date, 'now').mockReturnValue(now);
    for (let n = 0; n < 10; n++) await claimAdministratorCreationAttempt('owner-uid');
    date.mockReturnValue(now + 15 * 60 * 1000 + 1);
    await expect(claimAdministratorCreationAttempt('owner-uid')).resolves.toBeUndefined();
    const path = [...store.keys()].find((path) => path.startsWith(`${ADMINISTRATOR_CREATION_LIMITS}/`))!;
    put(ADMINISTRATOR_CREATION_LIMITS, path.split('/')[1], { attempts: ['bad'] });
    expect((await post()).status).toBe(503);
  });
  it('fails closed on rate storage outage without calling Auth mutation', async () => {
    failTx = (writes) => writes.some((write) => write.ref.collection === ADMINISTRATOR_CREATION_LIMITS);
    const result = await post(); expect(result.status).toBe(503);
    expect(mocks.auth.createUser).not.toHaveBeenCalled(); expect(read('admin_access')).toBeUndefined();
    expect(JSON.stringify(result.body)).not.toContain(password);
  });
});

describe('duplicate contacts and provisioning races', () => {
  it.each(ownerIdentities.flatMap(({ token }) => ['email', 'phone', 'owner', 'second-owner'].map((kind) => ({ token, kind }))))
    ('never modifies an existing Auth account as $token ($kind)', async ({ token, kind }) => {
    if (kind === 'email') mocks.auth.getUserByEmail.mockResolvedValue({ uid: 'existing' });
    if (kind === 'phone') mocks.auth.getUserByPhoneNumber.mockResolvedValue({ uid: 'existing' });
    const result = await post(kind === 'owner' ? { ...body(), email: owner } : kind === 'second-owner' ? { ...body(), email: secondOwner } : body(), headers(token));
    expect(result.status).toBe(409); expect(mocks.auth.createUser).not.toHaveBeenCalled(); expect(mocks.auth.updateUser).not.toHaveBeenCalled();
  });
  it.each(ownerIdentities.flatMap(({ token }) => [owner, secondOwner].map((target) => ({ token, target }))))
    ('protects reserved owner email $target from normalized duplicate input by $token before Auth lookup', async ({ token, target }) => {
      const before = structuredClone(store);
      const result = await post({ ...body(), email: ` ${target.toUpperCase()} ` }, headers(token));
      expect(result.status).toBe(409); expect(result.body.code).toBe('ADMINISTRATOR_CONTACT_IN_USE');
      expect(mocks.auth.getUserByEmail).not.toHaveBeenCalled(); expect(mocks.auth.getUserByPhoneNumber).not.toHaveBeenCalled();
      expect(mocks.auth.createUser).not.toHaveBeenCalled(); expect(mocks.auth.updateUser).not.toHaveBeenCalled();
      expect(mocks.auth.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(new Map([...store].filter(([path]) => !path.startsWith(`${ADMINISTRATOR_CREATION_LIMITS}/`)))).toEqual(before);
    });
  it.each([
    ['rider_profiles', { email: ' NEW-ADMIN@EXAMPLE.COM ', user_id: 'rider' }],
    ['driver_profiles', { phone: '0241220725', user_id: 'driver' }],
    ['rider_profiles', { phone_number: '+233 24 122 0725' }],
    ['driver_profiles', { mobile_number: '233241220725' }],
    ['admin_access', { email, is_active: false }], ['admin_access', { phone, is_active: false }],
  ])('rejects existing profile or legacy admin in %s', async (collection, profile) => {
    put(collection, 'legacy', profile);
    expect((await post()).status).toBe(409); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it.each(['+1 (415) 555-2671', '0014155552671'])('rejects formatted international phone on legacy profile: %s', async (legacyPhone) => {
    put('rider_profiles', 'legacy', { phone_number: legacyPhone });
    expect((await post({ ...body(), phone: '+14155552671' })).status).toBe(409);
    expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it.each(['rider', 'driver'] as const)('respects existing %s contact claims even without profiles', async (role) => {
    put('account_contact_claims', contactClaimDocumentId(role, 'phone', phone), { owner_uid: 'existing' });
    expect((await post()).status).toBe(409); expect(read('admin_access')).toBeUndefined();
    expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('fails closed if legacy profile scan is truncated', async () => {
    vi.spyOn(adminFirestore, 'listAll').mockResolvedValue({ records: [], truncated: true });
    expect((await post()).status).toBe(503); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('fails closed on an Auth lookup failure other than not-found', async () => {
    mocks.auth.getUserByEmail.mockRejectedValue({ code: 'auth/internal-error', password });
    expect((await post()).status).toBe(503); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('permits only one concurrent creation for the same email', async () => {
    const results = await Promise.all([post(), post()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(mocks.auth.createUser).toHaveBeenCalledTimes(1);
  });
  it('permits only one concurrent creation for the same phone with different email', async () => {
    const results = await Promise.all([post(), post({ ...body(), email: 'second-admin@example.com' })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(mocks.auth.createUser).toHaveBeenCalledTimes(1);
  });
  it.each(ownerIdentities)('never resets a successfully provisioned account on replay by $email', async ({ token }) => {
    expect((await post(body(), headers(token))).status).toBe(201);
    const creates = mocks.auth.createUser.mock.calls.length; const updates = mocks.auth.updateUser.mock.calls.length;
    expect((await post({ ...body(), password: 'Other-Test-Password9!' }, headers(token))).status).toBe(409);
    expect(mocks.auth.createUser).toHaveBeenCalledTimes(creates); expect(mocks.auth.updateUser).toHaveBeenCalledTimes(updates);
  });
  it('rejects an Auth uniqueness race without touching the existing Auth user', async () => {
    mocks.auth.createUser.mockRejectedValue({ code: 'auth/email-already-exists', message: password, request: { password } });
    expect((await post()).status).toBe(409); assertBlocked();
    expect(mocks.auth.updateUser).not.toHaveBeenCalled();
    expect((await post()).status).toBe(409); expect(mocks.auth.createUser).toHaveBeenCalledTimes(1);
  });
  it('rechecks canonical state after a concurrent legacy grant', async () => {
    mocks.auth.getUserByPhoneNumber.mockImplementation(async () => {
      beforeCommit = () => put('admin_access', email, { email, is_active: true });
      throw { code: 'auth/user-not-found' };
    });
    // Rate transaction happens before the hook is installed; reservation retry sees the canonical grant.
    expect((await post()).status).toBe(409); expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('retries safely and rejects a competing app contact claim committed during reservation', async () => {
    mocks.auth.getUserByPhoneNumber.mockImplementation(async () => {
      beforeCommit = () => put('account_contact_claims', contactClaimDocumentId('driver', 'phone', phone), { owner_uid: 'competing-driver' });
      throw { code: 'auth/user-not-found' };
    });
    expect((await post()).status).toBe(409); expect(mocks.auth.createUser).not.toHaveBeenCalled();
    expect(read('admin_access')).toBeUndefined();
  });
});

describe('Firebase/Firestore partial failure, recovery and revoke interactions', () => {
  it('does not create Auth if reservation acknowledgement is lost after its commit', async () => {
    loseAcknowledgement = (writes) => writes.some((write) => write.create && write.ref.collection === 'admin_access');
    expect((await post()).status).toBe(503); assertBlocked();
    expect(read('admin_access')?.provisioning_status).toBe('provisioning');
    expect(mocks.auth.createUser).not.toHaveBeenCalled();
    expect((await post()).status).toBe(409); expect((await access(true)).status).toBe(409);
  });
  it('returns confirmed success when final activation committed but its acknowledgement was lost', async () => {
    loseAcknowledgement = (writes) => writes.some((write) => write.data.provisioning_status === 'complete');
    expect((await post()).status).toBe(201);
    expect(read('admin_access')).toMatchObject({ provisioning_status: 'complete', is_active: true });
    expect(mocks.auth.updateUser).toHaveBeenCalledTimes(1);
    expect((await post()).status).toBe(409); expect(mocks.auth.createUser).toHaveBeenCalledTimes(1);
  });
  it('keeps Auth disabled and reservations blocked if Firebase creation fails or times out', async () => {
    mocks.auth.createUser.mockRejectedValue({ code: 'auth/internal-error', password });
    expect((await post()).status).toBe(503); assertBlocked();
    expect(mocks.auth.updateUser).not.toHaveBeenCalled(); expect(await hasAdministratorEmailAccess(email)).toBe(false);
    expect((await access(true)).status).toBe(409);
  });
  it('does not call Auth if reservation commit fails', async () => {
    failTx = (writes) => writes.some((write) => write.create && write.ref.collection === 'admin_access');
    expect((await post()).status).toBe(503); expect(read('admin_access')).toBeUndefined();
    expect(mocks.auth.createUser).not.toHaveBeenCalled();
  });
  it('compensates an Auth enabling failure without leaking the SDK request', async () => {
    mocks.auth.updateUser.mockImplementation(async (_uid: string, patch: any) => {
      if (patch.disabled === false) throw new Error(`SDK request password=${password}`);
      return {};
    });
    expect((await post()).status).toBe(503); assertBlocked();
    expect(mocks.auth.updateUser).toHaveBeenLastCalledWith(expect.stringMatching(/^admin_/), { disabled: true });
    expect(mocks.auth.revokeRefreshTokens).toHaveBeenCalledOnce();
  });
  it('disables the freshly created Auth user and preserves locks if final activation fails', async () => {
    failTx = (writes) => writes.some((write) => write.data.provisioning_status === 'complete');
    expect((await post()).status).toBe(503); assertBlocked();
    expect(mocks.auth.updateUser).toHaveBeenLastCalledWith(expect.stringMatching(/^admin_/), { disabled: true });
    expect(await hasAdministratorEmailAccess(email)).toBe(false);
    expect((await access(true)).status).toBe(409); expect((await post()).status).toBe(409);
  });
  it('still denies dashboard access when both final commit and compensation services fail', async () => {
    failTx = (writes) => writes.some((write) => write.data.provisioning_status === 'complete' || write.data.provisioning_status === 'failed');
    mocks.auth.updateUser.mockImplementation(async (_uid: string, patch: any) => {
      if (patch.disabled === true) throw new Error(password);
      return {};
    });
    mocks.auth.revokeRefreshTokens.mockRejectedValue(new Error(password));
    expect((await post()).status).toBe(503); assertBlocked();
    expect(await hasAdministratorEmailAccess(email)).toBe(false); expect((await access(true)).status).toBe(409);
  });
  it('blocks a concurrent restore while provisioning and leaves create in control', async () => {
    mocks.auth.createUser.mockImplementation(async (input: any) => {
      expect((await access(true)).status).toBe(409);
      expect(await hasAdministratorEmailAccess(email)).toBe(false);
      return { uid: input.uid };
    });
    expect((await post()).status).toBe(201);
  });
  it('lets a concurrent revoke cancel provisioning and prevents subsequent restore', async () => {
    mocks.auth.createUser.mockImplementation(async (input: any) => {
      expect((await access(false)).status).toBe(200);
      expect(read('admin_access')?.provisioning_status).toBe('cancelled');
      return { uid: input.uid };
    });
    expect((await post()).status).toBe(409); assertBlocked();
    expect((await access(true)).status).toBe(409); expect(await hasAdministratorEmailAccess(email)).toBe(false);
  });
  it('a revoke racing activation transaction is not overwritten', async () => {
    mocks.auth.updateUser.mockImplementation(async (_uid: string, patch: any) => {
      if (patch.disabled === false) beforeCommit = () => put('admin_access', email, {
        ...read('admin_access'), is_active: false, provisioning_status: 'cancelled',
      });
      return {};
    });
    expect((await post()).status).toBe(409); assertBlocked();
  });
  it('retains ordinary grant/revoke and restore for complete administrators; never changes Auth password', async () => {
    expect((await post()).status).toBe(201);
    const updates = mocks.auth.updateUser.mock.calls.length;
    expect((await access(false)).status).toBe(200); expect(await hasAdministratorEmailAccess(email)).toBe(false);
    expect((await access(true)).status).toBe(200); expect(await hasAdministratorEmailAccess(email)).toBe(true);
    expect(mocks.auth.updateUser).toHaveBeenCalledTimes(updates);
    expect((await access(false, owner)).status).toBe(400);
    expect((await access(true, 'legacy-new@example.com')).status).toBe(200);
  });
  it.each(['provisioning', 'failed', 'cancelled'])('canonical %s record cannot be bypassed by active legacy row', async (status) => {
    put('admin_access', email, { email, is_active: true, provisioning_status: status });
    put('admin_access', 'old-generated-id', { email, is_active: true });
    expect(await hasAdministratorEmailAccess(email)).toBe(false);
    expect((await access(true)).status).toBe(409);
  });
  it('canonical revoke overrides an active legacy row but legacy-only grants still work', async () => {
    put('admin_access', 'old-generated-id', { email, is_active: true });
    expect(await hasAdministratorEmailAccess(email)).toBe(true);
    expect((await access(false)).status).toBe(200);
    expect(await hasAdministratorEmailAccess(email)).toBe(false);
  });
  it('never stores, returns or logs the password even when SDK errors contain it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const infos = vi.spyOn(console, 'info').mockImplementation(() => {});
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.auth.createUser.mockRejectedValue({ code: 'auth/internal-error', errorInfo: { message: password }, body: body() });
    const result = await post(); expect(result.status).toBe(503);
    expect(JSON.stringify([result, [...store], errors.mock.calls, infos.mock.calls, logs.mock.calls])).not.toContain(password);
    for (const call of mocks.auth.updateUser.mock.calls) expect(call[1]).not.toHaveProperty('password');
  });
  it('list contract includes phone and UID, excludes passwords and marks incomplete records inactive', async () => {
    put('admin_access', email, { ...body(), user_id: 'new-id', is_active: true, provisioning_status: 'failed', created_date: '2026-12-01' });
    const response = await fetch(`${origin}/api/admin/access`, { headers: headers() });
    const result = await response.json() as any;
    const administrator = result.administrators.find((record: any) => record.email === email);
    expect(administrator).toMatchObject({ email, phone, userId: 'new-id', isActive: false });
    expect(JSON.stringify(result)).not.toContain(password);
  });
});
