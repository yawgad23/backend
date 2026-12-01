import { z } from 'zod';
import type { Transaction } from 'firebase-admin/firestore';
import { adminFirestore, ADMIN_COLLECTIONS, getAdminDb } from './firebaseAdmin';
import { driverProfileForUserId, isApprovedDriverProfile, readDriverProfileAuthority } from './driverApproval';
import { commissionLedgerStatus, currentDriverPlatformFeeAccess, isStaleDriverPlatformFeePayment } from './commissionLedger';
import { isDriverFeeBypassActive } from './driverFeeBypass';
import { GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT, PLATFORM_SETTINGS_COLLECTION, isGlobalDriverFeeBypassActive } from './driverFeeGlobalBypass';

export const DRIVER_COMMISSION_WAIVERS_COLLECTION = 'driver_commission_waivers';
export const DRIVER_COMMISSION_WAIVER_DURATION_DAYS = 30 as const;
export const DRIVER_COMMISSION_WAIVER_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_DRIVER_COMMISSION_WAIVER_REASON = 'Driver recruitment — 30-day commission waiver';

export type DriverCommissionWaiver = {
  active: boolean;
  status: 'active' | 'expired' | 'revoked';
  durationDays: 30;
  grantedAt: string;
  expiresAt: string;
  remainingMs: number;
  reason: string;
  grantedBy: string;
  revokedAt?: string | null;
  revokedBy?: string | null;
};

export const driverCommissionWaiverInput = z.object({
  enabled: z.boolean(),
  reason: z.string().trim().max(500).optional(),
}).strict().superRefine((input, context) => {
  if (input.enabled && (!input.reason || input.reason.length < 3)) context.addIssue({ code: 'custom', path: ['reason'], message: 'A grant reason of 3–500 characters is required.' });
});

export class DriverCommissionWaiverError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** Only records loaded from the server-owned collection may enter this reader. */
export function visibleDriverCommissionWaiver(record: Record<string, any> | null | undefined, nowMs = Date.now()): DriverCommissionWaiver | null {
  if (!record) return null;
  const grantedMs = typeof record.grantedAt === 'string' ? Date.parse(record.grantedAt) : NaN;
  const expiryMs = typeof record.expiresAt === 'string' ? Date.parse(record.expiresAt) : NaN;
  // Fail closed for malformed/extended records; no client/profile aliases.
  if (!Number.isFinite(grantedMs) || !Number.isFinite(expiryMs)
    || expiryMs - grantedMs !== DRIVER_COMMISSION_WAIVER_DURATION_MS
    || record.durationDays !== DRIVER_COMMISSION_WAIVER_DURATION_DAYS
    || typeof record.reason !== 'string' || typeof record.grantedBy !== 'string') return null;
  const revoked = Boolean(record.revokedAt) || record.status === 'revoked';
  const active = !revoked && nowMs >= grantedMs && nowMs < expiryMs;
  return {
    active,
    status: revoked ? 'revoked' : active ? 'active' : 'expired',
    durationDays: DRIVER_COMMISSION_WAIVER_DURATION_DAYS,
    grantedAt: new Date(grantedMs).toISOString(),
    expiresAt: new Date(expiryMs).toISOString(),
    remainingMs: active ? Math.max(0, expiryMs - nowMs) : 0,
    reason: record.reason,
    grantedBy: record.grantedBy,
    revokedAt: typeof record.revokedAt === 'string' ? record.revokedAt : null,
    revokedBy: typeof record.revokedBy === 'string' ? record.revokedBy : null,
  };
}

/** A fee holiday is not approval, account activation, or unblock authority. */
export function isCommissionWaiverEligibleDriver(profile: Record<string, any> | null | undefined): profile is Record<string, any> {
  const role = String(profile?.role || profile?.user_type || profile?.account_role || 'driver').toLowerCase();
  return isApprovedDriverProfile(profile)
    && role === 'driver'
    && String(profile.account_status || 'active').trim().toLowerCase() === 'active'
    && !['blocked', 'banned'].includes(String(profile.status || '').trim().toLowerCase())
    && profile.blocked !== true && profile.is_blocked !== true && profile.isBlocked !== true
    && profile.disabled !== true;
}

