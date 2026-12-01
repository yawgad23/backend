import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ db: null as any, verify: vi.fn(), charge: vi.fn(), providerStatus: vi.fn(), review: vi.fn() }));
vi.mock('firebase-admin/app', () => ({ getApps: () => [{}], initializeApp: vi.fn(), cert: vi.fn() }));
vi.mock('firebase-admin/firestore', () => ({ getFirestore: () => mocks.db, FieldPath: { documentId: () => '__name__' } }));
vi.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: mocks.verify, getUser: vi.fn() }) }));
vi.mock('./hubtel', () => ({ chargeDriverCommission: mocks.charge, transactionStatusCheck: mocks.providerStatus,
  getMomoChannel: () => 'mtn-gh', getCommissionReference: () => 'reference', chargeRiderWalletTopUp: vi.fn() }));
vi.mock('./adminDriverVerification', async (original) => ({ ...(await original<typeof import('./adminDriverVerification')>()), readAdminDriverReview: mocks.review }));
vi.mock('./liveActivities', () => ({ sendRideLiveActivityUpdate: vi.fn(async () => ({})), sendDriverLocationLiveActivityUpdates: vi.fn(async () => ({})) }));
vi.mock('./liveRouteMetrics', () => ({ refreshDriverActiveRideRoutes: vi.fn(async () => ({})) }));
vi.mock('./email', () => ({ sendTripReceiptEmail: vi.fn(async () => false), sendVerificationEmail: vi.fn() }));

import { registerAdminAccountRoutes } from './adminAccountRoutes';
import { createAdministratorAccessProof } from './adminAccessCode';
import { adminFirestore } from './firebaseAdmin';
import { appRouter } from './routers';
import { checkPaidToday, driverFinance, driverOperations, driverTrips, hasCurrentPlatformFee } from './driverRouters';
import { router } from './trpc';
import { dispatchNextDriverRideOffer } from './driverOfferDispatch';
import { assertDriverCommissionWaiverFeeGateInTransaction, changeDriverCommissionWaiver, driverCommissionWaiverInput, DRIVER_COMMISSION_WAIVER_DURATION_MS,
  readDriverCommissionWaiver, visibleDriverCommissionWaiver } from './driverCommissionWaiver';

