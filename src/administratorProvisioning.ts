import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ADMIN_COLLECTIONS, adminFirestore, getAdminAuth, getAdminDb } from './firebaseAdmin';
import { contactClaimDocumentId, normalizeAccountEmail, normalizeAccountPhone } from './accountContactClaims';

export const ADMINISTRATOR_OWNER_EMAIL = 'yawgad23@gmail.com';
export const ADMINISTRATOR_CREATION_LIMITS = 'administrator_creation_limits';
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

export class AdministratorCreationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const unavailable = () => new AdministratorCreationError(503, 'ADMINISTRATOR_CREATION_UNAVAILABLE',
  'Administrator creation is temporarily unavailable. If provisioning started, contact support before retrying these contact details.');
const conflict = () => new AdministratorCreationError(409, 'ADMINISTRATOR_CONTACT_IN_USE',
  'This email or phone is already in use or reserved. Use different contact details; existing accounts cannot be converted to administrators here.');

const inputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().max(254).email().refine((email) => !/[\/\\]/.test(email)),
  phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/)
    .refine((phone) => !phone.startsWith('+233') || /^\+233[1-9]\d{8}$/.test(phone)),
  // Do not trim, persist, hash, echo, or include the password in validation errors.
  password: z.string().min(12).max(128).regex(/[A-Z]/).regex(/[a-z]/).regex(/[0-9]/).regex(/[^A-Za-z0-9\s]/),
});
export type AdministratorCreationInput = z.infer<typeof inputSchema>;
export function administratorCreationInput(body: unknown): AdministratorCreationInput {
  const parsed = inputSchema.safeParse(body);
  if (!parsed.success) throw new AdministratorCreationError(400, 'INVALID_ADMINISTRATOR_INPUT',
    'Enter a name (1–120 characters), valid email (up to 254 characters), canonical international phone number, and password of 12–128 characters containing uppercase, lowercase, number and symbol.');
  return parsed.data;
}

/** Called only after owner identity AND the dashboard access proof have passed. */
export async function claimAdministratorCreationAttempt(ownerIdentity: string): Promise<void> {
  try {
    const db = getAdminDb();
    const digest = createHash('sha256').update(ownerIdentity).digest('hex');
    const ref = db.collection(ADMINISTRATOR_CREATION_LIMITS).doc(digest);
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      const raw = snapshot.data()?.attempts;
      if (snapshot.exists && (!Array.isArray(raw) || raw.some((v: unknown) => typeof v !== 'number' || !Number.isFinite(v)))) {
        throw unavailable();
      }
      const now = Date.now();
      const attempts: number[] = (raw || []).filter((v: number) => v > now - WINDOW_MS);
      if (attempts.length >= MAX_ATTEMPTS) throw new AdministratorCreationError(429, 'ADMINISTRATOR_CREATION_RATE_LIMITED',
        'Too many administrator creation attempts. Try again in 15 minutes.');
      transaction.set(ref, { attempts: [...attempts, now], updated_date: new Date(now).toISOString(),
        expires_at: new Date(now + 24 * 60 * 60 * 1000) });
    });
  } catch (error) {
    if (error instanceof AdministratorCreationError) throw error;
    // No SDK error bodies: they can contain request data or credentials.
    throw unavailable();
  }
}

function sameContact(record: Record<string, any>, input: AdministratorCreationInput): boolean {
  const email = normalizeAccountEmail(record.email || record.id);
  const phones = [record.phone, record.phone_number, record.mobile_number];
  return email === input.email || phones.some((value) => {
    if (typeof value !== 'string') return false;
    const compact = value.trim().replace(/[\s().-]/g, '');
    const international = compact.startsWith('00') ? `+${compact.slice(2)}` : compact;
    return international === input.phone || normalizeAccountPhone(value) === input.phone;
  });
}

async function assertUnusedContacts(input: AdministratorCreationInput) {
  if (input.email === ADMINISTRATOR_OWNER_EMAIL) throw conflict();
  const auth = getAdminAuth();
  for (const lookup of [() => auth.getUserByEmail(input.email), () => auth.getUserByPhoneNumber(input.phone)]) {
    try { await lookup(); } catch (error) {
      if ((error as { code?: unknown })?.code === 'auth/user-not-found') continue;
      throw unavailable();
    }
    throw conflict();
  }
  // Include legacy profiles without claims, inactive accounts, and old generated
  // administrator IDs. A capped scan fails closed instead of silently missing one.
  for (const collection of [ADMIN_COLLECTIONS.RIDER_PROFILES, ADMIN_COLLECTIONS.DRIVER_PROFILES, 'admin_access']) {
    const result = await adminFirestore.listAll(collection);
    if (result.truncated) throw unavailable();
    if (result.records.some((record) => sameContact(record, input))) throw conflict();
  }
}

/**
 * No retries resume provisioning or change credentials. A durable inactive
 * canonical row and both applications' contact claims reserve the operation.
 * Failed/uncertain operations deliberately retain their locks for manual review.
 */
