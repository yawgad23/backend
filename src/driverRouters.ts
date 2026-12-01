import { z } from 'zod';
import { driverProcedure, router } from './trpc';
import { adminFirestore, ADMIN_COLLECTIONS, getAdminAuth, getAdminDb } from './firebaseAdmin';
import { sendTripReceiptEmail } from './email';
import { getDailyPlatformFee } from './platformFee';
import { canCancelRideBeforeTrip, canCompleteTrip, canStartTrip, cancelledRideNoChargePatch, getCappedCompatibilityDistanceKm, getMeteredFareBreakdown, getMeteredTripFare, getQuotedRideFare, getTripChargeTotal, getTripDurationMinutes, getWaitingCharge } from './fareAuthority';
import { advanceTripMeter, initializeTripMeter } from './tripMeter';
import { sendDriverLocationLiveActivityUpdates, sendRideLiveActivityUpdate } from './liveActivities';
import { refreshDriverActiveRideRoutes } from './liveRouteMetrics';
import { completeActiveTripStop, reviewTripRouteChange } from './tripRouteChange';
import { completedRidesForPeriod, earningsPeriodComparison, earningsTrend, numericRideFare, numericTip, paidFeesForPeriod, rollingEarningsTrend } from './driverEarnings';
import { disabledDriverPayoutSummary, directDriverCollectionTotal, rejectDriverPayoutRequest } from './driverCashCollectionPolicy';
import { driverProfileInTransaction, isOnlineWithFreshLocation, mapSafeDriverPresenceMetadata, profilePresencePatch } from './driverPresence';
import { isDriverFeeBypassActive } from './driverFeeBypass';
import {
  GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT,
  isGlobalDriverFeeBypassActive,
  PLATFORM_SETTINGS_COLLECTION,
} from './driverFeeGlobalBypass';
import { sendDriverRideOfferPush } from './driverOfferPush';
import { assignmentReleaseRedispatchPatch } from './rideRedispatch';
import { legacyBookedStopsPatch } from './legacyTripStops';
import {
  approvalRequiredError,
  driverProfileForUserId,
  isApprovedDriverProfile,
} from './driverApproval';
import { expiredRideSearchPatch, isRideSearchExpired } from './rideSearchExpiry';
import { authorizeDriverRiderRating, riderRatingSummary } from './driverRiderRatings';
import { driverOfferView } from './driverDeliveryOffer';
import { driverCanReviewOffer, driverOfferExpiresAt } from './rideOfferLifecycle';
import { canPersistDriverTripMeter } from './driverTripLifecycle';
import {
  currentDriverPlatformFeeAccess,
  liveDriverPlatformFeePayment,
} from './commissionLedger';
import { assertDriverCommissionWaiverFeeGateInTransaction, driverCommissionWaiverFeeStatus, eligibleDriverCommissionWaiver, isCommissionWaiverEligibleDriver, readDriverCommissionWaivers, readEligibleDriverCommissionWaiver } from './driverCommissionWaiver';

const now = () => new Date().toISOString();
const dateKey = () => now().slice(0, 10);
const driverIdInput = z.object({ driverId: z.string().min(1) });
const OFFER_PRESENTATION_CACHE_MS = 60_000;
const DRIVER_FEE_CACHE_MS = 60_000;
const riderReputationCache = new Map<string, { value: { rating: number | null; ratingCount: number }; expiresAt: number }>();
const currentDriverFeeCache = new Map<string, number>();

async function profile(driverId: string) {
  return driverProfileForUserId(driverId);
}

async function rideFor(driverId: string, rideId: string) {
  const ride = await adminFirestore.get(ADMIN_COLLECTIONS.RIDES, rideId);
  if (!ride) throw new Error('Ride not found.');
  if (ride.driver_id !== driverId) throw new Error('This ride is not assigned to this driver.');
  return ride;
}

/** A lifecycle tap may advance an existing assignment, never create one. */
async function updateAssignedDriverRide(
  driverId: string,
  rideId: string,
  allowedStatuses: string[],
  buildPatch: (ride: Record<string, any>) => Record<string, any>,
  requireApproval = false,
): Promise<Record<string, any>> {
  const db = getAdminDb();
  const ref = db.collection(ADMIN_COLLECTIONS.RIDES).doc(rideId);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new Error('Ride not found.');
    const ride = { id: snapshot.id, ...snapshot.data() } as Record<string, any>;
    if (ride.driver_id !== driverId
      || !allowedStatuses.includes(String(ride.status || '').trim().toLowerCase())) {
      throw new Error('This ride is no longer eligible for that Driver action.');
    }
    if (requireApproval) {
      const currentProfile = await driverProfileInTransaction(transaction, driverId);
      if (!isApprovedDriverProfile(currentProfile)) throw approvalRequiredError();
    }
    const patch = { ...buildPatch(ride), updated_date: now() };
    transaction.update(ref, patch);
    return { ...ride, ...patch };
  });
}

/** Only the self-photo and historical avatar fields belong in the Rider card. */
function riderDriverPhotoUrl(driverProfile: Record<string, any>): string {
  for (const candidate of [driverProfile.profile_photo_url, driverProfile.avatar_url, driverProfile.photo_url]) {
    if (typeof candidate !== 'string' || candidate.length > 4_000) continue;
    const value = candidate.trim();
    try {
      const url = new URL(value);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return value;
    } catch {
      // A missing/invalid photo must not prevent an otherwise legitimate ride.
    }
  }
  return '';
}

/** Application reads and targeted ride assignment share one commit boundary. */
async function claimApprovedDriverOffer(rideId: string, driverId: string, data: Record<string, any>) {
  const db = getAdminDb();
  const ref = db.collection(ADMIN_COLLECTIONS.RIDES).doc(rideId);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new Error('Ride not found.');
    const ride = { id: snapshot.id, ...snapshot.data() } as Record<string, any>;
    if (ride.status !== 'searching' || ride.driver_id) throw new Error('This ride has already been accepted by another driver.');
    if (isRideSearchExpired(ride)) {
      const patch = expiredRideSearchPatch();
      transaction.update(ref, patch);
      return { ...ride, ...patch };
    }
    const currentProfile = await driverProfileInTransaction(transaction, driverId);
    if (!isApprovedDriverProfile(currentProfile)) throw approvalRequiredError();
    if (!isOnline(currentProfile)) throw new Error('Go online in the Driver app before accepting a ride.');
    if (!driverCanServeRideCategory(currentProfile, ride.category)) throw new Error('This ride category is not available to this Driver.');
    if (!driverCanReviewOffer(ride, driverId)) throw new Error('This ride offer is no longer available to you.');
    if (data.queued_after_ride_id) {
      const currentSnapshot = await transaction.get(db.collection(ADMIN_COLLECTIONS.RIDES).doc(data.queued_after_ride_id));
      const currentRide = currentSnapshot.exists ? currentSnapshot.data()! : null;
      if (currentRide?.driver_id !== driverId || currentRide.status !== 'in_progress') {
        throw new Error('A next ride can only be queued while the assigned current trip is in progress.');
      }
    }
    await assertDriverCommissionWaiverFeeGateInTransaction(transaction, driverId, currentProfile);
    const patch = {
      ...data,
      // Use the approved application read inside this transaction (and every
      // retry), not a stale avatar read before assignment. Never spread the
      // application profile: its identity documents remain private.
      driver: { ...data.driver, photo_url: riderDriverPhotoUrl(currentProfile) },
      driver_id: driverId,
      offered_driver_id: null,
      driver_offer_status: 'accepted',
      driver_offer_expires_at: null,
      driver_offer_retry_at: null,
      updated_date: now(),
    };
    transaction.update(ref, patch);
    return { ...ride, ...patch };
  });
}

/** Return only the Rider reputation fields that are relevant to a Driver offer. */
async function riderReputation(riderId: unknown) {
  const uid = String(riderId || '').trim();
  if (!uid) return { rating: null, ratingCount: 0 };
  const cached = riderReputationCache.get(uid);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const directProfile = await adminFirestore.get(ADMIN_COLLECTIONS.RIDER_PROFILES, uid);
  const profileByUserId = directProfile
    ? null
    : (await adminFirestore.list(ADMIN_COLLECTIONS.RIDER_PROFILES, { user_id: uid }, null, 'desc', 1))[0];
  const profileData = directProfile || profileByUserId;
  const rating = Number(profileData?.rating);
  const ratingCount = Math.max(0, Math.floor(Number(profileData?.rating_count) || 0));
  const value = {
    rating: Number.isFinite(rating) && rating >= 1 && rating <= 5 && ratingCount > 0 ? rating : null,
    ratingCount,
  };
  riderReputationCache.set(uid, { value, expiresAt: Date.now() + OFFER_PRESENTATION_CACHE_MS });
  return value;
}

function withRide(ride: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  return { ...ride, ...patch, updated_date: now() };
}

/** A late decline is terminal after the offer has expired or been handed off. */
export function isTerminalDriverOfferDeclineError(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message || error || '').toLowerCase();
  return /no longer available to decline|offer is no longer available to you/.test(message);
}

function publishLiveActivity(ride: Record<string, any>, force = false) {
  // The ride write is authoritative and already delivered through Firestore.
  // ActivityKit is a supplementary presentation: never hold a Driver action
  // while an external push or road-ETA request waits for a response.
  void sendRideLiveActivityUpdate(ride, { force }).catch((error) => {
    console.error('[LiveActivity] Ride state push failed:', error);
  });
}