const instant = Date.parse('2026-12-01T16:00:00.000Z');
const uid = 'driver-1';
const admin = 'admin@example.com';
const reason = 'Driver recruitment — 30-day commission waiver';
const expiry = new Date(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString();
const input = { driverId: uid, driverName: 'Driver', momoNumber: '0241220725', serviceType: 'car' };
const caller = () => appRouter.createCaller({ uid, email: null, adminAccessProof: '' });
const context = { uid, email: null, adminAccessProof: '' };
const feeAlias = router({ checkPaidToday });
type Item = { data: Record<string, any>; version: number };
type Ref = { collection: string; id: string };
type Query = { collection: string; filters: Array<[string, any]>; cap: number };
let store: Map<string, Item>;
let nextId: number;
let attempts: number;
let failCommit: boolean;
let beforeCommit: (() => void) | null;
let beforeTransaction: (() => void) | null;
const path = (ref: Ref) => `${ref.collection}/${ref.id}`;
function put(collection: string, id: string, data: Record<string, any>) {
  const key = `${collection}/${id}`;
  store.set(key, { data: structuredClone(data), version: (store.get(key)?.version || 0) + 1 });
}
function record(collection: string, id = uid) { return store.get(`${collection}/${id}`)?.data; }
function snapshot(ref: Ref, source = store): any {
  const value = source.get(path(ref));
  return { id: ref.id, ref, exists: Boolean(value), data: () => structuredClone(value?.data) };
}
function docs(q: Query, source = store): any[] {
  return [...source.entries()].filter(([key, item]) => key.startsWith(`${q.collection}/`)
    && q.filters.every(([field, value]) => field === '__name__' ? key.split('/')[1] === value : item.data[field] === value))
    .sort(([a], [b]) => a.localeCompare(b)).slice(0, q.cap)
    .map(([key]) => snapshot({ collection: q.collection, id: key.split('/')[1] }, source));
}
function query(collection: string, filters: Array<[string, any]> = [], cap = 500): any {
  const q = { collection, filters, cap };
  return { ...q, where: (field: string, _op: string, value: any) => query(collection, [...filters, [field, value]], cap),
    orderBy: () => query(collection, filters, cap), limit: (limit: number) => query(collection, filters, limit),
    get: async () => { const result = docs(q); return { docs: result, empty: !result.length, size: result.length }; },
    doc: (id = `generated-${++nextId}`) => {
      const ref = { collection, id };
      return { ...ref, get: async () => snapshot(ref), set: async (data: any, options?: any) => put(collection, id, options?.merge ? { ...record(collection, id), ...data } : data),
        update: async (data: any) => put(collection, id, { ...record(collection, id), ...data }) };
    }, add: async (data: any) => { const id = `generated-${++nextId}`; put(collection, id, data); return { id }; } };
}
async function runTransaction(callback: (tx: any) => Promise<any>) {
  beforeTransaction?.(); beforeTransaction = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    attempts++;
    const view = structuredClone(store);
    const reads = new Map<string, number | undefined>();
    const queries: Query[] = [];
    const writes: Array<{ ref: Ref; data: any; options?: any }> = [];
    const transaction = {
      get: async (ref: Ref | Query) => {
        expect(writes).toHaveLength(0);
        if ('filters' in ref) {
          queries.push(ref); const result = docs(ref, view);
          return { docs: result, empty: !result.length };
        }
        reads.set(path(ref), view.get(path(ref))?.version);
        return snapshot(ref, view);
      },
      set: (ref: Ref, data: any, options?: any) => writes.push({ ref, data, options }),
      update: (ref: Ref, data: any) => writes.push({ ref, data, options: { merge: true } }),
    };
    const result = await callback(transaction);
    beforeCommit?.(); beforeCommit = null;
    const signature = (q: Query, source: Map<string, Item>) => JSON.stringify(docs(q, source).map((d) => [d.id, source.get(path(d.ref))?.version]));
    if ([...reads].some(([key, version]) => store.get(key)?.version !== version)
      || queries.some((q) => signature(q, view) !== signature(q, store))) continue;
    if (failCommit) throw new Error('injected commit failure');
    for (const write of writes) put(write.ref.collection, write.ref.id,
      write.options?.merge ? { ...record(write.ref.collection, write.ref.id), ...write.data } : write.data);
    return result;
  }
  throw new Error('contention exhausted');
}
function approved(extra: Record<string, any> = {}) {
  return { user_id: uid, full_name: 'Recruit Driver', approval_status: 'approved', account_status: 'active',
    service_type: 'car', is_online: true, availability_status: 'online', ride_categories: ['standard'],
    current_location: { latitude: 5.604, longitude: -0.1872, recorded_at: new Date(Date.now()).toISOString() }, ...extra };
}
function waiver() { return { durationDays: 30, grantedAt: new Date(instant).toISOString(), expiresAt: expiry,
  status: 'active', reason, grantedBy: admin, revokedAt: null, revokedBy: null }; }