export async function createAdministrator(input: AdministratorCreationInput, ownerEmail: string) {
  if (ownerEmail !== ADMINISTRATOR_OWNER_EMAIL) throw new AdministratorCreationError(403, 'OWNER_REQUIRED',
    'Only the HY3N account owner can create administrators.');
  const db = getAdminDb();
  const userId = `admin_${randomUUID()}`;
  const operationId = randomUUID();
  const accessRef = db.collection('admin_access').doc(input.email);
  const claimRefs = (['rider', 'driver'] as const).flatMap((role) => (['email', 'phone'] as const).map((kind) => ({
    role, kind, ref: db.collection(ADMIN_COLLECTIONS.ACCOUNT_CONTACT_CLAIMS)
      .doc(contactClaimDocumentId(role, kind, input[kind])),
  })));
  let reserved = false;
  let authCreated = false;
  let activationAttempted = false;
  const administrator = { id: input.email, email: input.email, name: input.name, phone: input.phone,
    role: 'admin' as const, isActive: true as const, userId };
  try {
    await assertUnusedContacts(input);
    await db.runTransaction(async (transaction) => {
      const snapshots = await Promise.all([transaction.get(accessRef), ...claimRefs.map(({ ref }) => transaction.get(ref))]);
      if (snapshots.some((snapshot) => snapshot.exists)) throw conflict();
      const now = new Date().toISOString();
      transaction.create(accessRef, { email: input.email, name: input.name, phone: input.phone, user_id: userId,
        role: 'admin', is_active: false, provisioning_status: 'provisioning', provisioning_operation: operationId,
        created_by: ownerEmail, updated_by: ownerEmail, created_date: now, updated_date: now });
      for (const { ref, role, kind } of claimRefs) transaction.create(ref, {
        owner_uid: userId, role, contact_kind: kind, contact_digest: ref.id,
        reserved_for: 'administrator', provisioning_operation: operationId, created_date: now, updated_date: now,
      });
    });
    reserved = true;
    // createUser is the ONLY call that ever receives the password. In particular
    // an existing email/phone/UID never triggers updateUser/password reset/linking.
    await getAdminAuth().createUser({ uid: userId, email: input.email, phoneNumber: input.phone,
      displayName: input.name, password: input.password, disabled: true });
    authCreated = true;
    await getAdminAuth().updateUser(userId, { disabled: false });
    // Auth can now sign in, but neither dashboard APIs nor rules grant access
    // until this final transaction completes. A concurrent revoke wins safely.
    activationAttempted = true;
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(accessRef);
      const record = snapshot.data();
      if (record?.provisioning_operation !== operationId || record?.provisioning_status !== 'provisioning'
        || record?.is_active !== false) throw new AdministratorCreationError(409, 'ADMINISTRATOR_PROVISIONING_CANCELLED',
        'Administrator provisioning was cancelled. Contact support before retrying.');
      transaction.update(accessRef, { provisioning_status: 'complete', is_active: true, updated_date: new Date().toISOString() });
    });
    return administrator;
  } catch (error) {
    // Firestore may have committed even when its acknowledgement was lost.
    // A confirmed completed operation is success, not a retry/reset or rollback.
    if (activationAttempted) {
      try {
        const record = (await accessRef.get()).data();
        if (record?.provisioning_operation === operationId && record?.provisioning_status === 'complete'
          && record?.is_active === true) return administrator;
      } catch { /* Otherwise attempt fail-closed compensation below. */ }
    }
    if (reserved) {
      // Compensate only the freshly created UID; never touch a pre-existing Auth
      // account. Pending/failed/cancelled rows are not restorable through PUT.
      // If creation timed out after acceptance, its new Auth user remains disabled.
      if (authCreated) {
        try { await getAdminAuth().updateUser(userId, { disabled: true }); } catch { /* Durable row remains blocked. */ }
        try { await getAdminAuth().revokeRefreshTokens(userId); } catch { /* Never log SDK bodies. */ }
      }
      try {
        await db.runTransaction(async (transaction) => {
          const snapshot = await transaction.get(accessRef);
          if (snapshot.data()?.provisioning_operation === operationId) transaction.update(accessRef, {
            provisioning_status: 'failed', is_active: false, updated_date: new Date().toISOString(),
          });
        });
      } catch { /* Retain the original inactive reservation if storage is down. */ }
    }
    if (error instanceof AdministratorCreationError) throw error;
    const code = (error as { code?: unknown })?.code;
    if (code === 'auth/email-already-exists' || code === 'auth/phone-number-already-exists' || code === 'auth/uid-already-exists') throw conflict();
    throw unavailable();
  }
}

/** Shared by the old grant/revoke route so it cannot race provisioning. */
export async function setAdministratorAccess(email: string, name: string, isActive: boolean, ownerEmail: string) {
  const db = getAdminDb();
  const ref = db.collection('admin_access').doc(email);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = snapshot.data();
    const incomplete = current?.provisioning_status != null && current.provisioning_status !== 'complete';
    if (isActive && incomplete) throw new AdministratorCreationError(409, 'ADMINISTRATOR_PROVISIONING_INCOMPLETE',
      'This administrator has incomplete provisioning and cannot be restored. Contact support.');
    const now = new Date().toISOString();
    const patch = { email, name: name || current?.name || null, role: 'admin', is_active: isActive,
      updated_by: ownerEmail, updated_date: now, created_date: current?.created_date || now,
      ...(!isActive && incomplete ? { provisioning_status: 'cancelled' } : {}) };
    transaction.set(ref, patch, { merge: true });
    return { ...current, ...patch, id: email };
  });
}
