import { ADMIN_COLLECTIONS, adminFirestore, getAdminDb } from './firebaseAdmin';
import { driverOfferRecipients, sendDriverRideOfferPush, type DriverPresence } from './driverOfferPush';
import { driverCanServeRideCategory, hasCurrentPlatformFee } from './driverRouters';
import { driverProfileForUserId, isApprovedDriverProfile } from './driverApproval';
import { driverProfileInTransaction, isOnlineWithFreshLocation } from './driverPresence';
import { expiredRideSearchPatch, isRideSearchExpired } from './rideSearchExpiry';
import { excludedDriverIdsForOffer, nextDriverOfferPatch, shouldDispatchDriverOffer, waitingForDriverOfferPatch } from './rideOfferLifecycle';
import { assertDriverCommissionWaiverFeeGateInTransaction, DRIVER_COMMISSION_WAIVERS_COLLECTION, isCommissionWaiverEligibleDriver, visibleDriverCommissionWaiver } from './driverCommissionWaiver';

/** A newly eligible waived Driver may end a no-candidate backoff, never a valid lease. */
export function isWaivedDriverOfferRecoveryDue(ride: Record<string, any>) {
  return shouldDispatchDriverOffer(ride)
    || (ride.status === 'searching' && !ride.driver_id && !ride.offered_driver_id
      && ride.driver_offer_status === 'waiting_for_eligible_driver' && !isRideSearchExpired(ride));
}

/**
 * Chooses one current nearby candidate and persists that choice before sending
 * a wake-up. Application authority is rechecked inside the lease transaction,
 * so a concurrent manual rejection cannot be followed by a new offer lease.
 */