function events() { return [...store.entries()].filter(([key]) => key.startsWith('account_lifecycle_events/')).map(([, value]) => value.data); }
function seedOffer() {
  put('driver_presence', uid, approved());
  put('rides', 'ride-1', { status: 'searching', category: 'standard', created_at: new Date().toISOString(),
    pickup: { lat: 5.6037, lng: -0.187 }, offered_driver_id: uid, driver_offer_attempt: 1,
    driver_offer_expires_at: new Date(Date.now() + 60_000).toISOString() });
}
let server: ReturnType<ReturnType<typeof express>['listen']>;
let origin: string;
beforeAll(async () => {
  const app = express(); app.use(express.json()); registerAdminAccountRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(instant); vi.clearAllMocks();
  store = new Map(); nextId = attempts = 0; failCommit = false; beforeCommit = beforeTransaction = null;
  mocks.db = { collection: query, runTransaction };
  vi.stubEnv('ADMIN_DASHBOARD_PIN', 'test-code'); vi.stubEnv('DRIVER_PLATFORM_FEE_GATE_ENABLED', 'true'); vi.stubEnv('DRIVER_FEE_TEST_BYPASS_DRIVER_IDS', '');
  mocks.verify.mockImplementation(async (token: string) => {
    if (token === 'bad') throw new Error('bad token');
    return { uid: 'admin-uid', email: token === 'nonadmin' ? 'nonadmin@example.com' : admin };
  });
  mocks.charge.mockResolvedValue({ success: true, status: 'pending', transactionId: 'provider-tx' });
  mocks.providerStatus.mockResolvedValue({ ResponseCode: '00', Data: { Status: 'Pending' } });
  put('admin_access', admin, { is_active: true }); put('driver_profiles', uid, approved());
  // Fake only document review, never verification/Firestore or payment logic.
  mocks.review.mockImplementation(async () => ({ profile: { id: uid, ...record('driver_profiles') }, manifest: { documentRevision: 'test-revision',
    documents: Object.fromEntries(['profilePhoto', 'ghanaCardFront', 'ghanaCardBack', 'licenseFront', 'licenseBack', 'vehiclePhoto', 'insurance', 'roadworthy']
      .map((key) => [key, { reference: null }])) } }));
});
function headers(token = 'valid', proof?: string) { return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
  'x-hy3n-admin-access': proof ?? createAdministratorAccessProof(admin, 'test-code', Date.now() + 60_000) }; }
