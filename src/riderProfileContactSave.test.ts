import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ verifyIdToken: vi.fn(), get: vi.fn(), list: vi.fn(), update: vi.fn(), set: vi.fn(), claim: vi.fn() }));
vi.mock('./firebaseAdmin', () => ({
  ADMIN_COLLECTIONS: { RIDER_PROFILES: 'rider_profiles', DRIVER_PROFILES: 'driver_profiles' },
  getAdminAuth: () => ({ verifyIdToken: mocks.verifyIdToken }),
  adminFirestore: { get: mocks.get, list: mocks.list, update: mocks.update, set: mocks.set },
}));
vi.mock('./accountContactClaims', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./accountContactClaims')>()), claimAccountContacts: mocks.claim,
}));
import { AccountContactCapacityError, AccountContactConflictError } from './accountContactClaims';
import { registerAccountProfileRoutes } from './accountProfileRoutes';

const UID = 'own-rider-uid';
const EMAIL = 'rider@example.com';
const PHONE = '+233241220725';
const PHOTO = 'https://example.invalid/already-saved-profile-photo.jpg';
let stored: Record<string, any>;
let origin: string;
let server: ReturnType<ReturnType<typeof express>['listen']>;
beforeAll(async () => {
  const app = express(); app.use(express.json()); registerAccountProfileRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
beforeEach(() => {
  vi.resetAllMocks();
  stored = { id: UID, user_id: UID, full_name: 'Synthetic Rider', email: EMAIL, phone: PHONE, profile_picture: PHOTO,
    wallet_balance: 27, loyalty_points: 14, rating: 4.2, total_rides: 3, is_admin: false,
    created_date: '2026-01-01T00:00:00.000Z', contact_claimed_at: '2026-01-01T00:00:00.000Z' };
  mocks.verifyIdToken.mockResolvedValue({ uid: UID, email: EMAIL });
  mocks.get.mockImplementation(async (_collection, id) => id === UID ? { ...stored } : null);
  mocks.list.mockResolvedValue([]);
  mocks.update.mockImplementation(async (_collection, id, patch) => {
    stored = { ...stored, ...patch, updated_date: '2026-12-14T11:00:00.000Z' };
    return { id, ...patch, updated_date: stored.updated_date };
  });
  mocks.claim.mockResolvedValue(undefined);
});
const save = (body: Record<string, unknown>, token: string | null = 'valid-token') => fetch(`${origin}/api/account/profile/contact`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ role: 'rider', ...body }),
});
const unchanged = () => ({ fullName: stored.full_name, email: EMAIL, phone: PHONE });

