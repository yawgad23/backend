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
vi.mock('./liveActivities', () => ({ registerLiveActivityRoutes: vi.fn(), sendRideLiveActivityUpdate: vi.fn(async () => ({})), sendDriverLocationLiveActivityUpdates: vi.fn(async () => ({})) }));
vi.mock('./liveRouteMetrics', () => ({ refreshDriverActiveRideRoutes: vi.fn(async () => ({})) }));
vi.mock('./email', () => ({ sendTripReceiptEmail: vi.fn(async () => false), sendVerificationEmail: vi.fn(), sendPasswordResetEmail: vi.fn() }));

import { createApp } from './app';
import { createAdministratorAccessProof } from './adminAccessCode';
import { adminFirestore } from './firebaseAdmin';
import { appRouter } from './routers';
import { checkPaidToday, driverFinance, driverOperations, driverTrips, hasCurrentPlatformFee } from './driverRouters';
import { makeRideQuoteSnapshot } from './rideQuotes';
import { router } from './trpc';
import { dispatchNextDriverRideOffer } from './driverOfferDispatch';
import { assertDriverCommissionWaiverFeeGateInTransaction, changeDriverCommissionWaiver, driverCommissionWaiverInput, DRIVER_COMMISSION_WAIVER_DURATION_MS,
  changeGlobalDriverCommissionWaiver, GLOBAL_DRIVER_COMMISSION_WAIVER_DOCUMENT, readDriverCommissionWaiversInTransaction,
  readDriverCommissionWaiver, readEligibleDriverCommissionWaiver, readGlobalDriverCommissionWaiver, visibleDriverCommissionWaiver, visibleGlobalDriverCommissionWaiver } from './driverCommissionWaiver';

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
function query(collection: string, filters: Array<[string, any]> = [], cap = Infinity): any {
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
  const app = createApp();
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(instant); vi.clearAllMocks();
  store = new Map(); nextId = attempts = 0; failCommit = false; beforeCommit = beforeTransaction = null;
  mocks.db = { collection: query, runTransaction };
  vi.stubEnv('ADMIN_DASHBOARD_PIN', 'test-code'); vi.stubEnv('DRIVER_PLATFORM_FEE_GATE_ENABLED', 'true'); vi.stubEnv('DRIVER_FEE_TEST_BYPASS_DRIVER_IDS', '');
  mocks.verify.mockImplementation(async (token: string) => {
    if (token === 'bad') throw new Error('bad token');
    if (token === 'driver') return { uid, email: null };
    if (token === 'rider') return { uid: 'rider-1', email: 'rider@example.com' };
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
  it.each(['processing', 'pending', 'initiated'])('grants past September %s request; mobile gate clears without ledger/provider mutation', async (status) => {
    const historical = { driver_id: uid, status, amount: 0.1, date: '2026-09-26', submitted_at: '2026-09-26T13:18:15.033Z',
      created_date: '2026-09-26T13:18:15.033Z', updated_date: '2026-09-26T13:19:12.287Z', hubtel_reference: 'historical-provider-reference' };
    put('daily_commissions', 'historical-processing', historical);
    expect((await caller().commission.checkPaidToday({ driverId: uid })).isPaid).toBe(false);
    const result = await http(); expect(result.status).toBe(200);
    expect(result.body.account.driverCommissionWaiver).toMatchObject({ active: true, expiresAt: expiry });
    expect(await caller().commission.checkPaidToday({ driverId: uid })).toMatchObject({ isPaid: true, waived: true, confirmedPaidAt: null });
    expect(await caller().commission.charge(input)).toMatchObject({ success: true, waived: true, amount: 0, commissionRecord: null });
    expect(record('daily_commissions', 'historical-processing')).toEqual(historical);
    expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toEqual(['daily_commissions/historical-processing']);
    expect(events()).toHaveLength(1); expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
    await http({ enabled: false });
    expect((await caller().commission.checkPaidToday({ driverId: uid })).isPaid).toBe(false);
    expect(record('daily_commissions', 'historical-processing')).toEqual(historical);
  });
  it.each([-1, 0, 1])('respects the 48-hour pending boundary at offset %i ms', async (offset) => {
    const processing = { driver_id: uid, status: 'processing', amount: 5, submitted_at: new Date(instant - 48 * 3600000 - offset).toISOString() };
    put('daily_commissions', 'processing', processing);
    expect((await http()).status).toBe(offset < 0 ? 409 : 200);
    expect(record('daily_commissions', 'processing')).toEqual(processing);
    expect(events()).toHaveLength(offset < 0 ? 0 : 1);
  });
  it.each([{}, { submitted_at: 'invalid' }, { submitted_at: '2026-09-26' },
    { submitted_at: new Date(instant + 1).toISOString() }, { updated_date: '2026-09-26T13:18:15.033Z' }])(
    'unknown or future processing initiation stays blocked %j', async (fields) => {
      const processing = { driver_id: uid, status: 'processing', amount: 5, ...fields };
      put('daily_commissions', 'processing', processing);
      expect((await http()).body.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS');
      expect(record('driver_commission_waivers')).toBeUndefined(); expect(events()).toHaveLength(0);
      expect(record('daily_commissions', 'processing')).toEqual(processing);
    });
  it('old creation fallback permits grant, but any live request among old rows still blocks', async () => {
    put('daily_commissions', 'old', { driver_id: uid, status: 'pending', created_date: '2026-09-26T13:18:15.033Z' });
    const fresh = { driver_id: uid, status: 'initiated', submitted_at: new Date(instant - 1000).toISOString() };
    put('daily_commissions', 'fresh', fresh);
    expect((await http()).body.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS');
    expect(record('daily_commissions', 'fresh')).toEqual(fresh); expect(events()).toHaveLength(0);
    store.delete('daily_commissions/fresh'); expect((await http()).status).toBe(200);
  });
  it('stale record refreshed during grant commit retries and blocks the now-live request', async () => {
    put('daily_commissions', 'processing', { driver_id: uid, status: 'processing', submitted_at: '2026-09-26T13:18:15.033Z' });
    const fresh = { driver_id: uid, status: 'processing', amount: 5, submitted_at: new Date(instant).toISOString() };
    beforeCommit = () => put('daily_commissions', 'processing', fresh);
    expect((await http()).body.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS'); expect(attempts).toBe(2);
    expect(record('driver_commission_waivers')).toBeUndefined(); expect(events()).toHaveLength(0);
    expect(record('daily_commissions', 'processing')).toEqual(fresh); expect(mocks.charge).not.toHaveBeenCalled();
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

/** No pre-targeted card: emulate requests missed by the old background fee gate. */
function seedRecoveryRide(extra: Record<string, any> = {}, rideId = 'ride-1') {
  put('driver_commission_waivers', uid, waiver());
  put('driver_presence', uid, approved());
  put('rides', rideId, { status: 'searching', category: 'standard', rider_id: 'rider-1',
    created_at: new Date().toISOString(), search_started_at: new Date().toISOString(),
    search_expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    pickup: { lat: 5.6037, lng: -0.187 }, driver_id: null, offered_driver_id: null,
    driver_offer_attempt: 0, ...extra });
}
async function pollRecovery(driverId = uid, token: string | null = 'driver') {
  const response = await fetch(`${origin}/api/trpc/driverTrips.availableOffers?input=${encodeURIComponent(JSON.stringify({ json: { driverId } }))}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const body = await response.json() as any;
  return { status: response.status, offers: body.result?.data?.json?.offers, body };
}
function searchingReads(spy: { mock: { calls: Parameters<typeof adminFirestore.list>[] } }) {
  return spy.mock.calls.filter(([collection, filters]) => collection === 'rides' && filters?.status === 'searching');
}

describe('API-only waived Driver offer dispatch recovery', () => {
  it('authenticated existing API poll discovers and leases an untargeted request, then accepts without payment', async () => {
    seedRecoveryRide();
    const beforeWaiver = structuredClone(record('driver_commission_waivers'));
    const result = await pollRecovery();
    expect(result.status).toBe(200); expect(result.offers).toHaveLength(1);
    expect(record('rides', 'ride-1')).toMatchObject({ offered_driver_id: uid, driver_id: null,
      driver_offer_attempt: 1, driver_offer_status: 'pending', offered_to_driver_ids: [uid] });
    expect(record('driver_commission_waivers')).toEqual(beforeWaiver);
    const accepted = await caller().driverTrips.respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' });
    expect(accepted.ride?.driver_id).toBe(uid);
    expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
    expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toHaveLength(0);
  });
  it('ends old no-candidate backoff immediately rather than starving behind the unchanged scheduler', async () => {
    seedRecoveryRide({ driver_offer_status: 'waiting_for_eligible_driver', driver_offer_retry_at: new Date(instant + 60_000).toISOString() });
    expect((await pollRecovery()).offers).toHaveLength(1);
    expect(record('rides', 'ride-1')?.driver_offer_retry_at).toBeNull();
  });
  it.each([
    ['absent', null], ['revoked', { ...waiver(), status: 'revoked', revokedAt: new Date(instant).toISOString() }],
    ['expired', { ...waiver(), grantedAt: new Date(instant - DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString(), expiresAt: new Date(instant).toISOString() }],
    ['future', { ...waiver(), grantedAt: new Date(instant + 1000).toISOString(), expiresAt: new Date(instant + 1000 + DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString() }],
    ['malformed', { ...waiver(), durationDays: 365 }],
  ])('no %s active server waiver means no new recovery even with normal fee access', async (_label, value) => {
    seedRecoveryRide();
    if (value) put('driver_commission_waivers', uid, value); else store.delete(`driver_commission_waivers/${uid}`);
    vi.stubEnv('DRIVER_PLATFORM_FEE_GATE_ENABLED', 'false');
    put('driver_profiles', uid, approved({ driverCommissionWaiver: waiver(), driver_commission_waiver: waiver() }));
    const before = structuredClone(store); const list = vi.spyOn(adminFirestore, 'list');
    expect((await pollRecovery()).offers).toEqual([]); expect(searchingReads(list)).toHaveLength(0);
    expect(attempts).toBe(0); expect(store).toEqual(before);
  });
  it('ordinary real-paid Driver polling never performs the new searching scan or changes offers', async () => {
    seedRecoveryRide(); store.delete(`driver_commission_waivers/${uid}`);
    put('daily_commissions', 'real-paid', { driver_id: uid, status: 'paid', amount: 5,
      confirmed_paid_at: new Date(instant).toISOString(), access_expires_at: new Date(instant + 24 * 3600000).toISOString() });
    const before = structuredClone(store); const list = vi.spyOn(adminFirestore, 'list');
    expect((await pollRecovery()).offers).toEqual([]); expect(searchingReads(list)).toHaveLength(0);
    expect(attempts).toBe(0); expect(store).toEqual(before);
  });
  it.each([
    { approval_status: 'pending' }, { approval_status: 'rejected' }, { account_status: 'inactive' },
    { account_status: 'suspended' }, { blocked: true }, { role: 'rider' },
    { is_online: false, availability_status: 'offline' }, { availability_status: 'busy' },
    { current_location: { latitude: 5.604, longitude: -0.1872, recorded_at: new Date(instant - 180_001).toISOString() } },
  ])('ineligible/offline/stale authoritative Driver %j never starts recovery', async (state) => {
    seedRecoveryRide(); put('driver_profiles', uid, approved(state));
    const before = structuredClone(store); const list = vi.spyOn(adminFirestore, 'list');
    expect((await pollRecovery()).offers).toEqual([]); expect(searchingReads(list)).toHaveLength(0);
    expect(attempts).toBe(0); expect(store).toEqual(before);
  });
  it.each([null, { is_online: false, availability_status: 'offline' }, { availability_status: 'busy' },
    { current_location: { latitude: 5.604, longitude: -0.1872, recorded_at: new Date(instant - 180_001).toISOString() } }])(
    'missing/offline/stale public presence %j cannot initiate a searching scan', async (state) => {
      seedRecoveryRide();
      if (state) put('driver_presence', uid, approved(state)); else store.delete(`driver_presence/${uid}`);
      const before = structuredClone(store); const list = vi.spyOn(adminFirestore, 'list');
      expect((await pollRecovery()).offers).toEqual([]); expect(searchingReads(list)).toHaveLength(0);
      expect(attempts).toBe(0); expect(store).toEqual(before);
    });
  it.each([
    { category: 'okada' }, { pickup: { lat: 6.6, lng: -0.187 } }, { declined_by_driver_ids: [uid] },
    { offered_to_driver_ids: [uid] }, { driver_id: 'assigned-driver' }, { status: 'cancelled' },
    { search_expires_at: new Date(instant).toISOString() },
    { driver_offer_status: 'declined', driver_offer_retry_at: new Date(instant + 60_000).toISOString() },
  ])('unmatched/excluded/assigned/terminal/expired request %j is untouched', async (state) => {
    seedRecoveryRide(state); const before = structuredClone(store);
    expect((await pollRecovery()).offers).toEqual([]); expect(attempts).toBe(0); expect(store).toEqual(before);
  });
  it.each(['profile', 'presence'])('applies distance preferences from %s before attempting dispatch', async (source) => {
    seedRecoveryRide({ distance_km: 2 });
    put(source === 'profile' ? 'driver_profiles' : 'driver_presence', uid, approved({ preferences: { longTripsOnly: true } }));
    const before = structuredClone(store);
    expect((await pollRecovery()).offers).toEqual([]); expect(attempts).toBe(0); expect(store).toEqual(before);
  });
  it('at most one matching lease is created per poll; subsequent polls leave it and other searches untouched', async () => {
    seedRecoveryRide({}, 'ride-1'); seedRecoveryRide({}, 'ride-2'); seedRecoveryRide({ category: 'okada' }, 'ride-3');
    const list = vi.spyOn(adminFirestore, 'list');
    expect((await pollRecovery()).offers).toHaveLength(1); const after = structuredClone(store);
    expect((await pollRecovery()).offers).toHaveLength(1); expect(store).toEqual(after);
    expect(record('rides', 'ride-2')?.offered_driver_id).toBeNull(); expect(record('rides', 'ride-3')?.offered_driver_id).toBeNull();
    expect(searchingReads(list)).toHaveLength(1);
    expect(searchingReads(list)[0].slice(1)).toEqual([{ status: 'searching' }, 'created_at', 'desc', 80]);
    expect(list.mock.calls.some(([collection, filters]) => collection === 'driver_presence' && Object.keys(filters || {}).length === 0)).toBe(false);
  });
  it('concurrent duplicate API polls commit one lease, not two offers or attempts', async () => {
    seedRecoveryRide();
    const results = await Promise.all([pollRecovery(), pollRecovery()]);
    expect(results.every((result) => result.status === 200)).toBe(true);
    expect(record('rides', 'ride-1')).toMatchObject({ offered_driver_id: uid, driver_offer_attempt: 1, offered_to_driver_ids: [uid] });
  });
  it('another Driver valid lease is never overwritten, including with no-candidate status or retry metadata', async () => {
    seedRecoveryRide({ offered_driver_id: 'other', driver_offer_attempt: 1, driver_offer_status: 'waiting_for_eligible_driver',
      driver_offer_expires_at: new Date(instant + 60_000).toISOString(), driver_offer_retry_at: null });
    const before = structuredClone(store);
    expect((await pollRecovery()).offers).toEqual([]); expect(store).toEqual(before); expect(attempts).toBe(0);
  });
  it('expired other-Driver lease is handed off while preserving prior recipients and overall search deadline', async () => {
    seedRecoveryRide({ offered_driver_id: 'other', offered_to_driver_ids: ['other'], driver_offer_attempt: 1,
      driver_offer_expires_at: new Date(instant - 1).toISOString() });
    const searchExpiry = record('rides', 'ride-1')?.search_expires_at;
    expect((await pollRecovery()).offers).toHaveLength(1);
    expect(record('rides', 'ride-1')).toMatchObject({ offered_driver_id: uid, offered_to_driver_ids: ['other', uid],
      driver_offer_attempt: 2, search_expires_at: searchExpiry });
  });
  it.each(['beforeTransaction', 'retry'])('revoke at %s prevents any recovery write even with normal bypass access', async (boundary) => {
    seedRecoveryRide(); vi.stubEnv('DRIVER_PLATFORM_FEE_GATE_ENABLED', 'false');
    const rideBefore = structuredClone(record('rides', 'ride-1'));
    const revoke = () => put('driver_commission_waivers', uid, { ...waiver(), status: 'revoked', revokedAt: new Date().toISOString() });
    if (boundary === 'retry') beforeCommit = revoke; else beforeTransaction = revoke;
    expect((await pollRecovery()).offers).toEqual([]); expect(record('rides', 'ride-1')).toEqual(rideBefore);
    expect(attempts).toBe(boundary === 'retry' ? 2 : 1);
  });
  it('exact waiver expiry at lease transaction blocks recovery', async () => {
    vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS - 1);
    put('driver_profiles', uid, approved()); seedRecoveryRide();
    const before = structuredClone(record('rides', 'ride-1'));
    beforeTransaction = () => vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    expect((await pollRecovery()).offers).toEqual([]); expect(record('rides', 'ride-1')).toEqual(before);
  });
  it.each([
    ['approval', () => put('driver_profiles', uid, approved({ approval_status: 'rejected' }))],
    ['profile offline', () => put('driver_profiles', uid, approved({ is_online: false, availability_status: 'offline' }))],
    ['presence offline', () => put('driver_presence', uid, approved({ is_online: false, availability_status: 'offline' }))],
    ['profile category', () => put('driver_profiles', uid, approved({ ride_categories: ['comfort'] }))],
    ['presence moved', () => put('driver_presence', uid, approved({ current_location: { latitude: 6.6, longitude: -0.187, recorded_at: new Date().toISOString() } }))],
    ['excluded', () => put('rides', 'ride-1', { ...record('rides', 'ride-1'), declined_by_driver_ids: [uid] })],
    ['search expiry', () => put('rides', 'ride-1', { ...record('rides', 'ride-1'), search_expires_at: new Date().toISOString() })],
    ['assigned', () => put('rides', 'ride-1', { ...record('rides', 'ride-1'), driver_id: 'other' })],
    ['other valid lease', () => put('rides', 'ride-1', { ...record('rides', 'ride-1'), offered_driver_id: 'other',
      driver_offer_attempt: 1, driver_offer_expires_at: new Date(instant + 60_000).toISOString() })],
  ])('%s changing during commit forces transaction retry and prevents a new caller lease', async (_label, change) => {
    seedRecoveryRide(); beforeCommit = change;
    expect((await pollRecovery()).offers).toEqual([]); expect(attempts).toBe(2);
    expect(record('rides', 'ride-1')?.offered_driver_id).not.toBe(uid);
    expect(record('rides', 'ride-1')?.driver_offer_attempt || 0).toBe(_label === 'other valid lease' ? 1 : 0);
  });
  it.each([['anonymous', null, uid, 401], ['invalid token', 'bad', uid, 401], ['foreign identity', 'driver', 'other', 403]] as const)(
    '%s HTTP polling cannot trigger dispatch', async (_label, token, target, status) => {
      seedRecoveryRide(); const before = structuredClone(store);
      expect((await pollRecovery(target, token)).status).toBe(status); expect(store).toEqual(before); expect(attempts).toBe(0);
    });
  it('transaction failure leaves the search unchanged and polling returns safely for a later retry', async () => {
    seedRecoveryRide(); const before = structuredClone(record('rides', 'ride-1')); failCommit = true;
    expect((await pollRecovery()).offers).toEqual([]); expect(record('rides', 'ride-1')).toEqual(before);
    failCommit = false; expect((await pollRecovery()).offers).toHaveLength(1);
  });
});

const bookingPickup = { lat: 5.6037, lng: -0.187, name: 'Pickup', address: 'Pickup Accra' };
const bookingDestination = { lat: 5.6501, lng: -0.1952, name: 'Destination', address: 'Destination Accra' };
function seedBooking() {
  put('rider_profiles', 'rider-1', { user_id: 'rider-1', full_name: 'Ama Mensah', email: 'rider@example.com', phone: '0241234567' });
  const quote = makeRideQuoteSnapshot({ riderId: 'rider-1', category: 'standard',
    route: { pickup: bookingPickup, destination: bookingDestination, distanceKm: 7, durationMinutes: 20 },
    fareRate: { baseFare: 10, pricePerKm: 3, pricePerMinute: 0.5, minFare: 16.5, bookingFee: 2.5, isActive: true }, surgeMultiplier: 1 });
  put('ride_quotes', 'booking-quote-1', quote);
  put('driver_commission_waivers', uid, waiver()); put('driver_presence', uid, approved());
  put('push_devices', 'driver-device', { uid, role: 'driver', active: true, token: 'ExponentPushToken[driver-token]' });
  return quote;
}
async function requestBooking(extra: Record<string, any> = {}, token: string | null = 'rider') {
  const response = await fetch(`${origin}/api/rides/request`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ riderId: 'rider-1', riderName: 'Ama Mensah', riderPhone: '0241234567', category: 'standard',
      pickup: bookingPickup, destination: bookingDestination, payment: 'cash', distance: 999, duration: 999,
      quoteId: 'booking-quote-1', ...extra }) });
  return { status: response.status, body: await response.json() as any };
}
function captureOfferPush() {
  const localFetch = globalThis.fetch;
  const push = vi.fn(async (_url: any, _options: any) => ({ ok: true, json: async () => ({ data: [{ status: 'ok' }] }) } as Response));
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    if (String(url) === 'https://exp.host/--/api/v2/push/send') return push(url, options);
    if (!String(url).startsWith(origin)) throw new Error('Unexpected external test request');
    return localFetch(url, options);
  });
  return push;
}

describe('API-only initial authenticated Rider request dispatch', () => {
  it('commits the real quote/ride then leases and pushes to a waived Driver without any Driver poll', async () => {
    const quote = seedBooking(); const push = captureOfferPush(); const list = vi.spyOn(adminFirestore, 'list');
    const result = await requestBooking(); expect(result.status).toBe(201); expect(result.body.success).toBe(true);
    const rideId = result.body.ride.id;
    expect(record('rides', rideId)).toMatchObject({ offered_driver_id: uid, driver_id: null, driver_offer_attempt: 1,
      fare: quote.quoted_fare, quote_id: 'booking-quote-1', payment: 'cash', status: 'searching' });
    expect(record('ride_quotes', 'booking-quote-1')).toMatchObject({ status: 'consumed', ride_id: rideId, quoted_fare: quote.quoted_fare });
    expect(push).toHaveBeenCalledOnce(); expect(JSON.parse(String(push.mock.calls[0][1]?.body))[0]).toMatchObject({
      to: 'ExponentPushToken[driver-token]', data: { type: 'ride_offer', rideId } });
    expect(searchingReads(list)).toHaveLength(0);
    expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
    expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/') || key.startsWith('wallet_transactions/'))).toHaveLength(0);
  });
  it.each([{ approval_status: 'pending' }, { account_status: 'suspended' }, { is_online: false, availability_status: 'offline' },
    { ride_categories: ['comfort'] }, { current_location: { latitude: 6.6, longitude: -0.187, recorded_at: new Date(instant).toISOString() } }])(
    'initial dispatch never leases/pushes an ineligible Driver %j but still returns committed booking', async (state) => {
      seedBooking(); put('driver_profiles', uid, approved(state)); put('driver_presence', uid, approved(state));
      const push = captureOfferPush(); const result = await requestBooking();
      expect(result.status).toBe(201); expect(record('ride_quotes', 'booking-quote-1')?.status).toBe('consumed');
      expect(record('rides', result.body.ride.id)?.offered_driver_id).toBeNull(); expect(push).not.toHaveBeenCalled();
    });
  it.each(['absent', 'revoked', 'expired'])('initial dispatch respects %s waiver and never fabricates payment', async (state) => {
    seedBooking();
    // Independent unpaid identities cannot inherit an earlier test's real-paid
    // Driver cache; production intentionally retains that cache for 60 seconds.
    const unpaidUid = `unpaid-booking-driver-${state}`;
    store.delete(`driver_presence/${uid}`);
    put('driver_presence', unpaidUid, approved({ user_id: unpaidUid }));
    put('driver_profiles', unpaidUid, approved({ user_id: unpaidUid }));
    if (state !== 'absent') put('driver_commission_waivers', unpaidUid, state === 'revoked' ? { ...waiver(), status: 'revoked', revokedAt: new Date().toISOString() }
      : { ...waiver(), grantedAt: new Date(instant - DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString(), expiresAt: new Date(instant).toISOString() });
    const push = captureOfferPush(); const result = await requestBooking();
    expect(result.status).toBe(201); expect(record('rides', result.body.ride.id)?.offered_driver_id).toBeNull();
    expect(push).not.toHaveBeenCalled(); expect(mocks.charge).not.toHaveBeenCalled();
  });
  it('a real paid Driver retains initial dispatch and push without a waiver', async () => {
    seedBooking(); store.delete(`driver_commission_waivers/${uid}`);
    put('daily_commissions', 'paid', { driver_id: uid, status: 'paid', amount: 5,
      confirmed_paid_at: new Date(instant).toISOString(), access_expires_at: new Date(instant + 24 * 3600000).toISOString() });
    const push = captureOfferPush(); const result = await requestBooking();
    expect(result.status).toBe(201); expect(record('rides', result.body.ride.id)?.offered_driver_id).toBe(uid); expect(push).toHaveBeenCalledOnce();
  });
  it('a create-trigger lease winning before the API dispatch transaction remains unchanged with no duplicate push', async () => {
    seedBooking(); const push = captureOfferPush(); let triggerLease: Record<string, any> | undefined;
    // The first transaction consumes the quote; simulate the old trigger after
    // that commit and before the independent API dispatch transaction starts.
    beforeCommit = () => { beforeTransaction = () => {
      const rideEntry = [...store.entries()].find(([key]) => key.startsWith('rides/'))!;
      triggerLease = { ...rideEntry[1].data, offered_driver_id: 'other-paid-driver', offered_to_driver_ids: ['other-paid-driver'],
        driver_offer_attempt: 1, driver_offer_status: 'pending', driver_offer_expires_at: new Date(instant + 60_000).toISOString() };
      put('rides', rideEntry[0].split('/')[1], triggerLease);
    }; };
    const result = await requestBooking(); expect(result.status).toBe(201);
    expect(record('rides', result.body.ride.id)).toEqual(triggerLease); expect(push).not.toHaveBeenCalled();
  });
  it('waiver revoke before initial lease transaction prevents background push without failing committed booking', async () => {
    seedBooking(); const push = captureOfferPush();
    beforeCommit = () => { beforeTransaction = () => put('driver_commission_waivers', uid, { ...waiver(), status: 'revoked', revokedAt: new Date().toISOString() }); };
    const result = await requestBooking(); expect(result.status).toBe(201);
    expect(record('rides', result.body.ride.id)?.offered_driver_id).toBeNull(); expect(push).not.toHaveBeenCalled();
    expect(record('ride_quotes', 'booking-quote-1')?.status).toBe('consumed');
  });
  it('dispatch transaction failure cannot fail or roll back a committed quote/booking', async () => {
    const quote = seedBooking(); const push = captureOfferPush();
    beforeCommit = () => { beforeTransaction = () => { failCommit = true; }; };
    const result = await requestBooking(); expect(result.status).toBe(201); expect(result.body.success).toBe(true);
    expect(record('rides', result.body.ride.id)).toMatchObject({ quote_id: 'booking-quote-1', fare: quote.quoted_fare, driver_id: null });
    expect(record('ride_quotes', 'booking-quote-1')).toMatchObject({ status: 'consumed', ride_id: result.body.ride.id });
    expect(push).not.toHaveBeenCalled();
  });
  it('push failure cannot fail a committed booking and its persisted offer lease', async () => {
    seedBooking(); const push = captureOfferPush(); push.mockRejectedValueOnce(new Error('push unavailable'));
    const result = await requestBooking(); expect(result.status).toBe(201); expect(result.body.success).toBe(true);
    expect(record('rides', result.body.ride.id)?.offered_driver_id).toBe(uid);
    expect(record('ride_quotes', 'booking-quote-1')?.status).toBe('consumed');
  });
  it.each([['anonymous', null, {}, 401], ['invalid auth', 'bad', {}, 401], ['foreign rider', 'rider', { riderId: 'other' }, 403],
    ['missing quote', 'rider', { quoteId: 'missing-quote' }, 409], ['mismatched quote', 'rider', { category: 'comfort' }, 409]] as const)(
    '%s request cannot create a lease or push', async (_label, token, extra, status) => {
      seedBooking(); const push = captureOfferPush();
      expect((await requestBooking(extra, token)).status).toBe(status);
      expect([...store.keys()].filter((key) => key.startsWith('rides/'))).toHaveLength(0);
      expect(record('ride_quotes', 'booking-quote-1')?.status).toBe('open'); expect(push).not.toHaveBeenCalled();
    });
  it('quote replay cannot create a duplicate booking or initial push', async () => {
    seedBooking(); const push = captureOfferPush();
    expect((await requestBooking()).status).toBe(201); expect((await requestBooking()).status).toBe(409);
    expect([...store.keys()].filter((key) => key.startsWith('rides/'))).toHaveLength(1); expect(push).toHaveBeenCalledOnce();
  });
});

describe('initial request versus unchanged background fee gate', () => {
  it('API dispatch overrides old-trigger no-candidate backoff and sends first waived-Driver push without polling', async () => {
    seedBooking(); const push = captureOfferPush();
    beforeCommit = () => { beforeTransaction = () => {
      const entry = [...store.entries()].find(([key]) => key.startsWith('rides/'))!;
      put('rides', entry[0].split('/')[1], { ...entry[1].data, offered_driver_id: null,
        driver_offer_status: 'waiting_for_eligible_driver', driver_offer_expires_at: null,
        driver_offer_retry_at: new Date(instant + 60_000).toISOString() });
    }; };
    const result = await requestBooking(); expect(result.status).toBe(201);
    expect(record('rides', result.body.ride.id)).toMatchObject({ offered_driver_id: uid, driver_offer_attempt: 1,
      driver_offer_status: 'pending', driver_offer_retry_at: null });
    expect(push).toHaveBeenCalledOnce(); expect(record('ride_quotes', 'booking-quote-1')?.status).toBe('consumed');
  });
});

function globalWaiver(extra: Record<string, any> = {}) { return { ...waiver(), scope: 'all_approved_drivers', ...extra }; }
function globalRecord() { return record('platform_settings', GLOBAL_DRIVER_COMMISSION_WAIVER_DOCUMENT); }
function putGlobal(extra: Record<string, any> = {}) { put('platform_settings', GLOBAL_DRIVER_COMMISSION_WAIVER_DOCUMENT, globalWaiver(extra)); }
async function globalHttp(body: any = { enabled: true, reason }, requestHeaders: any = headers()) {
  const response = await fetch(`${origin}/api/admin/settings/driver-commission-waiver`, { method: 'PATCH', headers: requestHeaders, body: JSON.stringify(body) });
  const text = await response.text();
  let data: any;
  try { data = JSON.parse(text); } catch { data = { error: text }; } // Express rejects JSON primitives before route validation.
  return { status: response.status, body: data, cache: response.headers.get('cache-control') };
}
async function settingsHttp(requestHeaders: any = headers()) {
  const response = await fetch(`${origin}/api/admin/settings`, { headers: requestHeaders });
  return { status: response.status, body: await response.json() as any, cache: response.headers.get('cache-control') };
}
async function mobileHttp(procedure: string, value: any, mutation = false, token: string | null = 'driver') {
  const encoded = { json: value };
  const response = await fetch(`${origin}/api/trpc/${procedure}${mutation ? '' : `?input=${encodeURIComponent(JSON.stringify(encoded))}`}`, {
    method: mutation ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(mutation ? { body: JSON.stringify(encoded) } : {}),
  });
  const body = await response.json() as any;
  return { status: response.status, data: body.result?.data?.json, body };
}
function seedGlobalRecovery(extra: Record<string, any> = {}) {
  seedRecoveryRide(extra); store.delete(`driver_commission_waivers/${uid}`); putGlobal();
}

describe('global 30-day waiver authenticated settings HTTP contract', () => {
  it.each([
    ['anonymous', {}], ['invalid token', headers('bad')], ['nonadmin', headers('nonadmin')],
    ['missing proof', headers('valid', '')], ['invalid proof', headers('valid', 'invalid')],
    ['wrong proof actor', headers('valid', createAdministratorAccessProof('other@example.com', 'test-code', instant + 60_000))],
    ['expired proof', headers('valid', createAdministratorAccessProof(admin, 'test-code', instant - 1))],
  ])('rejects %s on GET and PATCH without transaction or writes', async (_label, authorization) => {
    const before = structuredClone(store);
    expect([401, 403]).toContain((await globalHttp(undefined, authorization)).status);
    expect([401, 403]).toContain((await settingsHttp(authorization)).status);
    expect(store).toEqual(before); expect(attempts).toBe(0);
  });
  it.each([null, [], {}, { enabled: 'true', reason }, { enabled: 1, reason }, { enabled: true },
    { enabled: true, reason: '  ab  ' }, { enabled: true, reason: 'x'.repeat(501) }, { enabled: true, reason: 3 },
    { enabled: true, reason, expiresAt: expiry }, { enabled: true, reason, durationDays: 365 },
    { enabled: true, reason, scope: 'all_approved_drivers' }, { enabled: false, approved: true }, { enabled: false, reason: 3 }])(
    'rejects strict invalid global payload %j without writes', async (body) => {
      const before = structuredClone(store); expect((await globalHttp(body)).status).toBe(400);
      expect(attempts).toBe(0); expect(store).toEqual(before);
  });
  it('GET returns null initially; grant returns exact common server window and append-only audit', async () => {
    const before = structuredClone(store); expect((await settingsHttp()).body.globalDriverCommissionWaiver).toBeNull();
    const result = await globalHttp(); expect(result.status).toBe(200); expect(result.cache).toContain('no-store');
    expect(result.body).toEqual({ success: true, changed: true, globalDriverCommissionWaiver: {
      active: true, status: 'active', durationDays: 30, grantedAt: new Date(instant).toISOString(), expiresAt: expiry,
      remainingMs: DRIVER_COMMISSION_WAIVER_DURATION_MS, reason, grantedBy: admin, revokedAt: null, revokedBy: null, scope: 'all_approved_drivers',
    } });
    expect((await settingsHttp()).body.globalDriverCommissionWaiver).toEqual(result.body.globalDriverCommissionWaiver);
    expect(events()).toHaveLength(1); expect(events()[0]).toMatchObject({ action: 'all_driver_commission_waiver_granted',
      actor_id: admin, actor_type: 'administrator', commission_waiver_scope: 'all_approved_drivers',
      commission_waiver_duration_days: 30, commission_waiver_granted_at: new Date(instant).toISOString(), commission_waiver_expires_at: expiry, commission_waiver_reason: reason });
    for (const [key, value] of before) expect(store.get(key)).toEqual(value);
    expect([...store.keys()].filter((key) => !before.has(key))).toHaveLength(2);
    expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
  });
  it('trims grant reasons and permits the 3 and 500 character boundaries', async () => {
    expect((await globalHttp({ enabled: true, reason: ' abc ' })).body.globalDriverCommissionWaiver.reason).toBe('abc');
    await globalHttp({ enabled: false, reason: '' });
    expect((await globalHttp({ enabled: true, reason: 'x'.repeat(500) })).status).toBe(200);
  });
  it('does not extend an active global window on rerun', async () => {
    await globalHttp(); const saved = structuredClone(globalRecord()); vi.setSystemTime(instant + 1000);
    const result = await globalHttp(); expect(result.status).toBe(409); expect(result.body.code).toBe('COMMISSION_WAIVER_ALREADY_ACTIVE');
    expect(globalRecord()).toEqual(saved); expect(events()).toHaveLength(1);
  });
  it('revoke is idempotent absent or revoked; preserves grant metadata', async () => {
    expect((await globalHttp({ enabled: false })).body).toEqual({ success: true, changed: false, globalDriverCommissionWaiver: null });
    expect(events()).toHaveLength(0); await globalHttp(); vi.setSystemTime(instant + 1000);
    const result = await globalHttp({ enabled: false, reason: '' });
    expect(result.body).toMatchObject({ success: true, changed: true, globalDriverCommissionWaiver: {
      status: 'revoked', active: false, remainingMs: 0, grantedAt: new Date(instant).toISOString(), expiresAt: expiry,
      revokedAt: new Date(instant + 1000).toISOString(), revokedBy: admin,
    } });
    const saved = structuredClone(globalRecord()); vi.setSystemTime(instant + 2000);
    expect((await globalHttp({ enabled: false })).body.changed).toBe(false);
    expect(globalRecord()).toEqual(saved); expect(events()).toHaveLength(2);
    expect(events()[1].action).toBe('all_driver_commission_waiver_revoked');
    expect((await settingsHttp()).body.globalDriverCommissionWaiver.status).toBe('revoked');
  });
  it('expires at exact elapsed boundary and regrant starts a fresh common window only after expiry', async () => {
    await globalHttp(); vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS - 1);
    expect((await settingsHttp()).body.globalDriverCommissionWaiver).toMatchObject({ active: true, remainingMs: 1 });
    vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    expect((await settingsHttp()).body.globalDriverCommissionWaiver).toMatchObject({ active: false, status: 'expired', remainingMs: 0 });
    expect((await globalHttp()).body.globalDriverCommissionWaiver.expiresAt).toBe(new Date(instant + 2 * DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString());
  });
  it.each(['grant', 'revoke'])('rolls back global document and audit together on %s commit failure', async (action) => {
    if (action === 'revoke') await globalHttp(); const before = structuredClone(store); failCommit = true;
    expect((await globalHttp({ enabled: action === 'grant', reason })).status).toBe(503); expect(store).toEqual(before);
  });
  it('concurrent grants produce one common window, one audit and one 409', async () => {
    const results = await Promise.all([globalHttp(), globalHttp()]); expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(events()).toHaveLength(1); expect(globalRecord()?.expiresAt).toBe(expiry);
  });
  it('concurrent revokes append one audit only', async () => {
    await globalHttp(); const results = await Promise.all([globalHttp({ enabled: false }), globalHttp({ enabled: false })]);
    expect(results.map((r) => r.body.changed).sort()).toEqual([false, true]); expect(events()).toHaveLength(2);
  });
  it('concurrent active regrant and revoke never extend the existing window', async () => {
    await globalHttp(); const results = await Promise.all([globalHttp(), globalHttp({ enabled: false })]);
    expect(results.map((r) => r.status)).toEqual([409, 200]); expect(globalRecord()).toMatchObject({ status: 'revoked', expiresAt: expiry });
  });
});

describe('global grant pending ledger guard and charge serialization', () => {
  it.each(['processing', 'pending', 'initiated', ' Pending '])('blocks recent normalized %s for any Driver, not just current eligible accounts', async (status) => {
    const row = { driver_id: 'other-pending-driver', status, amount: 5, submitted_at: new Date(instant - 1000).toISOString() };
    put('daily_commissions', 'recent', row); const before = structuredClone(store);
    const result = await globalHttp(); expect(result.status).toBe(409); expect(result.body.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS');
    expect(store).toEqual(before); expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
  });
  it.each([{}, { submitted_at: 'invalid' }, { submitted_at: '2026-09-26' },
    { submitted_at: new Date(instant + 1).toISOString() }, { updated_date: '2026-09-26T13:18:15.033Z' }])(
    'fails closed for uncertain/future processing %j', async (fields) => {
      put('daily_commissions', 'uncertain', { driver_id: 'other', status: 'processing', ...fields }); const before = structuredClone(store);
      expect((await globalHttp()).status).toBe(409); expect(store).toEqual(before);
    });
  it.each(['processing', 'pending', 'initiated'])('ignores September stale %s without ledger/provider mutation', async (status) => {
    const row = { driver_id: uid, status, amount: 0.1, submitted_at: '2026-09-26T13:18:15.033Z',
      created_date: '2026-09-26T13:18:15.033Z', updated_date: '2026-09-26T13:19:12.287Z', hubtel_reference: 'historical' };
    put('daily_commissions', 'september', row); expect((await globalHttp()).status).toBe(200);
    expect((await mobileHttp('commission.charge', input, true)).data).toMatchObject({ amount: 0, isPaid: true, waived: true, commissionRecord: null });
    await globalHttp({ enabled: false }); expect(record('daily_commissions', 'september')).toEqual(row);
    expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toEqual(['daily_commissions/september']);
    expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
  });
  it.each([-1, 0, 1])('respects exact 48h stale boundary at %i ms', async (offset) => {
    const row = { driver_id: 'other', status: 'pending', submitted_at: new Date(instant - 48 * 3600000 - offset).toISOString() };
    put('daily_commissions', 'boundary', row); expect((await globalHttp()).status).toBe(offset < 0 ? 409 : 200);
    expect(record('daily_commissions', 'boundary')).toEqual(row);
  });
  it('uses old creation fallback and ignores paid/failed rows without altering records', async () => {
    put('daily_commissions', 'fallback', { driver_id: uid, status: 'pending', created_date: '2026-09-26T13:18:15.033Z' });
    put('daily_commissions', 'paid', { driver_id: uid, status: 'paid', amount: 5, confirmed_paid_at: new Date(instant).toISOString() });
    put('daily_commissions', 'failed', { driver_id: 'other', status: 'failed' });
    const rows = [...store.entries()].filter(([key]) => key.startsWith('daily_commissions/'));
    expect((await globalHttp()).status).toBe(200); for (const [key, value] of rows) expect(store.get(key)).toEqual(value);
  });
  it('queries the entire ledger: a recent row beyond 600 old records still blocks', async () => {
    for (let index = 0; index < 601; index++) put('daily_commissions', `old-${String(index).padStart(4, '0')}`, {
      driver_id: `old-driver-${index}`, status: 'pending', submitted_at: '2026-09-26T13:18:15.033Z',
    });
    put('daily_commissions', 'zzz-recent', { driver_id: 'other', status: 'initiated', submitted_at: new Date(instant).toISOString() });
    expect((await globalHttp()).status).toBe(409); expect(globalRecord()).toBeUndefined(); expect(events()).toHaveLength(0);
    store.delete('daily_commissions/zzz-recent'); expect((await globalHttp()).status).toBe(200);
  });
  it('charge reservation winning global-grant commit forces query retry and 409 with unchanged ledger', async () => {
    const row = { driver_id: 'another-driver', status: 'processing', amount: 5, submitted_at: new Date(instant).toISOString() };
    beforeCommit = () => put('daily_commissions', 'race-charge', row);
    expect((await globalHttp()).body.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS'); expect(attempts).toBe(2);
    expect(record('daily_commissions', 'race-charge')).toEqual(row); expect(globalRecord()).toBeUndefined(); expect(events()).toHaveLength(0);
  });
  it('stale-to-live mutation while granting retries and blocks', async () => {
    put('daily_commissions', 'race', { driver_id: uid, status: 'processing', submitted_at: '2026-09-26T13:18:15.033Z' });
    beforeCommit = () => put('daily_commissions', 'race', { driver_id: uid, status: 'processing', submitted_at: new Date(instant).toISOString() });
    expect((await globalHttp()).status).toBe(409); expect(attempts).toBe(2); expect(events()).toHaveLength(0);
  });
  it('global grant winning charge reservation forces retry to amount0 without ledger/lock/provider', async () => {
    beforeCommit = () => putGlobal();
    expect((await mobileHttp('commission.charge', input, true)).data).toMatchObject({ waived: true, amount: 0, allDriversCommissionWaiverGranted: true });
    expect(attempts).toBe(2); expect(record('driver_platform_fee_locks')).toBeUndefined();
    expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toHaveLength(0); expect(mocks.charge).not.toHaveBeenCalled();
  });
  it('actual concurrent global grant and reservation have only a serialized safe outcome', async () => {
    const results = await Promise.allSettled([changeGlobalDriverCommissionWaiver(admin, { enabled: true, reason }),
      adminFirestore.createDriverPlatformFeeCharge(uid, { amount: 5, hubtel_reference: 'race' })]);
    const grant = results[0]; const charge = results[1]; expect(charge.status).toBe('fulfilled');
    if (grant.status === 'fulfilled') {
      expect((charge as any).value.decision).toBe('waived'); expect(events()).toHaveLength(1);
      expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toHaveLength(0);
    } else {
      expect(grant.reason.code).toBe('COMMISSION_PAYMENT_IN_PROGRESS'); expect((charge as any).value.decision).toBe('charge_required');
      expect(globalRecord()).toBeUndefined(); expect(events()).toHaveLength(0);
    }
  });
  it('reservation rechecks revoked global doc and eligibility on retry before returning waived', async () => {
    putGlobal(); beforeCommit = () => putGlobal({ status: 'revoked', revokedAt: new Date(instant).toISOString() });
    expect(await adminFirestore.createDriverPlatformFeeCharge(uid, { amount: 5 })).toMatchObject({ decision: 'charge_required' }); expect(attempts).toBe(2);
  });
  it('reservation cannot retain global entitlement when manual approval changes', async () => {
    putGlobal(); beforeCommit = () => put('driver_profiles', uid, approved({ approval_status: 'pending' }));
    expect(await adminFirestore.createDriverPlatformFeeCharge(uid, { amount: 5 })).not.toMatchObject({ decision: 'waived' }); expect(attempts).toBe(2);
  });
});

describe('global-only installed mobile fee compatibility and eligibility', () => {
  it('actual existing mobile HTTP aliases/finance/charge expose waiver metadata, no fake payment or provider call', async () => {
    await globalHttp(); const before = structuredClone(store);
    for (const procedure of ['commission.getStatus', 'commission.checkPaidToday']) {
      const response = await mobileHttp(procedure, { driverId: uid }); expect(response.status).toBe(200);
      expect(response.data).toMatchObject({ isPaid: true, status: 'paid', waived: true, allDriversCommissionWaiverGranted: true,
        globalDriverCommissionWaiver: { scope: 'all_approved_drivers', expiresAt: expiry }, confirmedPaidAt: null, accessExpiresAt: expiry });
    }
    expect(await feeAlias.createCaller(context).checkPaidToday({ driverId: uid })).toMatchObject({ isPaid: true, waived: true, allDriversCommissionWaiverGranted: true });
    const overview = await mobileHttp('driverFinance.getOverview', { driverId: uid });
    expect(overview.data.dailyFee).toMatchObject({ waived: true, allDriversCommissionWaiverGranted: true, accessExpiresAt: expiry });
    expect(overview.data.totals).toMatchObject({ dailyPlatformFee: 0, dailyFeeDays: 0 });
    const response = await mobileHttp('commission.charge', input, true);
    expect(response.data).toMatchObject({ success: true, isPaid: true, amount: 0, transactionId: null, clientReference: null, commissionRecord: null });
    expect(await hasCurrentPlatformFee(uid)).toBe(true); expect(store).toEqual(before);
    expect(record('driver_commission_waivers')).toBeUndefined(); expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
  });
  it('uncached global reads override unpaid caches immediately and never retain revoked holiday', async () => {
    // The legacy real-paid cache intentionally lives 60s. Do not inherit a
    // prior test's confirmed payment when this harness resets its ledger.
    vi.setSystemTime(instant + 60_001);
    expect((await mobileHttp('commission.checkPaidToday', { driverId: uid })).data.isPaid).toBe(false);
    await globalHttp(); expect((await mobileHttp('commission.checkPaidToday', { driverId: uid })).data.isPaid).toBe(true);
    expect(await hasCurrentPlatformFee(uid)).toBe(true); await globalHttp({ enabled: false });
    expect((await mobileHttp('commission.checkPaidToday', { driverId: uid })).data.isPaid).toBe(false); expect(await hasCurrentPlatformFee(uid)).toBe(false);
  });
  it('strict expiry clears all mobile fee statuses and enables original real charge path', async () => {
    await globalHttp(); vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    expect(await hasCurrentPlatformFee(uid)).toBe(false);
    for (const procedure of ['commission.getStatus', 'commission.checkPaidToday']) expect((await mobileHttp(procedure, { driverId: uid })).data.isPaid).toBe(false);
    expect((await feeAlias.createCaller(context).checkPaidToday({ driverId: uid })).isPaid).toBe(false);
    const response = await mobileHttp('commission.charge', input, true); expect(response.data.status).toBe('pending');
    expect(response.data).not.toHaveProperty('waived'); expect(mocks.charge).toHaveBeenCalledOnce(); expect(globalRecord()?.expiresAt).toBe(expiry);
  });
  it('includes a subsequently manually approved Driver only for the remaining common window; never autoapproves', async () => {
    put('driver_profiles', uid, approved({ approval_status: 'pending' })); const pending = structuredClone(record('driver_profiles'));
    await globalHttp(); expect(record('driver_profiles')).toEqual(pending); expect(await readEligibleDriverCommissionWaiver(uid)).toBeNull();
    vi.setSystemTime(instant + 10 * 24 * 3600000); put('driver_profiles', uid, approved());
    expect(await readEligibleDriverCommissionWaiver(uid)).toMatchObject({ active: true, expiresAt: expiry, remainingMs: 20 * 24 * 3600000, scope: 'all_approved_drivers' });
    const laterId = 'new-manually-approved-driver'; put('driver_profiles', laterId, approved({ user_id: laterId }));
    expect(await hasCurrentPlatformFee(laterId)).toBe(true); expect(await readEligibleDriverCommissionWaiver(laterId)).toMatchObject({ expiresAt: expiry });
    expect(events()).toHaveLength(1); expect(record('driver_commission_waivers', laterId)).toBeUndefined();
  });
  it.each([{ approval_status: 'pending' }, { approval_status: 'rejected' }, { account_status: 'inactive' },
    { account_status: 'suspended' }, { status: 'blocked' }, { is_blocked: true }, { blocked: true }, { disabled: true }, { role: 'rider' }])(
    'global grant never authorizes ineligible Driver %j', async (state) => {
      await globalHttp(); put('driver_profiles', uid, approved(state)); expect(await readEligibleDriverCommissionWaiver(uid)).toBeNull();
      expect(await hasCurrentPlatformFee(uid)).toBe(false); expect((await mobileHttp('commission.getStatus', { driverId: uid })).data.isPaid).toBe(false);
      await expect(driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' })).rejects.toThrow(/approved/);
    });
  it('later personal expiry wins, revoking global never erases personal waiver', async () => {
    await globalHttp(); vi.setSystemTime(instant + 1000); await http(); const saved = structuredClone(record('driver_commission_waivers'));
    expect(await readEligibleDriverCommissionWaiver(uid)).toMatchObject({ expiresAt: new Date(instant + 1000 + DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString() });
    expect((await readEligibleDriverCommissionWaiver(uid))?.scope).toBeUndefined(); await globalHttp({ enabled: false });
    expect(await hasCurrentPlatformFee(uid)).toBe(true); expect(record('driver_commission_waivers')).toEqual(saved);
  });
  it('later global expiry wins and personal revoke leaves the global holiday active', async () => {
    await http(); const saved = structuredClone(record('driver_commission_waivers')); vi.setSystemTime(instant + 1000); await globalHttp();
    expect(await readEligibleDriverCommissionWaiver(uid)).toMatchObject({ scope: 'all_approved_drivers', expiresAt: new Date(instant + 1000 + DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString() });
    expect(record('driver_commission_waivers')).toEqual(saved); await http({ enabled: false }); expect(await hasCurrentPlatformFee(uid)).toBe(true);
  });
  it('preserves paid ledger and finance totals, with real24h fallback on global revoke', async () => {
    const paid = { driver_id: uid, status: 'paid', amount: 5, date: '2026-12-01', hubtel_reference: 'paid-real',
      confirmed_paid_at: new Date(instant).toISOString(), access_expires_at: new Date(instant + 24 * 3600000).toISOString() };
    put('daily_commissions', 'paid-real', paid); await globalHttp();
    expect((await mobileHttp('driverFinance.getOverview', { driverId: uid })).data.totals).toMatchObject({ dailyPlatformFee: 5, dailyFeeDays: 1 });
    await globalHttp({ enabled: false }); expect(await hasCurrentPlatformFee(uid)).toBe(true);
    vi.setSystemTime(instant + 24 * 3600000); expect(await hasCurrentPlatformFee(uid)).toBe(false); expect(record('daily_commissions', 'paid-real')).toEqual(paid);
  });
  it('preserves ordinary provider-backed polling during the global holiday', async () => {
    await globalHttp(); const paid = { driver_id: uid, status: 'paid', amount: 5, hubtel_reference: 'global-real-paid',
      confirmed_paid_at: new Date(instant).toISOString(), access_expires_at: new Date(instant + 24 * 3600000).toISOString() };
    put('daily_commissions', 'real', paid); await caller().transactionStatus.check({ clientReference: 'global-real-paid' });
    expect(mocks.providerStatus).toHaveBeenCalledWith('global-real-paid'); expect(record('daily_commissions', 'real')).toEqual(paid);
  });
  it.each(['profile', 'platform'])('retains unchanged same-day %s pass after global revoke', async (kind) => {
    await globalHttp(); await globalHttp({ enabled: false });
    if (kind === 'profile') put('driver_profiles', uid, approved({ driver_fee_bypass: { active: true, date: '2026-12-01' } }));
    else put('platform_settings', 'driver_fee_bypass_all_drivers', { active: true, scope: 'all_approved_drivers', date: '2026-12-01' });
    expect(await hasCurrentPlatformFee(uid)).toBe(true);
    await expect(mocks.db.runTransaction((transaction: any) => assertDriverCommissionWaiverFeeGateInTransaction(transaction, uid, record('driver_profiles')!))).resolves.toBeUndefined();
  });
  it.each([['anonymous', null, uid, 401], ['bad token', 'bad', uid, 401], ['foreign identity', 'driver', 'other', 403]] as const)(
    'global-only mobile %s remains unauthorized for status and charge', async (_label, token, target, status) => {
      putGlobal(); const before = structuredClone(store);
      expect((await mobileHttp('commission.getStatus', { driverId: target }, false, token)).status).toBe(status);
      expect((await mobileHttp('commission.charge', { ...input, driverId: target }, true, token)).status).toBe(status);
      expect(store).toEqual(before); expect(mocks.charge).not.toHaveBeenCalled();
    });
});

describe('global-only online, Accept and offer-lease transaction boundaries', () => {
  it('global-only existing mobile HTTP goes online, lists targeted offer and Accepts without payment', async () => {
    await globalHttp(); seedOffer();
    expect((await mobileHttp('driverOperations.setAvailability', { driverId: uid, status: 'online' }, true)).status).toBe(200);
    expect((await pollRecovery()).offers).toHaveLength(1);
    const result = await mobileHttp('driverTrips.respondToOffer', { driverId: uid, rideId: 'ride-1', decision: 'accept' }, true);
    expect(result.status).toBe(200); expect(result.data.ride.driver_id).toBe(uid); expect(record('driver_commission_waivers')).toBeUndefined();
    expect(mocks.charge).not.toHaveBeenCalled(); expect([...store.keys()].filter((key) => key.startsWith('daily_commissions/'))).toHaveLength(0);
  });
  it.each(['online', 'accept', 'lease'])('global revoke at transaction entry prevents %s without personal doc', async (action) => {
    putGlobal(); seedOffer(); beforeTransaction = () => putGlobal({ status: 'revoked', revokedAt: new Date(instant).toISOString() });
    if (action === 'online') await expect(driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' })).rejects.toThrow('no longer active');
    else if (action === 'accept') await expect(driverTrips.createCaller(context).respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' })).rejects.toThrow('no longer active');
    else {
      put('rides', 'ride-1', { ...record('rides', 'ride-1'), offered_driver_id: null, driver_offer_attempt: 0, driver_offer_expires_at: null });
      expect((await dispatchNextDriverRideOffer('ride-1')).dispatched).toBe(false);
    }
    expect(record('rides', 'ride-1')?.driver_id).toBeUndefined();
  });
  it.each(['online', 'accept', 'lease'])('global revoke on %s commit forces retry and refuses stale entitlement', async (action) => {
    putGlobal(); seedOffer(); beforeCommit = () => putGlobal({ status: 'revoked', revokedAt: new Date(instant).toISOString() });
    if (action === 'online') await expect(driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' })).rejects.toThrow('no longer active');
    else if (action === 'accept') await expect(driverTrips.createCaller(context).respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' })).rejects.toThrow('no longer active');
    else {
      put('rides', 'ride-1', { ...record('rides', 'ride-1'), offered_driver_id: null, driver_offer_attempt: 0, driver_offer_expires_at: null });
      expect((await dispatchNextDriverRideOffer('ride-1')).dispatched).toBe(false);
    }
    expect(attempts).toBe(2); expect(record('rides', 'ride-1')?.driver_id).toBeUndefined();
  });
  it.each(['online', 'accept', 'lease'])('exact global expiry at transaction entry blocks %s', async (action) => {
    putGlobal(); vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS - 1); put('driver_profiles', uid, approved()); seedOffer();
    beforeTransaction = () => vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    if (action === 'online') await expect(driverOperations.createCaller(context).setAvailability({ driverId: uid, status: 'online' })).rejects.toThrow('no longer active');
    else if (action === 'accept') await expect(driverTrips.createCaller(context).respondToOffer({ driverId: uid, rideId: 'ride-1', decision: 'accept' })).rejects.toThrow('no longer active');
    else {
      put('rides', 'ride-1', { ...record('rides', 'ride-1'), offered_driver_id: null, driver_offer_attempt: 0, driver_offer_expires_at: null });
      expect((await dispatchNextDriverRideOffer('ride-1')).dispatched).toBe(false);
    }
  });
  it('absent personal/global docs are both read before writes without gating unrelated ordinary accounts anew', async () => {
    const get = vi.fn(async () => ({ exists: false, data: () => undefined }));
    await expect(assertDriverCommissionWaiverFeeGateInTransaction({ get } as any, uid, null)).resolves.toBeUndefined();
    expect(get.mock.calls).toHaveLength(2);
    const reads = get.mock.calls as any[];
    expect(reads.map(([ref]) => `${ref.collection}/${ref.id}`).sort()).toEqual([
      `driver_commission_waivers/${uid}`, `platform_settings/${GLOBAL_DRIVER_COMMISSION_WAIVER_DOCUMENT}`,
    ]);
  });
  it('both global and personal docs read before writes even with only global present', async () => {
    putGlobal(); const reads: string[] = []; let wrote = false;
    const transaction: any = { get: async (ref: Ref) => { expect(wrote).toBe(false); reads.push(path(ref)); return snapshot(ref); } };
    const result = await readDriverCommissionWaiversInTransaction(transaction, uid); wrote = true;
    expect(result.personal).toBeNull(); expect(result.global?.active).toBe(true);
    expect(reads.sort()).toEqual([`driver_commission_waivers/${uid}`, `platform_settings/${GLOBAL_DRIVER_COMMISSION_WAIVER_DOCUMENT}`]);
  });
  it('expired global-only transaction falls back to current real payment beyond100 historical rows', async () => {
    putGlobal(); const now = instant + DRIVER_COMMISSION_WAIVER_DURATION_MS; vi.setSystemTime(now);
    for (let index = 0; index < 101; index++) put('daily_commissions', `old-${index}`, {
      driver_id: uid, status: 'paid', amount: 5, confirmed_paid_at: new Date(now - 24 * 3600000 - 1000).toISOString(),
    });
    put('daily_commissions', 'zzz-current', { driver_id: uid, status: 'paid', amount: 5, confirmed_paid_at: new Date(now - 1000).toISOString() });
    await expect(mocks.db.runTransaction((transaction: any) => assertDriverCommissionWaiverFeeGateInTransaction(transaction, uid, approved()))).resolves.toBeUndefined();
  });
});

describe('global-only API recovery and background dispatch compatibility', () => {
  it('existing authenticated mobile polling recovers untargeted no-candidate backoff and Accepts global-only', async () => {
    seedGlobalRecovery({ driver_offer_status: 'waiting_for_eligible_driver', driver_offer_retry_at: new Date(instant + 60_000).toISOString() });
    const saved = structuredClone(globalRecord()); expect((await pollRecovery()).offers).toHaveLength(1);
    expect(record('rides', 'ride-1')).toMatchObject({ offered_driver_id: uid, driver_offer_attempt: 1, driver_offer_retry_at: null });
    expect(globalRecord()).toEqual(saved); expect(record('driver_commission_waivers')).toBeUndefined();
    const accepted = await mobileHttp('driverTrips.respondToOffer', { driverId: uid, rideId: 'ride-1', decision: 'accept' }, true);
    expect(accepted.data.ride.driver_id).toBe(uid); expect(mocks.charge).not.toHaveBeenCalled(); expect(mocks.providerStatus).not.toHaveBeenCalled();
  });
  it.each(['beforeTransaction', 'retry'])('global recovery revoke at %s never falls back to normal bypass to initiate a new lease', async (boundary) => {
    seedGlobalRecovery(); vi.stubEnv('DRIVER_PLATFORM_FEE_GATE_ENABLED', 'false'); const before = structuredClone(record('rides', 'ride-1'));
    const revoke = () => putGlobal({ status: 'revoked', revokedAt: new Date(instant).toISOString() });
    if (boundary === 'retry') beforeCommit = revoke; else beforeTransaction = revoke;
    expect((await pollRecovery()).offers).toEqual([]); expect(record('rides', 'ride-1')).toEqual(before); expect(attempts).toBe(boundary === 'retry' ? 2 : 1);
  });
  it('exact global expiry at recovery lease transaction blocks write', async () => {
    vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS - 1); put('driver_profiles', uid, approved()); seedGlobalRecovery();
    const before = structuredClone(record('rides', 'ride-1')); beforeTransaction = () => vi.setSystemTime(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS);
    expect((await pollRecovery()).offers).toEqual([]); expect(record('rides', 'ride-1')).toEqual(before);
  });
  it('new Rider request leases and pushes global-only Driver before any mobile poll', async () => {
    seedBooking(); store.delete(`driver_commission_waivers/${uid}`); putGlobal(); const push = captureOfferPush();
    const result = await requestBooking(); expect(result.status).toBe(201); expect(record('rides', result.body.ride.id)?.offered_driver_id).toBe(uid);
    expect(push).toHaveBeenCalledOnce(); expect(record('driver_commission_waivers')).toBeUndefined(); expect(mocks.charge).not.toHaveBeenCalled();
  });
  it('normal shared background dispatcher discovers global-only eligibility without API poll', async () => {
    seedGlobalRecovery(); expect((await dispatchNextDriverRideOffer('ride-1')).dispatched).toBe(true);
    expect(record('rides', 'ride-1')?.offered_driver_id).toBe(uid); expect(record('driver_commission_waivers')).toBeUndefined();
  });
  it('another valid lease cannot be overwritten by global recovery', async () => {
    seedGlobalRecovery({ offered_driver_id: 'other', driver_offer_attempt: 1, driver_offer_expires_at: new Date(instant + 60_000).toISOString() });
    const before = structuredClone(store); expect((await pollRecovery()).offers).toEqual([]); expect(store).toEqual(before); expect(attempts).toBe(0);
  });
});

describe('global waiver server ownership and malformed-record hardening', () => {
  it.each([{ scope: 'all_drivers' }, { scope: undefined }, { durationDays: 365 }, { expiresAt: new Date(instant + DRIVER_COMMISSION_WAIVER_DURATION_MS + 1).toISOString() }])(
    'malformed global authority %j is ignored', async (extra) => {
      putGlobal(extra); expect(await readGlobalDriverCommissionWaiver()).toBeNull(); expect(await readEligibleDriverCommissionWaiver(uid)).toBeNull();
    });
  it('never trusts global profile fields; future starts remain ineligible', async () => {
    put('driver_profiles', uid, approved({ globalDriverCommissionWaiver: globalWaiver(), driver_commission_waiver_all_drivers: globalWaiver() }));
    expect(await readEligibleDriverCommissionWaiver(uid)).toBeNull();
    expect(visibleGlobalDriverCommissionWaiver(globalWaiver(), instant - 1)?.active).toBe(false);
  });
  it('platform_settings remains denied by existing default server-only rules', () => {
    const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    expect(rules).not.toMatch(/match\s+\/platform_settings\//);
    expect(rules).toContain('match /{document=**} { allow read, write: if false; }');
  });
});