async function http(body: any = { enabled: true, reason }, requestHeaders: any = headers(), target = uid) {
  const response = await fetch(`${origin}/api/admin/drivers/${target}/commission-waiver`, { method: 'PATCH', headers: requestHeaders, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any, cache: response.headers.get('cache-control') };
}

describe('admin commission waiver contract and authority', () => {
  it.each([
    ['anonymous', {}], ['invalid token', headers('bad')], ['nonadmin', headers('nonadmin')],
    ['missing proof', headers('valid', '')], ['invalid proof', headers('valid', 'invalid')],
    ['wrong proof actor', headers('valid', createAdministratorAccessProof('other@example.com', 'test-code', instant + 60_000))],
    ['expired proof', headers('valid', createAdministratorAccessProof(admin, 'test-code', instant - 1))],
  ])('rejects %s without writes', async (_name, authorization) => {
    const result = await http(undefined, authorization); expect([401, 403]).toContain(result.status);
    expect(record('driver_commission_waivers')).toBeUndefined(); expect(events()).toHaveLength(0); expect(attempts).toBe(0);
  });
  it.each([{}, { enabled: 'true', reason }, { enabled: true }, { enabled: true, reason: 'ab' },
    { enabled: true, reason: 'x'.repeat(501) }, { enabled: true, reason, expiresAt: expiry },
    { enabled: true, reason, durationDays: 365 }, { enabled: false, role: 'driver' }, { enabled: false, reason: 3 }])('rejects strict invalid payload %j', async (body) => {
    expect((await http(body)).status).toBe(400); expect(events()).toHaveLength(0); expect(attempts).toBe(0);
  });
  it('uses exact elapsed 30 days and exposes exact authoritative contract', async () => {
    const result = await http(); expect(result.status).toBe(200); expect(result.cache).toBe('no-store');
    expect(result.body.account.driverCommissionWaiver).toEqual({ active: true, status: 'active', durationDays: 30,
      grantedAt: new Date(instant).toISOString(), expiresAt: expiry, remainingMs: DRIVER_COMMISSION_WAIVER_DURATION_MS,
      reason, grantedBy: admin, revokedAt: null, revokedBy: null });
    expect(events()).toHaveLength(1); expect(events()[0]).toMatchObject({ actor_id: admin, action: 'driver_commission_waiver_granted',
      commission_waiver_granted_at: new Date(instant).toISOString(), commission_waiver_expires_at: expiry });
    expect(record('driver_profiles')).toEqual(approved());
  });
  it.each([{ approval_status: 'pending' }, { approval_status: 'rejected' }, { account_status: 'inactive' },
    { account_status: 'suspended' }, { account_status: 'blocked' }, { status: 'blocked' }, { is_blocked: true }, { blocked: true },
    { disabled: true }, { role: 'rider' }])('rejects ineligible/wrongrole %j', async (extra) => {
    put('driver_profiles', uid, approved(extra)); expect((await http()).status).toBe(403); expect(events()).toHaveLength(0);
  });
  it('rejects missing driver, foreign UID ownership and canonical pending despite approved legacy', async () => {
    store.delete(`driver_profiles/${uid}`); expect((await http()).status).toBe(404);
    put('driver_profiles', uid, approved({ user_id: 'foreign' })); expect((await http()).status).toBe(503);
    put('driver_profiles', uid, approved({ approval_status: 'pending' })); put('driver_profiles', 'legacy', approved());
    expect((await http()).status).toBe(403); expect(events()).toHaveLength(0);
  });
  it('does not reset active grant on rerun', async () => {
    expect((await http()).status).toBe(200); const saved = structuredClone(record('driver_commission_waivers'));
    vi.setSystemTime(instant + 1000); expect((await http()).status).toBe(409);
    expect(record('driver_commission_waivers')).toEqual(saved); expect(events()).toHaveLength(1);
  });
  it('revokes idempotently, including after block; no absent revoke audit', async () => {
    expect((await http({ enabled: false })).body.changed).toBe(false); expect(events()).toHaveLength(0);
    await http(); put('driver_profiles', uid, approved({ blocked: true, account_status: 'suspended' }));
    expect((await http({ enabled: false })).body.account.driverCommissionWaiver.status).toBe('revoked');
    const saved = structuredClone(record('driver_commission_waivers'));
    vi.setSystemTime(instant + 1000); expect((await http({ enabled: false })).body.changed).toBe(false);
    expect(record('driver_commission_waivers')).toEqual(saved); expect(events()).toHaveLength(2);
  });
  it('expires strictly at boundary; rerun at expiry grants a new fixed window', async () => {
    await http(); vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS - 1);
    expect((await readDriverCommissionWaiver(uid))?.remainingMs).toBe(1);
    vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    expect(await readDriverCommissionWaiver(uid)).toMatchObject({ active: false, status: 'expired', remainingMs: 0 });
    expect((await http()).body.account.driverCommissionWaiver.expiresAt).toBe(new Date(instant + 2 * DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString());
  });
  it('allows a new fixed grant after explicit revoke', async () => {
    await http(); await http({ enabled: false }); vi.setSystemTime(instant + 1000);
    expect((await http()).body.account.driverCommissionWaiver.grantedAt).toBe(new Date(instant + 1000).toISOString());
  });
  it('accepts the UI empty revoke reason and validates target UID', async () => {
    await http(); expect((await http({ enabled: false, reason: '' })).status).toBe(200);
    expect((await http({ enabled: true, reason }, headers(), 'invalid.uid')).status).toBe(400);
  });
  it('rolls back doc and audit on atomic failure', async () => {
    failCommit = true; expect((await http()).status).toBe(503); expect(record('driver_commission_waivers')).toBeUndefined(); expect(events()).toHaveLength(0);
  });
  it('serializes concurrent grants with one winner, one conflict and one audit', async () => {
    const results = await Promise.all([http(), http()]); expect(results.map((r) => r.status).sort()).toEqual([200, 409]); expect(events()).toHaveLength(1);
  });
  it('rechecks approval on transaction retry', async () => {
    beforeCommit = () => put('driver_profiles', uid, approved({ approval_status: 'pending' }));
    expect((await http()).status).toBe(403); expect(attempts).toBe(2); expect(events()).toHaveLength(0);
  });
  it('serialized grant/revoke race keeps audit consistent with final doc', async () => {
    put('driver_commission_waivers', uid, waiver());
    const results = await Promise.all([changeDriverCommissionWaiver(uid, admin, { enabled: false }), changeDriverCommissionWaiver(uid, admin, { enabled: false })]);
    expect(results.filter((r) => r.changed)).toHaveLength(1); expect(events()).toHaveLength(1); expect(record('driver_commission_waivers')?.status).toBe('revoked');
  });
  it('concurrent active regrant and revoke cannot extend the active window', async () => {
    put('driver_commission_waivers', uid, waiver());
    const results = await Promise.all([http({ enabled: true, reason }), http({ enabled: false, reason: '' })]);
    expect(results.map((r) => r.status)).toEqual([409, 200]);
    expect(record('driver_commission_waivers')).toMatchObject({ status: 'revoked', grantedAt: new Date(instant).toISOString(), expiresAt: expiry });
    expect(events()).toHaveLength(1);
  });
  it('exposes server collection in admin list/review and ignores forged profile state', async () => {
    put('driver_profiles', uid, approved({ driverCommissionWaiver: waiver(), driver_commission_waiver: waiver() }));
    let result = await fetch(`${origin}/api/admin/accounts?role=driver`, { headers: headers() });
    expect((await result.json() as any).accounts[0].driverCommissionWaiver).toBeNull();
    await http(); result = await fetch(`${origin}/api/admin/drivers/${uid}/documents`, { headers: headers() });
    expect((await result.json() as any).account.driverCommissionWaiver).toMatchObject({ active: true, expiresAt: expiry });
    vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    result = await fetch(`${origin}/api/admin/accounts?role=driver`, { headers: headers() });
    expect((await result.json() as any).accounts[0].driverCommissionWaiver).toMatchObject({ active: false, status: 'expired' });
  });
  it('projects exact safe waiver audit metadata for admin lifecycle display', async () => {
    await http(); const response = await fetch(`${origin}/api/admin/accounts/${uid}/lifecycle?role=driver`, { headers: headers() });
    expect(response.status).toBe(200);
    expect((await response.json() as any).events[0]).toMatchObject({ action: 'driver_commission_waiver_granted', actorId: admin,
      commissionWaiver: { durationDays: 30, grantedAt: new Date(instant).toISOString(), expiresAt: expiry, reason } });
  });
});

describe('mobile fee, caches and provider safety', () => {
  it('all mobile fee/status aliases show distinct waiver with no fake ledger/payment', async () => {
    await http(); const before = structuredClone(store);
    const states = [await caller().commission.getStatus({ driverId: uid, date: '1900-01-01' }),
      await caller().commission.checkPaidToday({ driverId: uid }), await feeAlias.createCaller(context).checkPaidToday({ driverId: uid })];
    for (const status of states) expect(status).toMatchObject({ isPaid: true, status: 'paid', waived: true,
      adminCommissionWaiverGranted: true, confirmedPaidAt: null, accessExpiresAt: expiry });
    const overview = await driverFinance.createCaller(context).getOverview({ driverId: uid });
    expect(overview.dailyFee).toMatchObject({ waived: true, adminCommissionWaiverGranted: true, accessExpiresAt: expiry });
    expect(overview.totals.dailyPlatformFee).toBe(0); expect(overview.totals.dailyFeeDays).toBe(0);
    expect(await caller().commission.charge(input)).toMatchObject({ success: true, status: 'paid', waived: true, amount: 0, clientReference: null, commissionRecord: null });
    expect(store).toEqual(before); expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
  });
  it('UID ownership/auth is preserved for status and payment', async () => {
    await http(); const other = appRouter.createCaller({ ...context, uid: 'other' });
    await expect(other.commission.charge(input)).rejects.toThrow('does not belong');
    await expect(other.commission.getStatus({ driverId: uid })).rejects.toThrow('does not belong');
    await expect(appRouter.createCaller({ ...context, uid: null }).commission.checkPaidToday({ driverId: uid })).rejects.toThrow('sign in');
    await expect(other.transactionStatus.check({ clientReference: 'fake-waiver' })).rejects.toThrow('does not belong');
    expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
  });
  it('reads waiver before unpaid status cache and never caches holiday on revoke', async () => {
    expect((await caller().commission.checkPaidToday({ driverId: uid })).isPaid).toBe(false);
    await http(); expect((await caller().commission.checkPaidToday({ driverId: uid })).isPaid).toBe(true);
    expect(await hasCurrentPlatformFee(uid)).toBe(true); await http({ enabled: false });
    expect((await caller().commission.checkPaidToday({ driverId: uid })).isPaid).toBe(false); expect(await hasCurrentPlatformFee(uid)).toBe(false);
  });
  it('never keeps holiday through exact expiry or trusts profile waiver fields', async () => {
    await http(); expect(await hasCurrentPlatformFee(uid)).toBe(true); vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    expect(await hasCurrentPlatformFee(uid)).toBe(false); expect((await caller().commission.getStatus({ driverId: uid })).isPaid).toBe(false);
    expect((await caller().commission.checkPaidToday({ driverId: uid })).isPaid).toBe(false);
    expect((await feeAlias.createCaller(context).checkPaidToday({ driverId: uid })).isPaid).toBe(false);
    store.delete(`driver_commission_waivers/${uid}`); put('driver_profiles', uid, approved({ driverCommissionWaiver: waiver(), driver_commission_waiver: waiver() }));
    expect(await hasCurrentPlatformFee(uid)).toBe(false);
  });
  it('unchanged same-day profile and global bypass still work after revoke', async () => {
    await http(); await http({ enabled: false });
    put('driver_profiles', uid, approved({ driver_fee_bypass: { active: true, date: '2026-12-01' } }));
    expect(await hasCurrentPlatformFee(uid)).toBe(true);
    put('driver_profiles', uid, approved()); put('platform_settings', 'driver_fee_bypass_all_drivers', { active: true, scope: 'all_approved_drivers', date: '2026-12-01' });
    expect(await hasCurrentPlatformFee(uid)).toBe(true);
  });
  it('exact expiry restores real commission charge using original payment amount/status', async () => {
    await http(); vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    const result = await caller().commission.charge(input);
    expect(result.status).toBe('pending'); expect(result).not.toHaveProperty('waived'); expect(mocks.charge).toHaveBeenCalledOnce();
    const rows = [...store.entries()].filter(([key]) => key.startsWith('daily_commissions/')).map(([, item]) => item.data);
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ status: 'processing', amount: result.amount });
    expect(record('driver_commission_waivers')?.expiresAt).toBe(expiry);
  });
  it('real payment polling remains provider-backed during holiday, not marked paid by waiver', async () => {
    await http(); const paid = { driver_id: uid, status: 'paid', amount: 5, hubtel_reference: 'real-paid',
      confirmed_paid_at: new Date(instant).toISOString(), access_expires_at: new Date(instant + 24 * 3600000).toISOString() };
    put('daily_commissions', 'paid', paid);
    await caller().transactionStatus.check({ clientReference: 'real-paid' });
    expect(mocks.providerStatus).toHaveBeenCalledWith('real-paid'); expect(record('daily_commissions', 'paid')).toEqual(paid);
  });
  it('preserves real paid 24h ledger, finance amounts and falls back on revoke', async () => {
    const paid = { driver_id: uid, status: 'paid', amount: 5, date: '2026-12-01', hubtel_reference: 'real-payment',
      confirmed_paid_at: new Date(instant).toISOString(), access_expires_at: new Date(instant + 24 * 3600000).toISOString() };
    put('daily_commissions', 'paid', paid); await http(); await caller().commission.charge(input); await http({ enabled: false });
    expect(record('daily_commissions', 'paid')).toEqual(paid); expect(await hasCurrentPlatformFee(uid)).toBe(true);
    const overview = await driverFinance.createCaller(context).getOverview({ driverId: uid }); expect(overview.totals.dailyPlatformFee).toBe(5);
    vi.setSystemTime(instant + 24 * 3600000); expect(await hasCurrentPlatformFee(uid)).toBe(false);
    expect(record('daily_commissions', 'paid')).toEqual(paid);
  });
  it('transaction payment reservation itself returns waived without row/provider calls', async () => {
    await http(); const result = await adminFirestore.createDriverPlatformFeeCharge(uid, { amount: 5, hubtel_reference: 'ref' });
    expect(result).toMatchObject({ created: false, decision: 'waived' }); expect(record('driver_platform_fee_locks')).toBeUndefined();
    expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toHaveLength(0); expect(mocks.charge).not.toHaveBeenCalled();
  });
  it('grant winning during payment reservation retry suppresses the charge', async () => {
    beforeCommit = () => put('driver_commission_waivers', uid, waiver());
    expect(await caller().commission.charge(input)).toMatchObject({ waived: true, amount: 0 });
    expect(attempts).toBe(2); expect(mocks.charge).not.toHaveBeenCalled(); expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toHaveLength(0);
  });
  it('grant refuses unresolved payment without modifying provider/ledger status', async () => {
    const processing = { driver_id: uid, status: 'processing', amount: 5, submitted_at: new Date(instant).toISOString() };
    put('daily_commissions', 'processing', processing);
    expect((await http()).body.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS'); expect(record('daily_commissions', 'processing')).toEqual(processing); expect(events()).toHaveLength(0);
  });
  it('payment winning during grant commit conflicts and rejects grant without changing ledger', async () => {
    beforeCommit = () => put('daily_commissions', 'processing', { driver_id: uid, status: 'processing', amount: 5 });
    expect((await http()).body.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS'); expect(attempts).toBe(2);
    expect(record('driver_commission_waivers')).toBeUndefined(); expect(events()).toHaveLength(0);
  });
  it.each([{ approval_status: 'pending' }, { account_status: 'suspended' }, { blocked: true }])('holiday cannot enable pending/blocked driver %j', async (extra) => {
    await http(); put('driver_profiles', uid, approved(extra));
    expect(await hasCurrentPlatformFee(uid)).toBe(false);
    expect((await caller().commission.getStatus({ driverId: uid })).isPaid).toBe(false);
    await expect(driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' })).rejects.toThrow(/approved/);
  });
});

describe('offer, online and Accept commit boundaries', () => {
  it('waiver allows online and current offer acceptance without payment', async () => {
    await http(); seedOffer();
    await driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' });
    expect((await driverTrips.createCaller(context).availableOffers({ driverId: uid })).offers).toHaveLength(1);
    const result = await driverTrips.createCaller(context).respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' });
    expect(result.ride?.driver_id).toBe(uid); expect(mocks.charge).not.toHaveBeenCalled();
  });
  it.each(['online', 'accept', 'lease'])('concurrent revoke prevents %s commit', async (action) => {
    await http(); seedOffer();
    beforeTransaction = () => put('driver_commission_waivers', uid, { ...waiver(), status: 'revoked', revokedAt: new Date().toISOString() });
    if (action === 'online') await expect(driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' })).rejects.toThrow('no longer active');
    else if (action === 'accept') await expect(driverTrips.createCaller(context).respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' })).rejects.toThrow('no longer active');
    else {
      put('rides', 'ride-1', { ...record('rides', 'ride-1'), offered_driver_id: null, driver_offer_attempt: 0, driver_offer_expires_at: null });
      expect((await dispatchNextDriverRideOffer('ride-1')).dispatched).toBe(false);
    }
    expect(record('rides', 'ride-1')?.driver_id).toBeUndefined();
  });
  it('revocation during Accept retry cannot retain prior entitlement', async () => {
    await http(); seedOffer(); beforeCommit = () => put('driver_commission_waivers', uid, { ...waiver(), status: 'revoked', revokedAt: new Date().toISOString() });
    await expect(driverTrips.createCaller(context).respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' })).rejects.toThrow('no longer active');
    expect(record('rides', 'ride-1')?.driver_id).toBeUndefined();
  });
  it.each(['online', 'accept'])('expiry at transaction boundary cannot allow %s', async (action) => {
    await http(); vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS - 1);
    put('driver_profiles', uid, approved()); seedOffer(); beforeTransaction = () => vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    if (action === 'online') await expect(driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' })).rejects.toThrow('no longer active');
    else await expect(driverTrips.createCaller(context).respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' })).rejects.toThrow('no longer active');
    expect(record('rides', 'ride-1')?.driver_id).toBeUndefined();
    expect(await hasCurrentPlatformFee(uid)).toBe(false);
  });
});

describe('server ownership hardening', () => {
  it('rejects malformed duration/expiry and future start', () => {
    expect(visibleDriverCommissionWaiver({ ...waiver(), expiresAt: new Date(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS + 1).toISOString() })).toBeNull();
    expect(visibleDriverCommissionWaiver({ ...waiver(), durationDays: 365 })).toBeNull();
    expect(visibleDriverCommissionWaiver({ ...waiver(), grantedAt: 'not-date' })).toBeNull();
    expect(visibleDriverCommissionWaiver(waiver(), instant - 1)?.active).toBe(false);
    expect(driverCommissionWaiverInput.safeParse({ enabled: true, reason: '  ab  ' }).success).toBe(false);
  });
  it('rules deny all client collection reads/writes and retain default denial', () => {
    const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    expect(rules).toContain('match /driver_commission_waivers/{driverId} { allow read, write: if false; }');
    expect(rules).toContain('match /{document=**} { allow read, write: if false; }');
  });
});


describe('long-lived Driver paid access after waiver expiry', () => {
  it('does not discard a current confirmed payment beyond 100 old records', async () => {
    const now = instant + DRIVER_COMMISSION_WAIVER_DURATION_MS;
    vi.setSystemTime(now);
    put('driver_commission_waivers', uid, waiver());
    for (let index = 0; index < 101; index++) {
      put('daily_commissions', `old-${String(index).padStart(3, '0')}`, {
        driver_id: uid, status: 'paid', amount: 5, hubtel_reference: `old-payment-${index}`,
        confirmed_paid_at: new Date(now - 24 * 3600000 - 1000).toISOString(),
      });
    }
    const currentPayment = { driver_id: uid, status: 'paid', amount: 5, hubtel_reference: 'latest-confirmed-payment',
      confirmed_paid_at: new Date(now - 1000).toISOString(), access_expires_at: new Date(now - 1000 + 24 * 3600000).toISOString() };
    put('daily_commissions', 'zzz-current-paid', currentPayment);
    await expect(mocks.db.runTransaction(async (transaction: any) => {
      await assertDriverCommissionWaiverFeeGateInTransaction(transaction, uid, approved());
      return 'allowed';
    })).resolves.toBe('allowed');
    expect(record('daily_commissions', 'zzz-current-paid')).toEqual(currentPayment);
    expect(mocks.charge).not.toHaveBeenCalled();
  });
});