describe('Rider Save Changes updates the existing profile without re-registration', () => {
  it('saves unchanged contacts despite legacy conflicts and preserves the saved photo', async () => {
    mocks.claim.mockRejectedValue(new AccountContactConflictError());
    const response = await save(unchanged());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, profile: { id: UID, userId: UID, email: EMAIL, phone: PHONE } });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith('rider_profiles', UID, { full_name: 'Synthetic Rider' });
    expect(mocks.set).not.toHaveBeenCalled();
    expect(stored.profile_picture).toBe(PHOTO);
    expect(stored.contact_claimed_at).toBe('2026-01-01T00:00:00.000Z');
  });
  it('is repeatable without creating another profile or contact claim', async () => {
    for (let i = 0; i < 3; i++) expect((await save(unchanged())).status).toBe(200);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(3); expect(stored.id).toBe(UID); expect(stored.profile_picture).toBe(PHOTO);
  });
  it('saves a name edit without rewriting unchanged contacts or their claim timestamp', async () => {
    expect((await save({ ...unchanged(), fullName: 'Updated Rider Name' })).status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith('rider_profiles', UID, { full_name: 'Updated Rider Name' });
    expect(mocks.claim).not.toHaveBeenCalled(); expect(stored.email).toBe(EMAIL); expect(stored.phone).toBe(PHONE);
  });
  it('uses owned server-stored contacts when they are omitted', async () => {
    expect((await save({ fullName: 'Updated Rider Name' })).status).toBe(200);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(stored.profile_picture).toBe(PHOTO);
  });
  it.each(['0241220725', '024 122 0725', '233241220725', '00233241220725', '+233 24 122 0725', '241220725'])('treats equivalent phone %s as unchanged', async (phone) => {
    expect((await save({ ...unchanged(), phone })).status).toBe(200);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.update.mock.calls[0][2]).not.toHaveProperty('phone');
  });
  it('treats normalized email casing and spaces as unchanged', async () => {
    expect((await save({ ...unchanged(), email: '  RIDER@EXAMPLE.COM  ' })).status).toBe(200);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.update.mock.calls[0][2]).not.toHaveProperty('email');
  });
  it.each(['phone_number', 'mobile_number'])('supports an existing legacy %s field without creating a new contact assignment', async (field) => {
    delete stored.phone; stored[field] = '0241220725';
    expect((await save({ fullName: stored.full_name, email: EMAIL, phone: PHONE })).status).toBe(200);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.update.mock.calls[0][2]).not.toHaveProperty('phone');
  });
  it('updates an owned legacy document directly without creating a duplicate canonical document', async () => {
    stored.id = 'legacy-profile-document'; mocks.get.mockResolvedValue(null); mocks.list.mockImplementation(async () => [{ ...stored }]);
    expect((await save(unchanged())).status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith('rider_profiles', 'legacy-profile-document', { full_name: 'Synthetic Rider' });
    expect(mocks.set).not.toHaveBeenCalled(); expect(mocks.claim).not.toHaveBeenCalled();
  });
  it('claims only a genuinely changed free phone and keeps the photo', async () => {
    expect((await save({ ...unchanged(), phone: '+233541220726' })).status).toBe(200);
    expect(mocks.claim).toHaveBeenCalledWith({ ownerUid: UID, role: 'rider', contacts: { phone: '+233541220726' } });
    expect(mocks.update.mock.calls[0][2]).toMatchObject({ full_name: 'Synthetic Rider', phone: '+233541220726', contact_claimed_at: expect.any(String) });
    expect(mocks.update.mock.calls[0][2]).not.toHaveProperty('email'); expect(stored.profile_picture).toBe(PHOTO);
  });
  it('does not re-claim an unchanged email while checking a changed phone', async () => {
    mocks.claim.mockImplementation(async ({ contacts }) => { if (contacts.email === EMAIL) throw new AccountContactConflictError(); });
    expect((await save({ ...unchanged(), phone: '+233541220726' })).status).toBe(200);
    expect(mocks.claim.mock.calls[0][0].contacts).toEqual({ phone: '+233541220726' });
  });
  it('rejects a changed phone owned by another account without any profile write', async () => {
    mocks.claim.mockRejectedValueOnce(new AccountContactConflictError());
    const response = await save({ ...unchanged(), phone: '+233541220726' });
    expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ success: false, code: 'ACCOUNT_CONTACT_IN_USE' });
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.set).not.toHaveBeenCalled(); expect(stored.phone).toBe(PHONE);
  });
  it('rejects a changed email conflict while leaving an unchanged phone untouched', async () => {
    mocks.verifyIdToken.mockResolvedValue({ uid: UID }); mocks.claim.mockRejectedValueOnce(new AccountContactConflictError());
    expect((await save({ ...unchanged(), email: 'other@example.com' })).status).toBe(409);
    expect(mocks.claim.mock.calls[0][0].contacts).toEqual({ email: 'other@example.com' }); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('checks both contacts if both change under a compatible authenticated identity', async () => {
    mocks.verifyIdToken.mockResolvedValue({ uid: UID });
    expect((await save({ ...unchanged(), email: 'updated@example.com', phone: '+233541220726' })).status).toBe(200);
    expect(mocks.claim.mock.calls[0][0].contacts).toEqual({ email: 'updated@example.com', phone: '+233541220726' });
  });
  it('requires a first valid phone assignment to pass uniqueness checks', async () => {
    delete stored.phone;
    expect((await save(unchanged())).status).toBe(200); expect(mocks.claim.mock.calls[0][0].contacts).toEqual({ phone: PHONE });
  });
  it('rechecks a removed contact when it is requested again later', async () => {
    stored.phone = '+233541220726'; mocks.claim.mockRejectedValueOnce(new AccountContactConflictError());
    expect((await save(unchanged())).status).toBe(409); expect(mocks.claim.mock.calls[0][0].contacts).toEqual({ phone: PHONE });
  });
  it('returns capacity errors for changed-contact checks instead of bypassing uniqueness', async () => {
    mocks.claim.mockRejectedValueOnce(new AccountContactCapacityError());
    const response = await save({ ...unchanged(), phone: '+233541220726' });
    expect(response.status).toBe(503); expect(await response.json()).toMatchObject({ code: 'ACCOUNT_CONTACT_REVIEW_REQUIRED' });
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('preserves concurrent photo, wallet and rating updates instead of replaying a stale snapshot', async () => {
    mocks.update.mockImplementation(async (_collection, id, patch) => {
      stored = { ...stored, profile_picture: 'https://example.invalid/newer-photo.jpg', wallet_balance: 88, rating: 4.8, ...patch };
      return { id, ...patch };
    });
    expect((await save({ ...unchanged(), fullName: 'Updated Rider Name' })).status).toBe(200);
    expect(stored).toMatchObject({ profile_picture: 'https://example.invalid/newer-photo.jpg', wallet_balance: 88, rating: 4.8 });
    expect(mocks.update.mock.calls[0][2]).toEqual({ full_name: 'Updated Rider Name' });
  });
  it.each(['wallet_balance', 'loyalty_points', 'loyalty_tier', 'rating', 'total_rides', 'is_admin', 'approval_status', 'user_id', 'profile_picture', 'contact_claimed_at'])('ignores untrusted extra %s fields', async (field) => {
    const before = stored[field];
    expect((await save({ ...unchanged(), [field]: 'malicious' })).status).toBe(200);
    expect(mocks.update.mock.calls[0][2]).toEqual({ full_name: 'Synthetic Rider' }); expect(stored[field]).toBe(before);
  });
  it('uses the token UID, ignoring a body or query target', async () => {
    const response = await fetch(`${origin}/api/account/profile/contact?uid=foreign`, { method: 'PATCH', headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'rider', ...unchanged(), uid: 'foreign', userId: 'foreign' }) });
    expect(response.status).toBe(200); expect(mocks.update.mock.calls[0][1]).toBe(UID);
  });
  it('rejects anonymous requests before reading or writing profiles', async () => {
    expect((await save(unchanged(), null)).status).toBe(401); expect(mocks.get).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects revoked tokens and retains revocation checks', async () => {
    mocks.verifyIdToken.mockRejectedValueOnce(new Error('revoked'));
    expect((await save(unchanged())).status).toBe(401); expect(mocks.verifyIdToken).toHaveBeenCalledWith('valid-token', true); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects a canonical document whose stored owner does not match the token UID', async () => {
    stored.user_id = 'foreign'; const response = await save(unchanged());
    expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ code: 'PROFILE_OWNERSHIP_CONFLICT' });
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects missing profiles rather than creating a new account', async () => {
    mocks.get.mockResolvedValue(null); mocks.list.mockResolvedValue([]);
    expect((await save(unchanged())).status).toBe(404); expect(mocks.set).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each([{ fullName: '' }, { email: 'not-email' }, { phone: '0123' }])('still validates required details %j', async (invalid) => {
    expect((await save({ ...unchanged(), ...invalid })).status).toBe(400); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects an email not linked to the verified sign-in', async () => {
    expect((await save({ ...unchanged(), email: 'unverified@example.com' })).status).toBe(400);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('does not report success if the actual existing-profile write fails', async () => {
    mocks.update.mockRejectedValueOnce(new Error('temporary save failure'));
    const response = await save(unchanged()); expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false, code: 'PROFILE_SAVE_FAILED' }); expect(stored.profile_picture).toBe(PHOTO);
  });
});