async function currentSearchingRides() {
  try {
    // This is backed by the `rides(status ASC, created_at DESC)` composite
    // index. Keep a bounded legacy fallback while a freshly deployed index is
    // building rather than making offer discovery unavailable.
    return await adminFirestore.list(
      ADMIN_COLLECTIONS.RIDES,
      { status: 'searching' },
      'created_at',
      'desc',
      80,
    );
  } catch (error) {
    console.warn('[DriverOffers] Indexed searching-ride query unavailable; using bounded compatibility scan.', error);
    return adminFirestore.list(ADMIN_COLLECTIONS.RIDES, {}, 'created_at', 'desc', 40);
  }
}

/** Recover one matching request for this waived caller; never dispatch for other Drivers. */
async function recoverWaivedDriverOffer(driverId: string, driverProfile: Record<string, any>) {
  if (!(await readEligibleDriverCommissionWaiver(driverId, driverProfile))) return;
  const presence = await adminFirestore.get('driver_presence', driverId);
  if (!isOnlineWithFreshLocation(presence)) return;
  // Dispatch already imports this router's category/fee helpers. Load it only
  // at request time so the API entrypoint does not create an ESM init cycle.
  const { dispatchNextDriverRideOffer, isWaivedDriverOfferRecoveryDue } = await import('./driverOfferDispatch');
  const { driverOfferRecipients } = await import('./driverOfferPush');
  const rides = await currentSearchingRides();
  const matching = rides.find((ride) => isWaivedDriverOfferRecoveryDue(ride)
    && driverOfferRecipients(ride, [{ ...driverProfile, id: driverId, user_id: driverId }]).includes(driverId)
    && driverOfferRecipients(ride, [{ ...presence, id: driverId, user_id: driverId }]).includes(driverId));
  if (matching) return dispatchNextDriverRideOffer(String(matching.id), { waiverRecoveryDriverId: driverId });
}