export async function readDriverCommissionWaiver(driverId: string): Promise<DriverCommissionWaiver | null> {
  return visibleDriverCommissionWaiver(await adminFirestore.get(DRIVER_COMMISSION_WAIVERS_COLLECTION, driverId));
}

/** Uncached on every entitlement/charge check. Never read profile waiver fields. */
export async function readEligibleDriverCommissionWaiver(driverId: string, knownProfile?: Record<string, any> | null): Promise<DriverCommissionWaiver | null> {
  const waiver = await readDriverCommissionWaiver(driverId);
  if (!waiver?.active) return null;
  const profile = knownProfile === undefined ? await driverProfileForUserId(driverId) : knownProfile;
  const current = visibleDriverCommissionWaiver(waiver);
  return isCommissionWaiverEligibleDriver(profile) && current?.active ? current : null;
}

export function driverCommissionWaiverFeeStatus(waiver: DriverCommissionWaiver) {
  return {
    isPaid: true,
    status: 'paid' as const, // Installed mobile compatibility; this is NOT a payment.
    waived: true,
    adminCommissionWaiverGranted: true,
    confirmedPaidAt: null,
    accessExpiresAt: waiver.expiresAt,
    remainingMs: waiver.remainingMs,
    validityLabel: 'Driver commission waived by an administrator for 30 days; no payment collected.',
    driverCommissionWaiver: waiver,
  };
}

export function driverCommissionWaiverChargeResponse(waiver: DriverCommissionWaiver) {
  return {
    ...driverCommissionWaiverFeeStatus(waiver),
    success: true,
    amount: 0,
    transactionId: null,
    clientReference: null,
    commissionRecord: null,
    message: 'Your administrator-granted commission waiver is active. No payment was initiated.',
  };
}

/** Atomic grant/revoke + append-only audit, including eligibility on every retry. */
export async function changeDriverCommissionWaiver(driverId: string, actor: string, body: unknown) {
  const parsed = driverCommissionWaiverInput.safeParse(body);
  if (!parsed.success) throw new DriverCommissionWaiverError(400, 'INVALID_COMMISSION_WAIVER_INPUT', 'Use only enabled:boolean and an optional reason (3–500 characters); a grant requires a reason.');
  const input = parsed.data;
  const db = getAdminDb();
  const ref = db.collection(DRIVER_COMMISSION_WAIVERS_COLLECTION).doc(driverId);
  const eventRef = db.collection('account_lifecycle_events').doc();
  return db.runTransaction(async (transaction) => {
    const authority = await readDriverProfileAuthority(driverId, transaction, db);
    const snapshot = await transaction.get(ref);
    const profile = authority.profile;
    if (!profile) throw new DriverCommissionWaiverError(404, 'DRIVER_NOT_FOUND', 'Driver account was not found.');
    const role = String(profile.role || profile.user_type || profile.account_role || 'driver').toLowerCase();
    if (role !== 'driver') throw new DriverCommissionWaiverError(403, 'DRIVER_REQUIRED', 'A Driver account is required.');
    const nowMs = Date.now();
    const timestamp = new Date(nowMs).toISOString();
    const current = visibleDriverCommissionWaiver(snapshot.exists ? snapshot.data() : null, nowMs);
    if (input.enabled) {
      if (!isCommissionWaiverEligibleDriver(profile)) throw new DriverCommissionWaiverError(403, 'DRIVER_INELIGIBLE', 'The Driver must be manually approved, active and unblocked.');
      if (current?.active) throw new DriverCommissionWaiverError(409, 'COMMISSION_WAIVER_ALREADY_ACTIVE', 'The current commission waiver is still active. It has not been extended.');
      // The charge reservation reads this waiver doc; this query reads its
      // ledger reservation. Concurrent grant/charge commits therefore conflict
      // and retry. Never cancel, rewrite or call a provider on behalf of admin.
      // A provably stale request outside the existing 48-hour window must not
      // block a waiver forever. Uncertain timestamps still fail closed.
      const fees = await transaction.get(db.collection(ADMIN_COLLECTIONS.DAILY_COMMISSION).where('driver_id', '==', driverId));
      if (fees.docs.some((doc) => {
        const record = doc.data();
        return commissionLedgerStatus(record.status) === 'processing' && !isStaleDriverPlatformFeePayment(record, nowMs);
      })) {
        throw new DriverCommissionWaiverError(409, 'COMMISSION_PAYMENT_IN_PROGRESS', 'A commission payment is still processing. Resolve it before granting a waiver.');
      }
    } else if (!current || current.status === 'revoked') {
      return { profile, waiver: current, changed: false };
    }
    const record = input.enabled ? {
      durationDays: DRIVER_COMMISSION_WAIVER_DURATION_DAYS,
      status: 'active',
      grantedAt: timestamp,
      expiresAt: new Date(nowMs + DRIVER_COMMISSION_WAIVER_DURATION_MS).toISOString(),
      reason: input.reason!,
      grantedBy: actor,
      revokedAt: null,
      revokedBy: null,
    } : { ...snapshot.data(), status: 'revoked', revokedAt: timestamp, revokedBy: actor };
    transaction.set(ref, record);
    transaction.set(eventRef, {
      user_id: driverId,
      account_role: 'driver',
      action: input.enabled ? 'driver_commission_waiver_granted' : 'driver_commission_waiver_revoked',
      actor_type: 'administrator',
      actor_id: actor,
      commission_waiver_duration_days: DRIVER_COMMISSION_WAIVER_DURATION_DAYS,
      commission_waiver_granted_at: record.grantedAt,
      commission_waiver_expires_at: record.expiresAt,
      commission_waiver_reason: input.reason || record.reason,
      created_date: timestamp,
      updated_date: timestamp,
    });
    return { profile, waiver: visibleDriverCommissionWaiver(record, nowMs), changed: true };
  });
}