export async function dispatchNextDriverRideOffer(rideId: string, options: { waiverRecoveryDriverId?: string; initialRequest?: boolean } = {}) {
  const recoveryDriverId = options.waiverRecoveryDriverId;
  const ride = await adminFirestore.get(ADMIN_COLLECTIONS.RIDES, rideId);
  if (!ride || String(ride.status || '').toLowerCase() !== 'searching' || ride.driver_id) {
    return { changed: false, dispatched: false, ride: null as Record<string, any> | null };
  }
  if (recoveryDriverId && !isWaivedDriverOfferRecoveryDue(ride)) {
    return { changed: false, dispatched: false, ride };
  }

  // API polling is a single-Driver recovery, not a global dispatch sweep.
  const recoveryPresence = recoveryDriverId ? await adminFirestore.get('driver_presence', recoveryDriverId) : null;
  const presences = recoveryDriverId
    ? recoveryPresence ? [{ ...recoveryPresence, id: recoveryDriverId, user_id: recoveryDriverId }] as DriverPresence[] : []
    : await adminFirestore.list('driver_presence', {}, null, 'desc', 500) as DriverPresence[];
  const nearbyCandidates = driverOfferRecipients(ride, presences, Date.now(), 24);
  const eligibility = await Promise.all(nearbyCandidates.map(async (driverId) => {
    const profile = await driverProfileForUserId(driverId);
    return {
      driverId,
      profile,
      eligible: isApprovedDriverProfile(profile)
        && driverCanServeRideCategory(profile, ride.category)
        && await hasCurrentPlatformFee(driverId, profile),
    };
  }));
  const candidates = eligibility.filter((candidate) => candidate.eligible);
  const db = getAdminDb();
  const rideRef = db.collection(ADMIN_COLLECTIONS.RIDES).doc(rideId);
  const transition = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(rideRef);
    if (!snapshot.exists) return { changed: false, dispatched: false, ride: null as Record<string, any> | null };
    const currentRide = { id: snapshot.id, ...snapshot.data() } as Record<string, any>;
    if (String(currentRide.status || '').toLowerCase() !== 'searching' || currentRide.driver_id) {
      return { changed: false, dispatched: false, ride: currentRide };
    }
    if (isRideSearchExpired(currentRide)) {
      if (recoveryDriverId) return { changed: false, dispatched: false, ride: currentRide };
      const patch = expiredRideSearchPatch();
      transaction.update(rideRef, patch);
      return { changed: true, dispatched: false, ride: { ...currentRide, ...patch } };
    }
    // An older create trigger can win the race with a no-candidate backoff
    // because it does not recognize the new waiver. The initial API call may
    // retry that waiting state now, but must preserve every valid current lease.
    if (!(recoveryDriverId || options.initialRequest ? isWaivedDriverOfferRecoveryDue(currentRide) : shouldDispatchDriverOffer(currentRide))) {
      return { changed: false, dispatched: false, ride: currentRide };
    }

    const excluded = new Set(excludedDriverIdsForOffer(currentRide));
    let nextDriverId: string | null = null;
    for (const candidate of candidates) {
      if (excluded.has(candidate.driverId)) continue;
      const currentProfile = await driverProfileInTransaction(transaction, candidate.driverId);
      const presenceSnapshot = await transaction.get(db.collection('driver_presence').doc(candidate.driverId));
      const currentPresence = presenceSnapshot.exists ? presenceSnapshot.data() : null;
      if (recoveryDriverId) {
        const waiverSnapshot = await transaction.get(db.collection(DRIVER_COMMISSION_WAIVERS_COLLECTION).doc(candidate.driverId));
        // No paid/bypass fallback may initiate this new recovery. Recheck both
        // application and public presence, and the server-owned waiver on retry.
        if (!isCommissionWaiverEligibleDriver(currentProfile) || !isOnlineWithFreshLocation(currentProfile)
          || !visibleDriverCommissionWaiver(waiverSnapshot.data())?.active
          || !driverOfferRecipients(currentRide, [{ ...currentProfile, id: candidate.driverId, user_id: candidate.driverId }], Date.now()).includes(candidate.driverId)) continue;
      }
      if (isApprovedDriverProfile(currentProfile)
        && driverCanServeRideCategory(currentProfile, currentRide.category)
        && isOnlineWithFreshLocation(currentPresence)
        && driverOfferRecipients(currentRide, [{ ...currentPresence, id: candidate.driverId, user_id: candidate.driverId }], Date.now()).includes(candidate.driverId)) {
        try {
          await assertDriverCommissionWaiverFeeGateInTransaction(transaction, candidate.driverId, currentProfile);
        } catch (error) {
          if (error instanceof Error && /waiver is no longer active|approved, active and unblocked/.test(error.message)) continue;
          throw error;
        }
        nextDriverId = candidate.driverId;
        break;
      }
    }
    if (recoveryDriverId && !nextDriverId) return { changed: false, dispatched: false, ride: currentRide };
    const patch = nextDriverId
      ? nextDriverOfferPatch(currentRide, nextDriverId)
      : waitingForDriverOfferPatch(currentRide);
    transaction.update(rideRef, patch);
    return { changed: true, dispatched: Boolean(nextDriverId), ride: { ...currentRide, ...patch } };
  });
  if (transition.dispatched && transition.ride) {
    await sendDriverRideOfferPush(rideId, transition.ride);
  }
  return transition;
}

/**
 * Bounded scheduler recovery. The normal create/update triggers act sooner;
 * this catches a Driver whose device never responds to its one-minute offer.
 */
export async function dispatchDueDriverRideOffers(limit = 80) {
  const rides = await adminFirestore.list(
    ADMIN_COLLECTIONS.RIDES,
    { status: 'searching' },
    'created_at',
    'desc',
    limit,
  );
  const results = await Promise.allSettled(rides.map((ride) => dispatchNextDriverRideOffer(String(ride.id))));
  return {
    inspected: rides.length,
    advanced: results.filter((result) => result.status === 'fulfilled' && result.value.changed).length,
    failures: results.filter((result) => result.status === 'rejected').length,
  };
}