export function receiptEmail(value: unknown) {
  const email = String(value || '').trim().toLowerCase();
  // Phone-auth-only Firebase accounts can have an internal placeholder email.
  // It is valid syntactically but cannot receive a Rider's receipt.
  if (email.endsWith('@hy3n.local')) return '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

export type ReceiptDeliveryState = 'ready' | 'sending' | 'sent';

/** A pure state reader used by receipt idempotency coverage. */
export function receiptDeliveryState(ride: Record<string, any>, currentTime = Date.now()): ReceiptDeliveryState {
  if (ride.receipt_email_sent === true || ride.receipt_email_delivery_status === 'sent') return 'sent';
  const startedAt = new Date(String(ride.receipt_email_delivery_started_at || '')).getTime();
  const hasFreshDeliveryLock = ride.receipt_email_delivery_status === 'sending'
    && Number.isFinite(startedAt)
    && currentTime - startedAt >= 0
    && currentTime - startedAt < 15 * 60 * 1000;
  return hasFreshDeliveryLock ? 'sending' : 'ready';
}

/**
 * A ride keeps the recipient email at booking time, but older phone-authored
 * rides can predate that field. Resolve the Rider's own profile only on the
 * trusted backend so a completion still receives its automatic receipt.
 */
async function receiptEmailForRide(ride: Record<string, any>) {
  const recordedEmail = receiptEmail(ride.rider_email || ride.riderEmail);
  if (recordedEmail) return recordedEmail;

  const riderId = String(ride.rider_id || ride.riderId || '').trim();
  if (!riderId) return '';
  try {
    const uidProfile = await adminFirestore.get(ADMIN_COLLECTIONS.RIDER_PROFILES, riderId);
    const directProfileEmail = receiptEmail(uidProfile?.email);
    if (directProfileEmail) return directProfileEmail;

    const profiles = await adminFirestore.list(ADMIN_COLLECTIONS.RIDER_PROFILES, { user_id: riderId }, null, 'desc', 5);
    const profileEmail = receiptEmail(profiles.find((profile: any) => receiptEmail(profile.email))?.email);
    if (profileEmail) return profileEmail;
  } catch (error) {
    console.warn('[ReceiptEmail] Could not resolve Rider profile email:', error);
  }

  // The mobile app's Firebase account is the last trusted source. This covers
  // valid email-authenticated Riders whose legacy ride/profile documents do
  // not yet contain `rider_email`.
  try {
    return receiptEmail((await getAdminAuth().getUser(riderId)).email);
  } catch (error) {
    console.warn('[ReceiptEmail] Could not resolve Firebase auth email:', error);
    return '';
  }
}

function receiptPayloadForRide(ride: Record<string, any>, rideId: string, riderEmail: string) {
  const pickup = typeof ride.pickup === 'string' ? ride.pickup : ride.pickup?.name || ride.pickup_address || 'Pickup location';
  const destination = typeof ride.destination === 'string' ? ride.destination : ride.destination?.name || ride.destination_address || 'Destination';
  const distance = Number(ride.actual_distance_km ?? ride.distance_km ?? ride.distance);
  const duration = Number(ride.actual_duration_minutes ?? ride.duration_minutes ?? ride.duration);
  return {
    riderEmail,
    riderName: ride.rider_name || ride.riderName || 'HY3N Rider',
    driverName: ride.driver_name || ride.driverName || 'Driver',
    driverVehicle: ride.driver_vehicle || ride.driverVehicle || 'HY3N vehicle',
    driverPlate: ride.driver_plate || ride.driverPlate || 'Not available',
    pickup,
    destination,
    fare: Number(ride.final_fare ?? ride.fare ?? 0),
    paymentMethod: ride.payment_display_name || ride.payment_method || ride.payment || 'Cash',
    distance: Number.isFinite(distance) ? distance : undefined,
    duration: Number.isFinite(duration) ? duration : undefined,
    category: ride.category,
    tripId: rideId,
    completedAt: ride.completed_at || now(),
  };
}

/**
 * Send one receipt per completed ride. Driver completion and older Rider
 * clients share the same Firestore lock so they cannot race to SMTP.
 */
export async function sendCompletedRideReceipt(rideId: string, suppliedRide?: Record<string, any>) {
  const ride = suppliedRide || await adminFirestore.get(ADMIN_COLLECTIONS.RIDES, rideId);
  if (!ride) throw new Error('Ride not found.');
  if (ride.status !== 'completed') throw new Error('A receipt can only be sent after the trip is completed.');

  const riderEmail = await receiptEmailForRide(ride);
  if (!riderEmail) {
    await adminFirestore.update(ADMIN_COLLECTIONS.RIDES, rideId, {
      receipt_email_last_status: 'missing_recipient_email',
      receipt_email_last_attempt_at: now(),
    });
    return { sent: false, alreadySent: false, pending: false, missingRecipient: true };
  }

  const claim = await adminFirestore.claimReceiptEmailDelivery(rideId, riderEmail);
  if (!claim.claimed) {
    return {
      sent: claim.state === 'sent',
      alreadySent: claim.state === 'sent',
      pending: claim.state === 'sending',
      missingRecipient: false,
    };
  }

  const sent = await sendTripReceiptEmail(receiptPayloadForRide(ride, rideId, riderEmail));
  await adminFirestore.finishReceiptEmailDelivery(rideId, riderEmail, sent);
  return { sent, alreadySent: false, pending: false, missingRecipient: false };
}

/**
 * Store an append-only operational event for support and safety review. The
 * ride document remains the source of truth for the current state; this log
 * answers how it reached that state without duplicating rider contact data.
 */
function recordRideEvent(input: {
  rideId: string;
  type: string;
  actorId?: string;
  actorRole: 'driver' | 'rider' | 'system';
  status?: string;
  metadata?: Record<string, unknown>;
}) {
  void adminFirestore.create(ADMIN_COLLECTIONS.RIDE_EVENTS, {
      ride_id: input.rideId,
      event_type: input.type,
      actor_id: input.actorId || null,
      actor_role: input.actorRole,
      ride_status: input.status || null,
      metadata: input.metadata || {},
      created_at: now(),
    }).catch((error) => {
    // Event logging must not block a legitimate rider or Driver state change.
    console.error('[RideEvents] Unable to record event:', error);
  });
}

/**
 * Rating aggregates are presentation data. The one-time rating write is
 * committed first; this slower legacy-compatible scan must never keep a
 * Driver waiting on the Submit button after that authoritative commit.
 */
async function refreshRiderRatingAggregate(riderId: string, ratedAt: string) {
  // A Firestore `where(rider_id) + orderBy(completed_at)` query requires a
  // composite index. Ordering is irrelevant to an average, so read the
  // Rider's completed rides without an order and calculate locally. This
  // keeps the refresh compatible with existing production data.
  const riderRides = await adminFirestore.list(ADMIN_COLLECTIONS.RIDES, { rider_id: riderId }, null, 'desc', 500);
  const summary = riderRatingSummary(riderRides);
  const riderProfiles = await adminFirestore.list(ADMIN_COLLECTIONS.RIDER_PROFILES, { user_id: riderId }, null, 'desc', 5);
  const riderProfile = riderProfiles[0] || await adminFirestore.get(ADMIN_COLLECTIONS.RIDER_PROFILES, riderId);
  if (riderProfile && summary.count) {
    await adminFirestore.update(
      ADMIN_COLLECTIONS.RIDER_PROFILES,
      riderProfile.id,
      { rating: summary.average, rating_count: summary.count, rating_updated_at: ratedAt },
    );
  }
}

function isOnline(profileData: Record<string, any> | null) {
  return isOnlineWithFreshLocation(profileData);
}

/** Keep the legacy approved profile and UID presence document in agreement. */
async function setDriverProfilePresence(driverId: string, patch: Record<string, any>, requireApproval = false) {
  const db = getAdminDb();
  return db.runTransaction(async (transaction) => {
    const canonical = await driverProfileInTransaction(transaction, driverId);
    if ((requireApproval || patch.is_online === true || patch.availability_status === 'online')
      && !isApprovedDriverProfile(canonical)) throw approvalRequiredError();
    if (patch.is_online === true || patch.availability_status === 'online') {
      await assertDriverCommissionWaiverFeeGateInTransaction(transaction, driverId, canonical);
    }
    const safePatch = isApprovedDriverProfile(canonical)
      ? patch
      : { ...patch, ...profilePresencePatch('offline') };
    const documentIds = new Set([driverId, ...(canonical?.id ? [String(canonical.id)] : [])]);
    // Map/GPS projection remains minimal; never publish private application data.
    const presencePatch = {
      user_id: driverId,
      service_type: canonical?.service_type || canonical?.serviceType || 'car',
      vehicle_type: canonical?.vehicle_type || canonical?.vehicleType || 'car',
      vehicle_make: canonical?.vehicle_make || canonical?.vehicleMake || '',
      vehicle_model: canonical?.vehicle_model || canonical?.vehicleModel || '',
      vehicle_color: canonical?.vehicle_color || canonical?.vehicle_colour || '',
      vehicle_colour: canonical?.vehicle_colour || canonical?.vehicle_color || '',
      vehicle_colour_hex: canonical?.vehicle_colour_hex || '',
      license_plate: canonical?.license_plate || canonical?.vehicle_plate || '',
      vehicle_plate: canonical?.vehicle_plate || canonical?.license_plate || '',
      rating: Number(canonical?.rating || 0),
      ...mapSafeDriverPresenceMetadata(canonical),
      ...safePatch,
      updated_date: now(),
    };
    for (const id of documentIds) {
      transaction.set(db.collection(ADMIN_COLLECTIONS.DRIVER_PROFILES).doc(id),
        { user_id: driverId, ...safePatch, updated_date: now() }, { merge: true });
    }
    transaction.set(db.collection('driver_presence').doc(driverId), presencePatch, { merge: true });
    return String(safePatch.availability_status || canonical?.availability_status || 'offline');
  });
}

function hasDriverFeeTestBypass(driverId: string) {
  return String(process.env.DRIVER_FEE_TEST_BYPASS_DRIVER_IDS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .includes(driverId);
}

/** True only when the Driver has a confirmed fee or a current auditable admin waiver. */
export function canPassDriverPlatformFeeGate(
  driverProfile: Record<string, any> | null | undefined,
  hasConfirmedFee: boolean,
  date = dateKey(),
  globalFeeBypass?: Record<string, any> | null,
) {
  return hasConfirmedFee
    || isDriverFeeBypassActive(driverProfile, date)
    || isGlobalDriverFeeBypassActive(globalFeeBypass, date);
}

export async function hasCurrentPlatformFee(driverId: string, knownProfile?: Record<string, any> | null) {
  // Never cache holiday entitlement; revocation and exact expiry are immediate.
  const { personal, global } = await readDriverCommissionWaivers(driverId);
  if (personal || global) {
    const currentProfile = knownProfile === undefined ? await profile(driverId) : knownProfile;
    if (!isCommissionWaiverEligibleDriver(currentProfile)) return false;
    if (eligibleDriverCommissionWaiver(personal, global, currentProfile)) return true;
  }
  // Keep the offer listener aligned with the app's payment gate. When a test
  // environment explicitly disables the gate, offers are still allowed; in
  // production, a paid commission remains valid for 24 hours.
  if (process.env.DRIVER_PLATFORM_FEE_GATE_ENABLED === 'false') return true;
  if (hasDriverFeeTestBypass(driverId)) return true;

  // Read the all-Driver pass before the short-lived per-Driver cache so an
  // administrator can remove a global emergency pass without waiting for a
  // cache timeout. The pass is same-day only and does not mark any fee paid.
  const today = dateKey();
  const globalFeeBypass = await adminFirestore.get(
    PLATFORM_SETTINGS_COLLECTION,
    GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT,
  );
  if (isGlobalDriverFeeBypassActive(globalFeeBypass, today)) return true;

  const driverProfile = knownProfile ?? await profile(driverId);
  // A date-bound administrator waiver is intentionally checked before any
  // cache, so a revocation takes effect on the next offer lookup.
  if (canPassDriverPlatformFeeGate(driverProfile, false, today, globalFeeBypass)) {
    return true;
  }
  const cacheUntil = currentDriverFeeCache.get(driverId) || 0;
  if (cacheUntil > Date.now()) return true;
  const records = await adminFirestore.list(
    ADMIN_COLLECTIONS.DAILY_COMMISSION,
    { driver_id: driverId },
    null,
    'desc',
    100,
  );
  const access = currentDriverPlatformFeeAccess(records);
  const allowed = canPassDriverPlatformFeeGate(driverProfile, access.isPaid, today, globalFeeBypass);
  if (allowed) {
    const nowMs = Date.now();
    const paymentExpiry = access.accessExpiresAt ? Date.parse(access.accessExpiresAt) : Number.NaN;
    currentDriverFeeCache.set(
      driverId,
      Number.isFinite(paymentExpiry) ? Math.min(nowMs + DRIVER_FEE_CACHE_MS, paymentExpiry) : nowMs + DRIVER_FEE_CACHE_MS,
    );
  }
  else currentDriverFeeCache.delete(driverId);
  return allowed;
}

const CATEGORY_ALIASES: Record<string, string> = {
  economy: 'standard',
  premium: 'comfort',
  delivery: 'express_delivery',
};

export function driverRideCategories(profileData: Record<string, any>) {
  const configured = Array.isArray(profileData.ride_categories)
    ? profileData.ride_categories
    : Array.isArray(profileData.accepted_categories)
      ? profileData.accepted_categories
      : [];
  const categories = configured
    .map((value: unknown) => CATEGORY_ALIASES[String(value).trim().toLowerCase()] || String(value).trim().toLowerCase())
    .filter(Boolean);
  if (categories.length > 0) return [...new Set(categories)];

  const serviceType = String(profileData.service_type || profileData.serviceType || '').toLowerCase();
  if (serviceType.includes('deliver')) return ['express_delivery'];
  if (serviceType.includes('okada') || serviceType.includes('moto')) return ['okada'];
  return ['standard'];
}

export function driverCanServeRideCategory(profileData: Record<string, any>, category: unknown) {
  const requested = CATEGORY_ALIASES[String(category || 'standard').trim().toLowerCase()]
    || String(category || 'standard').trim().toLowerCase();
  const categories = driverRideCategories(profileData);
  const serviceType = String(profileData.service_type || profileData.serviceType || '').toLowerCase();

  if (requested === 'okada') return serviceType.includes('okada') || serviceType.includes('moto') || categories.includes('okada');
  if (requested === 'express_delivery') return serviceType.includes('deliver') || categories.includes('express_delivery');
  if (serviceType.includes('okada') || serviceType.includes('moto') || serviceType.includes('deliver')) return false;
  // Car Delivery requires an explicit opt-in by the Car Driver. Executive is
  // retired and must not silently grant eligibility for new bookings.
  if (requested === 'car_delivery') return categories.includes('car_delivery');

  // Kantanka vehicles can receive Comfort requests. Comfort-only vehicles can
  // never receive Kantanka requests; every other car category stays exact.
  if (requested === 'comfort') return categories.includes('comfort') || categories.includes('kantanka');
  return categories.includes(requested);
}

function hasCategory(profileData: Record<string, any>, category: unknown) {
  return driverCanServeRideCategory(profileData, category);
}

function locationOf(profileData: Record<string, any>) {
  const value = profileData.current_location || profileData.location || {};
  const lat = Number(value.latitude ?? value.lat ?? profileData.latitude);
  const lng = Number(value.longitude ?? value.lng ?? profileData.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

function pickupDistanceKm(ride: Record<string, any>, driverLocation: { lat: number; lng: number } | null) {
  const pickup = ride.pickup || {};
  const lat = Number(pickup.lat ?? pickup.latitude);
  const lng = Number(pickup.lng ?? pickup.longitude);
  if (!driverLocation || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const latKm = (driverLocation.lat - lat) * 111;
  const lngKm = (driverLocation.lng - lng) * 111 * Math.cos(lat * Math.PI / 180);
  return Math.hypot(latKm, lngKm);
}

/** Only a matched MoMo ride receives a Driver's valid local payment number. */
function directMomoNumber(value: unknown): string | null {
  const digits = String(value || '').replace(/\D/g, '');
  const localNumber = digits.startsWith('233') ? `0${digits.slice(3)}` : digits;
  return /^0\d{9}$/.test(localNumber) ? localNumber : null;
}

export const driverOperations = router({
  getPreferences: driverProcedure(driverIdInput).query(async ({ input }) => {
    const p = await profile(input.driverId);
    const preferences = p?.preferences || p?.driver_preferences || {};
    const destination = preferences.destination || p?.destination_filter || null;
    return { preferences: {
      rideCategories: preferences.rideCategories || p?.ride_categories || ['standard'],
      pickupRadiusKm: preferences.pickupRadiusKm || p?.pickup_radius_km || 10,
      autoAccept: Boolean(preferences.autoAccept ?? p?.auto_accept),
      longTripsOnly: Boolean(preferences.longTripsOnly ?? p?.long_trips_only),
      preferHighRated: Boolean(preferences.preferHighRated ?? p?.prefer_high_rated),
      destination,
      destinationUsesRemaining: Number(preferences.destinationUsesRemaining ?? 2),
    }};
  }),
  savePreferences: driverProcedure(z.object({ driverId: z.string().min(1), rideCategories: z.array(z.string()).min(1), pickupRadiusKm: z.number().min(1).max(100), autoAccept: z.boolean(), destination: z.object({ label: z.string().min(1), latitude: z.number(), longitude: z.number() }).optional() })).mutation(async ({ input }) => {
    const p = await profile(input.driverId);
    const previous = p?.preferences || p?.driver_preferences || {};
    let uses = Number(previous.destinationUsesRemaining ?? 2);
    const old = previous.destination;
    if (input.destination && (!old || old.label !== input.destination.label || old.latitude !== input.destination.latitude || old.longitude !== input.destination.longitude)) uses = Math.max(0, uses - 1);
    const preferences = { ...previous, rideCategories: input.rideCategories, pickupRadiusKm: input.pickupRadiusKm, autoAccept: input.autoAccept, destination: input.destination || null, destinationUsesRemaining: uses };
    await setDriverProfilePresence(input.driverId, { driver_preferences: preferences, ride_categories: input.rideCategories, pickup_radius_km: input.pickupRadiusKm, auto_accept: input.autoAccept });
    return { preferences, destinationUsesRemaining: uses };
  }),
  clearDestinationFilter: driverProcedure(driverIdInput).mutation(async ({ input }) => {
    const p = await profile(input.driverId);
    const preferences = { ...(p?.driver_preferences || {}), destination: null };
    await adminFirestore.set(ADMIN_COLLECTIONS.DRIVER_PROFILES, input.driverId, { driver_preferences: preferences, destination_filter: null });
    return { success: true, preferences };
  }),
  setAvailability: driverProcedure(z.object({ driverId: z.string().min(1), status: z.enum(['online', 'offline', 'busy']) })).mutation(async ({ input }) => {
    const driverProfile = await profile(input.driverId);
    if (input.status === 'online' && !isApprovedDriverProfile(driverProfile)) {
      throw approvalRequiredError();
    }
    const status = await setDriverProfilePresence(input.driverId, profilePresencePatch(input.status));
    return { success: true, status };
  }),
  updateLocation: driverProcedure(z.object({ driverId: z.string().min(1), latitude: z.number(), longitude: z.number(), heading: z.number().optional(), speedKmh: z.number().optional() })).mutation(async ({ input }) => {
    const driverProfile = await profile(input.driverId);
    if (!isApprovedDriverProfile(driverProfile)) throw approvalRequiredError();
    const location = { latitude: input.latitude, longitude: input.longitude, heading: input.heading ?? null, speedKmh: input.speedKmh ?? null, recorded_at: now() };
    const patch = { user_id: input.driverId, current_location: location, latitude: input.latitude, longitude: input.longitude, last_location_update: now() };
    // Keep every profile document for this UID in sync so an offline toggle on
    // the legacy approved profile cannot leave a stale UID marker visible.
    await setDriverProfilePresence(input.driverId, patch, true);
    void sendDriverLocationLiveActivityUpdates(input.driverId, { latitude: input.latitude, longitude: input.longitude }).catch((error) => {
      console.error('[LiveActivity] Foreground Driver location push failed:', error);
    });
    void refreshDriverActiveRideRoutes(input.driverId, {
      latitude: input.latitude,
      longitude: input.longitude,
    }).catch((error) => {
      console.error('[RoadRoute] Driver route refresh failed:', error);
    });
    return { success: true, location };
  }),
});

export const driverTrips = router({
  history: driverProcedure(driverIdInput).query(async ({ input }) => {
    // History is read through the backend rather than a direct mobile Firestore
    // query. This avoids a client-side rules/index failure being displayed as an
    // empty trip list, while still limiting results to the signed-in Driver ID.
    const rides = await adminFirestore.list(
      ADMIN_COLLECTIONS.RIDES,
      { driver_id: input.driverId },
      null,
      'desc',
      500,
    );
    return {
      rides: rides.sort((left, right) => {
        const rightDate = new Date(String(right.completed_at || right.trip_date || right.created_date || 0)).getTime();
        const leftDate = new Date(String(left.completed_at || left.trip_date || left.created_date || 0)).getTime();
        return rightDate - leftDate;
      }),
    };
  }),
  rateRider: driverProcedure(z.object({
    driverId: z.string().min(1),
    rideId: z.string().min(1),
    riderId: z.string().min(1),
    rating: z.number().int().min(1).max(5),
    feedback: z.string().max(2000).optional(),
    foundItem: z.string().max(2000).optional(),
    safetyReport: z.string().max(2000).optional(),
  })).mutation(async ({ input }) => {
    // Store exactly one Driver rating for a completed matched ride. A
    // transaction prevents repeated taps or retries from inflating the Rider
    // reputation count.
    const ratedAt = now();
    const rideRef = getAdminDb().collection(ADMIN_COLLECTIONS.RIDES).doc(input.rideId);
    await getAdminDb().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(rideRef);
      const ride = snapshot.exists ? { id: snapshot.id, ...snapshot.data() } as Record<string, unknown> : null;
      const decision = authorizeDriverRiderRating(ride, input.driverId, input.riderId);
      if (!decision.ok) throw Object.assign(new Error(decision.message), { ratingDecision: decision });
      transaction.update(rideRef, {
        driver_rating: input.rating,
        driver_feedback: input.feedback || '',
        driver_rated_at: ratedAt,
        updated_date: ratedAt,
      });
      });

    const warnings: string[] = [];
    void refreshRiderRatingAggregate(input.riderId, ratedAt).catch((error) => {
      // The ride record already has the Driver's rating. Do not delay the
      // acknowledgement or turn an optional aggregate refresh into a failed
      // submission; later ratings will recompute the same server aggregate.
      console.error('[Ratings] Rider average refresh failed after rating write:', error);
    });
    if (input.foundItem?.trim()) {
      try {
        await adminFirestore.create('found_items', { driver_id: input.driverId, ride_id: input.rideId, rider_id: input.riderId, description: input.foundItem.trim(), status: 'reported', reported_at: now() });
      } catch (error) {
        console.error('[Ratings] Found-item report failed after rating write:', error);
        warnings.push('found_item_not_recorded');
      }
    }
    if (input.safetyReport?.trim()) {
      try {
        await adminFirestore.create(ADMIN_COLLECTIONS.RIDE_REPORTS, { reporter_id: input.driverId, reporter_role: 'driver', ride_id: input.rideId, type: 'safety', description: input.safetyReport.trim(), status: 'open', created_at: now() });
      } catch (error) {
        console.error('[Ratings] Safety report failed after rating write:', error);
        warnings.push('safety_report_not_recorded');
      }
    }
    return { success: true, warnings };
  }),
  availableOffers: driverProcedure(driverIdInput).query(async ({ input }) => {
    const driverProfile = await profile(input.driverId);
    if (!isApprovedDriverProfile(driverProfile) || !isOnline(driverProfile)) return { offers: [] };
    if (!(await hasCurrentPlatformFee(input.driverId, driverProfile))) return { offers: [] };

    const preferences = driverProfile.driver_preferences || {};
    const radiusKm = Number(preferences.pickupRadiusKm ?? driverProfile.pickup_radius_km ?? 10);
    const driverLocation = locationOf(driverProfile);
    if (!driverLocation) return { offers: [] };

    // A Driver may review only a server-targeted offer. This direct equality
    // query deliberately avoids the former shared searching-ride scan, which
    // could expose the same request to several Drivers at once.
    let recentRides = await adminFirestore.list(
      ADMIN_COLLECTIONS.RIDES,
      { offered_driver_id: input.driverId },
      null,
      'desc',
      5,
    );
    // A visible Driver app polls every two seconds. Once its persisted offer
    // deadline is past, retire only that matching lease in a transaction. The
    // update trigger then dispatches the next Driver immediately; the schedule
    // handles the same condition when this phone is closed.
    const currentTime = Date.now();
    await Promise.all(recentRides
      .filter((ride) => {
        const expiresAt = driverOfferExpiresAt(ride);
        return expiresAt !== null && currentTime >= expiresAt;
      })
      .map((ride) => adminFirestore.expireTargetedSearchingRideOffer(String(ride.id), input.driverId)));
    if (!recentRides.some((ride) => ride.offered_driver_id === input.driverId
      && driverCanReviewOffer(ride, input.driverId))) {
      try {
        // Background functions may still have the old fee gate during an
        // API-only release. Only an active waived caller recovers one eligible
        // search; details still come exclusively from the targeted query.
        const recovered = await recoverWaivedDriverOffer(input.driverId, driverProfile);
        if (recovered?.dispatched) recentRides = await adminFirestore.list(
          ADMIN_COLLECTIONS.RIDES, { offered_driver_id: input.driverId }, null, 'desc', 5,
        );
      } catch (error) {
        console.error('[DriverOffers] Waived Driver polling recovery failed:', error);
      }
    }
    const nearbyOffers = recentRides
      .filter((ride) => ride.status === 'searching' && !ride.driver_id)
      .filter((ride) => !isRideSearchExpired(ride))
      .filter((ride) => driverCanReviewOffer(ride, input.driverId))
      .filter((ride) => !Array.isArray(ride.declined_by_driver_ids) || !ride.declined_by_driver_ids.includes(input.driverId))
      .filter((ride) => hasCategory(driverProfile, ride.category))
      .map((ride) => ({ ...ride, pickup_distance_km: pickupDistanceKm(ride, driverLocation) }))
      .filter((ride) => ride.pickup_distance_km !== null && ride.pickup_distance_km <= radiusKm)
      .sort((left, right) => Number(left.pickup_distance_km) - Number(right.pickup_distance_km))
      .slice(0, 5);
    const offers = await Promise.all(nearbyOffers.map(async (ride) => {
      const rideRecord = ride as Record<string, unknown>;
      const reputation = await riderReputation(rideRecord.rider_id || rideRecord.riderId);
      return driverOfferView({
        ...rideRecord,
        rider_rating: reputation.rating,
        rider_rating_count: reputation.ratingCount,
      });
    }));
    return { offers };
  }),
  activateQueued: driverProcedure(z.object({ driverId: z.string(), rideId: z.string(), completedRideId: z.string().optional() })).mutation(async ({ input }) => {
    const updated = await updateAssignedDriverRide(input.driverId, input.rideId, ['driver_queued'], (ride) => {
      if (input.completedRideId && ride.queued_after_ride_id !== input.completedRideId) {
        throw new Error('This queued ride belongs to another preceding trip.');
      }
      return { status: 'driver_arriving', queued_after_ride_id: null, activated_at: now() };
    }, true);
    await recordRideEvent({ rideId: input.rideId, type: 'queued_ride_activated', actorId: input.driverId, actorRole: 'driver', status: updated.status, metadata: { completed_ride_id: input.completedRideId || null } });
    return { success: true, ride: updated };
  }),
  respondToOffer: driverProcedure(z.object({ driverId: z.string(), rideId: z.string(), decision: z.enum(['accept', 'decline']), driverName: z.string().optional(), vehicle_make: z.string().optional(), vehicle_model: z.string().optional(), vehicle_plate: z.string().optional(), license_plate: z.string().optional(), vehicle_color: z.string().optional(), vehicle_colour: z.string().optional(), vehicle_colour_hex: z.string().optional(), vehicle_full_model: z.string().optional(), queueAfterRideId: z.string().optional() })).mutation(async ({ input }) => {
    const driverProfile = await profile(input.driverId);
    if (!isApprovedDriverProfile(driverProfile)) throw approvalRequiredError();
    if (!isOnline(driverProfile)) throw new Error('Go online in the Driver app before accepting a ride.');
    // A decline is settled solely by its atomic targeted-offer transaction.
    // Only an Accept needs the current platform-fee entitlement check.
    const hasFee = input.decision === 'accept'
      ? await hasCurrentPlatformFee(input.driverId, driverProfile)
      : true;
    if (!hasFee) {
      throw new Error('Pay today’s platform fee before accepting ride requests.');
    }
    if (input.decision === 'decline') {
      let updated: Record<string, any>;
      try {
        updated = await adminFirestore.declineTargetedSearchingRide(input.rideId, input.driverId);
      } catch (error) {
        // An old card can outlive a server handoff by one UI frame. The current
        // request was never changed by this Driver, so acknowledge this terminal
        // tap without exposing a misleading client failure.
        if (isTerminalDriverOfferDeclineError(error)) {
          return { success: true, decision: 'expired' as const };
        }
        throw error;
      }
      if ((updated as Record<string, any>).status === 'cancelled') {
        // The overall Rider search elapsed before this Driver's tap reached the
        // server. The transaction has already closed it safely, so this is a
        // normal terminal result rather than a false “failed to decline” UI.
        return { success: true, decision: 'expired' as const };
      }
      await recordRideEvent({ rideId: input.rideId, type: 'offer_declined', actorId: input.driverId, actorRole: 'driver', status: updated.status });
      return { success: true, decision: input.decision };
    }
    const ride = await adminFirestore.get(ADMIN_COLLECTIONS.RIDES, input.rideId);
    if (!ride) throw new Error('Ride not found.');
    if (ride.driver_id) throw new Error('This ride has already been accepted by another driver.');
    if (input.queueAfterRideId) {
      const currentRide = await rideFor(input.driverId, input.queueAfterRideId);
      if (currentRide.status !== 'in_progress') {
        throw new Error('A next ride can only be queued while the current trip is in progress.');
      }
      const alreadyQueued = await adminFirestore.list(
        ADMIN_COLLECTIONS.RIDES,
        { driver_id: input.driverId, status: 'driver_queued' },
        'accepted_at',
        'desc',
        2,
      );
      if (alreadyQueued.some((queued) => queued.id !== input.rideId)) {
        throw new Error('This driver already has a queued next ride.');
      }
    }
    const status = input.queueAfterRideId ? 'driver_queued' : 'driver_arriving';
    const vehicleMake = input.vehicle_make || driverProfile?.vehicle_make || '';
    const vehicleModel = input.vehicle_model || driverProfile?.vehicle_model || '';
    const vehiclePlate = input.vehicle_plate || input.license_plate || driverProfile?.vehicle_plate || driverProfile?.license_plate || '';
    const vehicleColour = input.vehicle_colour || input.vehicle_color || driverProfile?.vehicle_colour || driverProfile?.vehicle_color || '';
    const vehicleColourHex = input.vehicle_colour_hex || driverProfile?.vehicle_colour_hex || '';
    const acceptedAt = now();
    const isDirectMomoRide = ride.payment_method === 'mobile_money' || ride.payment === 'mobile_money';
    const momoNumber = isDirectMomoRide ? directMomoNumber(driverProfile.momo_number) : null;
    // Reputation is display-only. Fetch it concurrently and enrich the ride
    // after the atomic assignment rather than making the Rider wait for it.
    const reputation = riderReputation(ride.rider_id || ride.riderId);
    const driver = {
      id: input.driverId,
      name: input.driverName || driverProfile.full_name || driverProfile.name || 'HY3N Driver',
      phone: driverProfile.phone || driverProfile.phone_number || '',
      service_type: driverProfile.service_type || driverProfile.serviceType || ride.category || 'car',
      rating: Number(driverProfile.rating ?? 5),
      rating_count: Math.max(0, Math.floor(Number(driverProfile.rating_count ?? 0) || 0)),
      total_trips: Number(driverProfile.total_trips ?? driverProfile.total_rides ?? 0),
      vehicle_make: vehicleMake,
      vehicle_model: vehicleModel,
      vehicle_colour: vehicleColour,
      vehicle_colour_hex: vehicleColourHex,
      plate: vehiclePlate,
      location: locationOf(driverProfile),
      momo_number: momoNumber,
      momo_network: momoNumber ? (driverProfile.momo_network || '') : '',
    };
    const patch = {
      driver,
      driver_name: driver.name,
      driver_vehicle: `${vehicleMake} ${vehicleModel}`.trim(),
      driver_vehicle_make: vehicleMake,
      driver_vehicle_model: vehicleModel,
      driver_plate: vehiclePlate,
      driver_colour: vehicleColour,
      driver_colour_hex: vehicleColourHex,
      // The nested snapshot is the primary Rider contract; retain the same
      // verified count flat for older Rider clients that read flat ride fields.
      driver_total_trips: driver.total_trips,
      driver_rating_count: driver.rating_count,
      // A completed-trip-only aggregate from the canonical Rider profile. The
      // Driver app can display it while offline during the accepted trip, but
      // a Driver cannot edit the profile or its reputation fields.
      rider_rating: null,
      rider_rating_count: 0,
      driver_momo_number: momoNumber,
      driver_momo_network: momoNumber ? (driverProfile.momo_network || '') : null,
      status,
      accepted_at: acceptedAt,
      matched_at: acceptedAt,
      queued_after_ride_id: input.queueAfterRideId || null,
    };
    const updated = await claimApprovedDriverOffer(input.rideId, input.driverId, patch);
    if ((updated as Record<string, any>).status === 'cancelled') {
      throw new Error('This ride request has expired.');
    }
    void reputation.then((summary) => adminFirestore.update(ADMIN_COLLECTIONS.RIDES, input.rideId, {
      rider_rating: summary.rating,
      rider_rating_count: summary.ratingCount,
    })).catch((error) => {
      console.error('[DriverOffers] Deferred Rider reputation refresh failed:', error);
    });
    await recordRideEvent({ rideId: input.rideId, type: input.queueAfterRideId ? 'offer_queued' : 'offer_accepted', actorId: input.driverId, actorRole: 'driver', status, metadata: { queued_after_ride_id: input.queueAfterRideId || null } });
    await publishLiveActivity(updated, true);
    return { success: true, ride: updated, decision: input.decision };
  }),
  arrive: driverProcedure(z.object({ driverId: z.string(), rideId: z.string() })).mutation(async ({ input }) => {
    const updated = await updateAssignedDriverRide(input.driverId, input.rideId, ['driver_arriving'], () => ({
      status: 'driver_arrived', driver_arrived_at: now(),
    }), true);
    await recordRideEvent({ rideId: input.rideId, type: 'driver_arrived', actorId: input.driverId, actorRole: 'driver', status: updated.status });
    await publishLiveActivity(updated, true);
    return { success: true, ride: updated };
  }),
  verifyPickup: driverProcedure(z.object({ driverId: z.string(), rideId: z.string(), pickupCode: z.string() })).mutation(async ({ input }) => {
    const updated = await updateAssignedDriverRide(input.driverId, input.rideId, ['driver_arrived'], (ride) => {
      if (ride.pickup_code && String(ride.pickup_code) !== input.pickupCode.trim()) throw new Error('Invalid pickup code.');
      return { pickup_verified_at: now() };
    });
    await recordRideEvent({ rideId: input.rideId, type: 'pickup_verified', actorId: input.driverId, actorRole: 'driver', status: updated.status });
    return { success: true, ride: updated };
  }),
  // The Driver UI's “Verify & start trip” action must make one network round
  // trip, not wait for a verification mutation and then a second start mutation.
  // Both state transitions are still server-authoritative and atomic.
  verifyAndStart: driverProcedure(z.object({
    driverId: z.string(),
    rideId: z.string(),
    pickupCode: z.string(),
    startLocation: z.object({ latitude: z.number(), longitude: z.number() }).optional(),
  })).mutation(async ({ input }) => {
    const ride = await rideFor(input.driverId, input.rideId);
    if (ride.status === 'in_progress' && String(ride.driver_id || '') === input.driverId) {
      return { success: true, alreadyStarted: true, ride };
    }
    if (!canStartTrip(ride)) throw new Error('Trip must be marked driver_arrived before it can start.');
    if (ride.pickup_code && String(ride.pickup_code) !== input.pickupCode.trim()) throw new Error('Invalid pickup code.');

    const tripStartedAt = now();
    const waitingCharge = getWaitingCharge({
      category: ride.category,
      fareRate: ride.fare_rate_snapshot,
      arrivedAt: ride.driver_arrived_at,
      tripStartedAt,
    });
    const legacyStopsPatch = legacyBookedStopsPatch(ride, tripStartedAt);
    const updated = await updateAssignedDriverRide(input.driverId, input.rideId, ['driver_arrived'], (currentRide) => {
      if (currentRide.pickup_code && String(currentRide.pickup_code) !== input.pickupCode.trim()) throw new Error('Invalid pickup code.');
      return {
        driver_id: input.driverId,
        status: 'in_progress',
        pickup_verified_at: tripStartedAt,
        trip_started_at: tripStartedAt,
        trip_meter: initializeTripMeter(tripStartedAt, input.startLocation),
        trip_distance_source: 'server_gps_meter',
        actual_distance_km: 0,
        waiting_time_minutes: waitingCharge.waitedMinutes,
        waiting_chargeable_minutes: waitingCharge.chargeableMinutes,
        waiting_fee_per_minute: waitingCharge.ratePerMinute,
        waiting_fee: waitingCharge.waitingFee,
        ...(legacyStopsPatch || {}),
      };
    });
    recordRideEvent({ rideId: input.rideId, type: 'pickup_verified', actorId: input.driverId, actorRole: 'driver', status: updated.status });
    recordRideEvent({ rideId: input.rideId, type: 'trip_started', actorId: input.driverId, actorRole: 'driver', status: updated.status, metadata: {
      waiting_time_minutes: waitingCharge.waitedMinutes,
      waiting_chargeable_minutes: waitingCharge.chargeableMinutes,
      waiting_fee: waitingCharge.waitingFee,
    } });
    publishLiveActivity(updated, true);
    if (input.startLocation) {
      void refreshDriverActiveRideRoutes(input.driverId, input.startLocation).catch((error) => {
        console.error('[RoadRoute] Verify-and-start route refresh failed:', error);
      });
    }
    return { success: true, ride: updated };
  }),
  start: driverProcedure(z.object({
    driverId: z.string(),
    rideId: z.string(),
    // Kept only so older Driver versions do not fail validation. The server
    // records its own timestamps and never accepts these values as charges.
    waitingTimeMinutes: z.number().optional(),
    waitingFee: z.number().optional(),
    startLocation: z.object({ latitude: z.number(), longitude: z.number() }).optional(),
  })).mutation(async ({ input }) => {
    const ride = await rideFor(input.driverId, input.rideId);
    if (ride.status === 'in_progress' && String(ride.driver_id || '') === input.driverId) {
      // A radio timeout can cause an older app to repeat Start Trip after the
      // first request committed. Return the existing authoritative trip instead
      // of telling the Driver it failed.
      return { success: true, alreadyStarted: true, ride };
    }
    if (!canStartTrip(ride)) throw new Error('Trip must be marked driver_arrived before it can start.');
    if (ride.pickup_code && !ride.pickup_verified_at) throw new Error('Pickup code must be verified before the trip can start.');
    const tripStartedAt = now();
    const tripMeter = initializeTripMeter(tripStartedAt, input.startLocation);
    const waitingCharge = getWaitingCharge({
      category: ride.category,
      fareRate: ride.fare_rate_snapshot,
      arrivedAt: ride.driver_arrived_at,
      tripStartedAt,
    });
    const legacyStopsPatch = legacyBookedStopsPatch(ride, tripStartedAt);
    const startPatch = {
      driver_id: input.driverId,
      status: 'in_progress',
      trip_started_at: tripStartedAt,
      trip_meter: tripMeter,
      trip_distance_source: 'server_gps_meter',
      actual_distance_km: 0,
      waiting_time_minutes: waitingCharge.waitedMinutes,
      waiting_chargeable_minutes: waitingCharge.chargeableMinutes,
      waiting_fee_per_minute: waitingCharge.ratePerMinute,
      waiting_fee: waitingCharge.waitingFee,
      ...(legacyStopsPatch || {}),
    };
    const updated = await updateAssignedDriverRide(input.driverId, input.rideId, ['driver_arrived'], (currentRide) => {
      if (currentRide.pickup_code && !currentRide.pickup_verified_at) throw new Error('Pickup code must be verified before the trip can start.');
      return startPatch;
    });
    await recordRideEvent({ rideId: input.rideId, type: 'trip_started', actorId: input.driverId, actorRole: 'driver', status: updated.status, metadata: {
      waiting_time_minutes: waitingCharge.waitedMinutes,
      waiting_chargeable_minutes: waitingCharge.chargeableMinutes,
      waiting_fee: waitingCharge.waitingFee,
    } });
    publishLiveActivity(updated, true);
    if (input.startLocation) {
      void refreshDriverActiveRideRoutes(input.driverId, input.startLocation).catch((error) => {
        console.error('[RoadRoute] Start Trip route refresh failed:', error);
      });
    }
    return { success: true, ride: updated };
  }),
  recordTripLocation: driverProcedure(z.object({
    driverId: z.string(),
    rideId: z.string(),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    recordedAt: z.string().datetime().optional(),
  })).mutation(async ({ input }) => {
    const ride = await rideFor(input.driverId, input.rideId);
    if (!canPersistDriverTripMeter(ride, input.driverId)) {
      return {
        success: true,
        accepted: false,
        incrementKm: 0,
        ignoredReason: 'trip_terminal',
        actualDistanceKm: Number(ride.trip_meter?.distance_km || ride.actual_distance_km || 0),
      };
    }
    const observedAt = input.recordedAt || now();
    const { meter, accepted, incrementKm, ignoredReason } = advanceTripMeter(
      ride.trip_meter,
      { latitude: input.latitude, longitude: input.longitude },
      observedAt,
    );
    const meterPatch = {
      trip_meter: meter,
      trip_distance_source: 'server_gps_meter',
      actual_distance_km: meter.distance_km,
      trip_last_location_at: observedAt,
    };
    // The status predicate runs inside a Firestore transaction. A location
    // sample that read in_progress before another request completes the trip
    // therefore cannot restore that terminal record back to in_progress.
    let updated: Record<string, any>;
    try {
      updated = await adminFirestore.updateRideIfStatus(input.rideId, ['in_progress'], meterPatch);
    } catch (error) {
      const latest = await rideFor(input.driverId, input.rideId);
      if (!canPersistDriverTripMeter(latest, input.driverId)) {
        return {
          success: true,
          accepted: false,
          incrementKm: 0,
          ignoredReason: 'trip_terminal',
          actualDistanceKm: Number(latest.trip_meter?.distance_km || latest.actual_distance_km || 0),
        };
      }
      throw error;
    }
    publishLiveActivity(updated);
    return { success: true, accepted, incrementKm, ignoredReason: ignoredReason || null, actualDistanceKm: meter.distance_km };
  }),
  /**
   * A Rider can request, but never apply, an in-progress route change. The
   * assigned Driver explicitly accepts or declines it here; the server writes
   * the map target both apps observe and does not touch fare or wallet fields.
   */
  reviewRouteChange: driverProcedure(z.object({
    driverId: z.string(),
    rideId: z.string(),
    decision: z.enum(['accept', 'decline']),
  })).mutation(async ({ input }) => {
    const updated = await reviewTripRouteChange(input);
    await recordRideEvent({
      rideId: input.rideId,
      type: input.decision === 'accept' ? 'route_change_accepted' : 'route_change_declined',
      actorId: input.driverId,
      actorRole: 'driver',
      status: String(updated.status || 'in_progress'),
      metadata: {
        route_change_kind: updated.route_change_request?.kind || null,
        route_change_request_id: updated.route_change_request?.id || null,
      },
    });
    publishLiveActivity(updated, true);
    if (input.decision === 'accept') {
      const currentDriverLocation = locationOf((await profile(input.driverId)) || {});
      if (currentDriverLocation) {
        void refreshDriverActiveRideRoutes(input.driverId, {
          latitude: currentDriverLocation.lat,
          longitude: currentDriverLocation.lng,
        }).catch((error) => console.error('[RoadRoute] Route-change refresh failed:', error));
      }
    }
    return { success: true, ride: updated };
  }),
  /** Advances a confirmed in-trip stop to the next pending stop or final destination. */
  completeRouteStop: driverProcedure(z.object({
    driverId: z.string(),
    rideId: z.string(),
  })).mutation(async ({ input }) => {
    const updated = await completeActiveTripStop(input);
    await recordRideEvent({
      rideId: input.rideId,
      type: 'in_trip_stop_completed',
      actorId: input.driverId,
      actorRole: 'driver',
      status: String(updated.status || 'in_progress'),
      metadata: { next_route_target: updated.route_target?.kind || 'destination' },
    });
    publishLiveActivity(updated, true);
    const currentDriverLocation = locationOf((await profile(input.driverId)) || {});
    if (currentDriverLocation) {
      void refreshDriverActiveRideRoutes(input.driverId, {
        latitude: currentDriverLocation.lat,
        longitude: currentDriverLocation.lng,
      }).catch((error) => console.error('[RoadRoute] Stop-complete route refresh failed:', error));
    }
    return { success: true, ride: updated };
  }),
  complete: driverProcedure(z.object({
    driverId: z.string(),
    rideId: z.string(),
    finalFare: z.number().nonnegative().optional(),
    tipAmount: z.number().nonnegative().optional(),
    actualDistanceKm: z.number().optional(),
    actualDurationMinutes: z.number().optional(),
    fareBreakdown: z.any().optional(),
    // The app may attach its last GPS sample to this one authoritative
    // completion request. The server applies the normal trip-meter drift and
    // jump checks before it can affect the final fare.
    finalLocation: z.object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      recordedAt: z.string().datetime().optional(),
    }).optional(),
  })).mutation(async ({ input }) => {
    const ride = await rideFor(input.driverId, input.rideId);
    if (!canCompleteTrip(ride)) throw new Error('A trip cannot be completed or charged before Start Trip is confirmed.');
    const quotedFare = getQuotedRideFare(ride);
    const completedAt = now();
    const meteredDurationMinutes = getTripDurationMinutes(ride.trip_started_at, new Date(completedAt).getTime());
    const finalObservationAt = input.finalLocation?.recordedAt || completedAt;
    const finalMeter = input.finalLocation
      ? advanceTripMeter(
        ride.trip_meter,
        { latitude: input.finalLocation.latitude, longitude: input.finalLocation.longitude },
        finalObservationAt,
      ).meter
      : ride.trip_meter;
    const recordedMeterDistance = Number(finalMeter?.distance_km);
    const hasServerMeteredDistance = Number(finalMeter?.accepted_samples) > 0
      && Number.isFinite(recordedMeterDistance)
      && recordedMeterDistance >= 0;
    const compatibleDistance = getCappedCompatibilityDistanceKm(
      input.actualDistanceKm,
      ride.estimated_distance_km ?? ride.distance_km ?? ride.distance,
    );
    // Build 45 reports its locally tracked post-start distance at completion.
    // Newer builds submit each point through recordTripLocation. Neither path
    // can fall back to the booking route estimate when the Driver did not move.
    const actualDistanceKm = hasServerMeteredDistance
      ? recordedMeterDistance
      : (compatibleDistance ?? 0);
    const finalFare = getMeteredTripFare({
      category: ride.category,
      distanceKm: actualDistanceKm,
      durationMinutes: meteredDurationMinutes,
      waitingFee: ride.waiting_fee,
      surgeMultiplier: ride.surge_multiplier,
      fareRate: ride.fare_rate_snapshot,
    });
    const meteredBreakdown = getMeteredFareBreakdown({
      category: ride.category,
      distanceKm: actualDistanceKm,
      durationMinutes: meteredDurationMinutes,
      waitingFee: ride.waiting_fee,
      surgeMultiplier: ride.surge_multiplier,
      fareRate: ride.fare_rate_snapshot,
    });
    // Tips are a Rider-controlled post-trip action. Do not allow a Driver
    // completion request to add one to the amount charged or earned.
    const tip = 0;
    const completionPatch = {
      driver_id: input.driverId,
      status: 'completed',
      quoted_fare: quotedFare,
      fare_estimate: quotedFare,
      fare: finalFare,
      final_fare: finalFare,
      tip_amount: tip,
      driver_earnings: getTripChargeTotal({ ...ride, final_fare: finalFare, tip_amount: tip }),
      driver_reported_final_fare: input.finalFare ?? null,
      actual_distance_km: actualDistanceKm,
      actual_duration_minutes: meteredDurationMinutes,
      ...(input.finalLocation ? {
        trip_meter: finalMeter,
        trip_last_location_at: finalObservationAt,
      } : {}),
      fare_authority: 'metered_trip',
      fare_breakdown: {
        ...meteredBreakdown,
        quotedFare,
        waitingFee: Number(ride.waiting_fee || 0),
        finalFare,
        authority: 'server_metered_distance_and_time',
        compatibility_distance_used: !hasServerMeteredDistance,
      },
      completed_at: completedAt,
    };
    const { ride: updated, totalTrips, alreadyCompleted } = await adminFirestore.completeRideAndSynchronizeDriverTripCount(
      input.rideId,
      input.driverId,
      completionPatch,
    );
    if (alreadyCompleted) {
      return {
        success: true,
        alreadyCompleted: true,
        ride: updated,
        driverEarnings: Number(updated.driver_earnings ?? updated.final_fare ?? updated.fare ?? 0),
        totalTrips,
      };
    }
    publishLiveActivity(updated, true);
    recordRideEvent({
      rideId: input.rideId,
      type: 'trip_completed',
      actorId: input.driverId,
      actorRole: 'driver',
      status: updated.status,
      metadata: {
        final_fare: finalFare,
        actual_distance_km: actualDistanceKm,
        actual_duration_minutes: meteredDurationMinutes,
        driver_total_trips: totalTrips,
        fare_authority: 'server_metered_distance_and_time',
      },
    });

    // A receipt belongs to the completed ride, not to either mobile client.
    // The shared Firestore transaction prevents a current or older Rider build
    // from racing this request and sending the same receipt twice.
    void sendCompletedRideReceipt(input.rideId, updated).catch((error) => {
      console.error('[ReceiptEmail] Deferred completion receipt failed:', error);
    });

    return { success: true, alreadyCompleted: false, ride: updated, driverEarnings: Number(updated.driver_earnings ?? finalFare), totalTrips };
  }),
  cancel: driverProcedure(z.object({ driverId: z.string(), rideId: z.string(), reason: z.string().trim().min(1).max(500) })).mutation(async ({ input }) => {
    const ride = await rideFor(input.driverId, input.rideId);
    if (!canCancelRideBeforeTrip(ride)) {
      throw new Error('A trip that has started or ended cannot be cancelled. Contact support for a fare dispute.');
    }
    const reassignmentPatch = assignmentReleaseRedispatchPatch({
      ride,
      previousDriverId: input.driverId,
      releasedBy: 'driver',
      reason: input.reason,
      pickupCode: String(Math.floor(1000 + Math.random() * 9000)),
    });
    const updated = await adminFirestore.updateDriverRideIfStatus(
      input.rideId,
      input.driverId,
      ['driver_arriving', 'driver_arrived', 'driver_queued'],
      reassignmentPatch,
    );
    // The former Driver's Live Activity is ended, then the same protected
    // request is immediately offered to other nearby eligible Drivers.
    void sendRideLiveActivityUpdate({ ...updated, status: 'cancelled' }, { force: true });
    void sendDriverRideOfferPush(input.rideId, updated);
    void recordRideEvent({
      rideId: input.rideId,
      type: 'driver_cancelled_redispatched',
      actorId: input.driverId,
      actorRole: 'driver',
      status: 'searching',
      metadata: { reason: input.reason, reassignment_count: updated.driver_reassignment_count },
    });
    return { success: true, ride: updated, redispatched: true };
  }),
});

export const driverSafety = router({
  createSos: driverProcedure(z.object({ driverId: z.string(), driverName: z.string().optional(), rideId: z.string().optional(), message: z.string().optional(), location: z.object({ latitude: z.number(), longitude: z.number() }).optional() })).mutation(async ({ input }) => ({ success: true, incident: await adminFirestore.create(ADMIN_COLLECTIONS.SOS_INCIDENTS, { ...input, status: 'open', source: 'driver_app' }) })),
  recordDrivingEvent: driverProcedure(z.object({ driverId: z.string(), rideId: z.string().optional(), type: z.string(), previousSpeedKmh: z.number().optional(), currentSpeedKmh: z.number().optional(), location: z.object({ latitude: z.number(), longitude: z.number() }).optional() })).mutation(async ({ input }) => ({ success: true, event: await adminFirestore.create('driver_safety_events', input) })),
  reportRoadHazard: driverProcedure(z.object({ driverId: z.string(), type: z.string(), description: z.string().optional(), latitude: z.number(), longitude: z.number() })).mutation(async ({ input }) => ({ success: true, hazard: await adminFirestore.create('road_hazards', { ...input, status: 'active', expires_at: new Date(Date.now() + 24 * 3600000).toISOString() }) })),
});

export const driverFinance = router({
  getOverview: driverProcedure(z.object({ driverId: z.string(), period: z.enum(['today', 'week', 'month']).optional() }))
    .query(async ({ input }) => {
      const period = input.period || 'week';
      // Do not combine `driver_id`, `status`, and `completed_at` in a Firestore
      // query. Older production projects do not have that composite index, and
      // a failed query was previously rendered by the app as GH₵0.00. Fetch the
      // Driver's own bounded ride history without an order requirement, then
      // apply completion, period filtering, and presentation sorting on the
      // trusted backend.
      const rides = await adminFirestore.list(
        ADMIN_COLLECTIONS.RIDES,
        { driver_id: input.driverId },
        null,
        'desc',
        500,
      );
      const completedRides = completedRidesForPeriod(rides, period);
      const gross = completedRides.reduce((sum, ride) => sum + numericRideFare(ride), 0);
      const tips = completedRides.reduce((sum, ride) => sum + numericTip(ride), 0);
      const directCollected = directDriverCollectionTotal(completedRides, numericRideFare, numericTip);
      // `daily_commissions` has no driver_id/date composite index in
      // production. A no-order Driver-only read remains index-safe.
      const fees = await adminFirestore.list(ADMIN_COLLECTIONS.DAILY_COMMISSION, { driver_id: input.driverId }, null, 'desc', 100);
      const currentFee = await getDailyPlatformFee();
      const periodFees = paidFeesForPeriod(fees, period);
      const dailyPlatformFee = periodFees
        .reduce((sum, fee) => sum + Number(fee.amount ?? currentFee.amount), 0);
      const today = dateKey();
      const access = currentDriverPlatformFeeAccess(fees);
      const pendingFee = liveDriverPlatformFeePayment(fees);
      const waiver = await readEligibleDriverCommissionWaiver(input.driverId);
      const total = gross + tips;
      const savedGoal = await adminFirestore.get('driver_goals', `${input.driverId}_${period}`);
      const goal = savedGoal?.targetAmount
        ? {
            amount: Number(savedGoal.targetAmount),
            progress: total,
            percent: Math.min(100, Number((total / Number(savedGoal.targetAmount) * 100).toFixed(1))),
          }
        : null;

      return {
        totals: {
          gross,
          // Fares are paid directly to the Driver. The platform fee is a
          // separate MoMo charge and must never be silently deducted here.
          net: total,
          tips,
          dailyPlatformFee,
          dailyFeeDays: periodFees.length,
          tripCount: completedRides.length,
          averagePerTrip: completedRides.length ? total / completedRides.length : 0,
          directCollected,
          // No completed trip amount is held by HY3N for Driver withdrawal.
          availableBalance: 0,
        },
        dailyFee: {
          amount: currentFee.amount,
          status: access.isPaid ? 'paid' : pendingFee ? 'processing' : 'unpaid',
          date: today,
          confirmedPaidAt: access.confirmedPaidAt,
          accessExpiresAt: access.accessExpiresAt,
          ...(waiver ? driverCommissionWaiverFeeStatus(waiver) : {}),
        },
        trend: earningsTrend(completedRides),
        insights: {
          days: period === 'today' ? 1 : period === 'week' ? 7 : 30,
          dailyTrend: rollingEarningsTrend(rides, period === 'today' ? 1 : period === 'week' ? 7 : 30),
          comparison: earningsPeriodComparison(rides, period === 'today' ? 1 : period === 'week' ? 7 : 30),
        },
        goals: [],
        goal,
        payout: disabledDriverPayoutSummary(),
        payoutMethod: (await profile(input.driverId))?.payout_method || null,
      };
    }),
  listIncentives: driverProcedure(driverIdInput).query(async () => ({ incentives: await adminFirestore.list('driver_incentives', { status: 'active' }, 'created_date', 'desc', 50) })),
  saveGoal: driverProcedure(z.object({ driverId: z.string(), period: z.enum(['today', 'week', 'month']), targetAmount: z.number().min(0) })).mutation(async ({ input }) => ({ success: true, goal: await adminFirestore.set('driver_goals', `${input.driverId}_${input.period}`, input) })),
  savePayoutMethod: driverProcedure(z.object({ driverId: z.string(), provider: z.string(), accountNumber: z.string(), accountHolder: z.string() })).mutation(async ({ input }) => { const digits = input.accountNumber.replace(/\D/g, ''); const method = { provider: input.provider, accountHolder: input.accountHolder, accountNumberMasked: `${digits.slice(0, 3)}****${digits.slice(-2)}`, updatedAt: now() }; await adminFirestore.set(ADMIN_COLLECTIONS.DRIVER_PROFILES, input.driverId, { payout_method: method, momo_provider: input.provider, momo_account_holder: input.accountHolder, momo_number_masked: method.accountNumberMasked }); return { success: true, payoutMethod: method }; }),
  requestPayout: driverProcedure(z.object({ driverId: z.string(), amount: z.number().min(10) })).mutation(async () => rejectDriverPayoutRequest()),
});

export const driverPerformance = router({ getOverview: driverProcedure(driverIdInput).query(async ({ input }) => { const rides = await adminFirestore.list(ADMIN_COLLECTIONS.RIDES, { driver_id: input.driverId }, 'created_date', 'desc', 500); const completed = rides.filter(r => r.status === 'completed').length; const cancelled = rides.filter(r => r.cancelled_by === 'driver').length; const offered = rides.filter(r => r.driver_id === input.driverId).length; const ratings = rides.map(r => Number(r.driver_rating)).filter(n => Number.isFinite(n) && n > 0); return { metrics: { acceptanceRate: offered ? Number((completed / offered * 100).toFixed(1)) : 0, cancellationRate: rides.length ? Number((cancelled / rides.length * 100).toFixed(1)) : 0, rating: ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : 0, ratingsCount: ratings.length, completedTrips: completed } }; }) });

export const driverScheduling = router({
  listAvailable: driverProcedure(z.object({ driverId: z.string(), limit: z.number().optional() })).query(async ({ input }) => ({
    rides: (await adminFirestore.list(ADMIN_COLLECTIONS.SCHEDULED_RIDES, {}, 'scheduled_pickup_at', 'asc', input.limit || 30))
      .map((ride) => driverOfferView(ride)),
  })),
  reserve: driverProcedure(z.object({ driverId: z.string(), rideId: z.string(), driverName: z.string().optional() })).mutation(async ({ input }) => { const ride = await adminFirestore.get(ADMIN_COLLECTIONS.SCHEDULED_RIDES, input.rideId) || await adminFirestore.get(ADMIN_COLLECTIONS.RIDES, input.rideId); if (!ride) throw new Error('Scheduled ride not found.'); const updated = withRide(ride, { driver_id: input.driverId, driver_name: input.driverName, status: 'driver_scheduled' }); await adminFirestore.update(ride.collection || ADMIN_COLLECTIONS.SCHEDULED_RIDES, input.rideId, updated).catch(async () => { await adminFirestore.update(ADMIN_COLLECTIONS.RIDES, input.rideId, updated); }); return { success: true, ride: updated }; }),
  release: driverProcedure(z.object({ driverId: z.string(), rideId: z.string() })).mutation(async ({ input }) => { const ride = await adminFirestore.get(ADMIN_COLLECTIONS.SCHEDULED_RIDES, input.rideId) || await adminFirestore.get(ADMIN_COLLECTIONS.RIDES, input.rideId); if (!ride) throw new Error('Scheduled ride not found.'); const updated = withRide(ride, { driver_id: null, driver_name: null, status: 'scheduled' }); await adminFirestore.update(ADMIN_COLLECTIONS.SCHEDULED_RIDES, input.rideId, updated).catch(async () => { await adminFirestore.update(ADMIN_COLLECTIONS.RIDES, input.rideId, updated); }); return { success: true, ride: updated }; }),
});

export const driverSupport = router({
  listTickets: driverProcedure(driverIdInput).query(async ({ input }) => ({ tickets: await adminFirestore.list(ADMIN_COLLECTIONS.SUPPORT_TICKETS, { driver_id: input.driverId }, 'created_date', 'desc', 50) })),
  createTicket: driverProcedure(z.object({ driverId: z.string(), category: z.string(), subject: z.string().optional(), message: z.string().min(1) })).mutation(async ({ input }) => ({ success: true, ticket: await adminFirestore.create(ADMIN_COLLECTIONS.SUPPORT_TICKETS, { ...input, user_type: 'driver', status: 'open' }) })),
});

export const checkPaidToday = driverProcedure(driverIdInput).query(async ({ input }) => {
  const date = dateKey();
  const waiver = await readEligibleDriverCommissionWaiver(input.driverId);
  if (waiver) {
    const fee = await getDailyPlatformFee();
    return { paid: true, amount: fee.amount, date, record: null, ...driverCommissionWaiverFeeStatus(waiver) };
  }
  const records = await adminFirestore.list(ADMIN_COLLECTIONS.DAILY_COMMISSION, { driver_id: input.driverId }, null, 'desc', 100);
  const access = currentDriverPlatformFeeAccess(records);
  const fee = await getDailyPlatformFee();
  return {
    paid: access.isPaid,
    isPaid: access.isPaid,
    status: access.status,
    amount: fee.amount,
    date,
    confirmedPaidAt: access.confirmedPaidAt,
    accessExpiresAt: access.accessExpiresAt,
    remainingMs: access.remainingMs,
    validityLabel: access.validityLabel,
    record: access.record,
  };
});