/**
 * Recheck only the new holiday at online/Accept/offer-lease commit boundaries.
 * Accounts without this record keep the existing lifecycle and fee behavior.
 * A revoked/expired holiday must fall back to a real 24h payment or unchanged
 * same-day/environment bypass, never to a cached holiday entitlement.
 */
export async function assertDriverCommissionWaiverFeeGateInTransaction(transaction: Transaction, driverId: string, profile: Record<string, any> | null) {
  const db = getAdminDb();
  const snapshot = await transaction.get(db.collection(DRIVER_COMMISSION_WAIVERS_COLLECTION).doc(driverId));
  if (!snapshot.exists) return;
  if (!isCommissionWaiverEligibleDriver(profile)) throw new Error('The Driver must be approved, active and unblocked.');
  if (visibleDriverCommissionWaiver(snapshot.data())?.active) return;
  const environmentBypass = process.env.DRIVER_PLATFORM_FEE_GATE_ENABLED === 'false'
    || String(process.env.DRIVER_FEE_TEST_BYPASS_DRIVER_IDS || '').split(',').map((uid) => uid.trim()).includes(driverId);
  if (environmentBypass || isDriverFeeBypassActive(profile, new Date().toISOString().slice(0, 10))) return;
  const globalSnapshot = await transaction.get(db.collection(PLATFORM_SETTINGS_COLLECTION).doc(GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT));
  if (isGlobalDriverFeeBypassActive(globalSnapshot.data(), new Date().toISOString().slice(0, 10))) return;
  // An unordered limit could discard the latest valid payment for long-lived
  // accounts. Keep the same full Driver ledger authority used by the grant.
  const fees = await transaction.get(db.collection(ADMIN_COLLECTIONS.DAILY_COMMISSION).where('driver_id', '==', driverId));
  if (currentDriverPlatformFeeAccess(fees.docs.map((doc) => ({ id: doc.id, ...doc.data() }))).isPaid) return;
  throw new Error('Pay the Driver platform fee before going online or accepting a ride. Your commission waiver is no longer active.');
}
