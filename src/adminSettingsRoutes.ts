import type { Express, Request, Response } from 'express';
import { adminFirestore } from './firebaseAdmin';
import { requireAdministrator } from './adminAuthorization';
import { ADMINISTRATOR_OWNER_EMAILS, isAdministratorOwner } from './adminOwners';
import { administratorCreationInput, AdministratorCreationError, claimAdministratorCreationAttempt,
  createAdministrator, setAdministratorAccess } from './administratorProvisioning';
import { changeGlobalDriverCommissionWaiver, DriverCommissionWaiverError, readGlobalDriverCommissionWaiver } from './driverCommissionWaiver';
import {
  getDailyPlatformFee,
  normalizeDriverServiceType,
  setDailyPlatformFee,
  type DriverServiceType,
} from './platformFee';
import {
  listFareRateConfigs,
  normalizeFareCategory,
  setFareRateConfig,
} from './fareConfig';
import {
  buildGlobalDriverFeeBypass,
  GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT,
  PLATFORM_SETTINGS_COLLECTION,
  revokeGlobalDriverFeeBypass,
  visibleGlobalDriverFeeBypass,
} from './driverFeeGlobalBypass';

const ACCESS_COLLECTION = 'admin_access';
const SERVICE_TYPES: DriverServiceType[] = ['car', 'okada', 'delivery'];

function cleanEmail(value: unknown) {
  const email = String(value || '').trim().toLowerCase();
  return email.length <= 254 && !/[\/\\]/.test(email) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function accessRecord(record: Record<string, any>) {
  return {
    id: String(record.id || record.email || ''),
    email: String(record.email || record.id || '').trim().toLowerCase(),
    name: String(record.name || record.full_name || '').trim(),
    phone: String(record.phone || '').trim(),
    ...(record.user_id ? { userId: String(record.user_id) } : {}),
    role: 'admin',
    isActive: record.is_active !== false && (record.provisioning_status == null || record.provisioning_status === 'complete'),
    createdAt: record.created_date || null,
    updatedAt: record.updated_date || null,
  };
}

async function ownerOnly(request: Request, response: Response) {
  const adminEmail = await requireAdministrator(request, response);
  if (!adminEmail) return null;
  if (!isAdministratorOwner(adminEmail)) {
    response.status(403).json({ error: 'Only the HY3N account owner can manage administrator access.' });
    return null;
  }
  return adminEmail;
}

/**
 * Settings and access controls for the dedicated admin dashboard. Every route
 * verifies a Firebase ID token on the server; no PIN, email allow-list, or
 * setting value is trusted from the browser.
 */
export function registerAdminSettingsRoutes(app: Express) {
  app.get('/api/admin/settings', async (request: Request, response: Response) => {
    const adminEmail = await requireAdministrator(request, response);
    if (!adminEmail) return;

    try {
      const fees = await Promise.all(SERVICE_TYPES.map((serviceType) => getDailyPlatformFee(serviceType)));
      const fareRates = await listFareRateConfigs();
      const today = new Date().toISOString().slice(0, 10);
      const globalFeeBypass = visibleGlobalDriverFeeBypass(
        await adminFirestore.get(PLATFORM_SETTINGS_COLLECTION, GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT),
        today,
      );
      response.json({
        administrator: { email: adminEmail, canManageAccess: isAdministratorOwner(adminEmail) },
        platformFees: fees,
        fareRates,
        globalDriverFeeBypass: globalFeeBypass,
        globalDriverCommissionWaiver: await readGlobalDriverCommissionWaiver(),
      });
    } catch (error) {
      console.error('[Admin settings] Failed to load settings:', error);
      response.status(503).json({ error: 'Settings are temporarily unavailable. Please refresh.' });
    }
  });

  /** One server-owned common 30-day holiday; never changes Driver approval or payments. */
  app.patch('/api/admin/settings/driver-commission-waiver', async (request: Request, response: Response) => {
    const adminEmail = await requireAdministrator(request, response);
    if (!adminEmail) return;
    try {
      response.json(await changeGlobalDriverCommissionWaiver(adminEmail, request.body));
    } catch (error) {
      if (error instanceof DriverCommissionWaiverError) {
        response.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      console.error('[Admin settings] Failed to update all-Driver commission waiver:', error);
      response.status(503).json({ error: 'The all-Driver commission waiver could not be updated. Please try again.' });
    }
  });

  app.put('/api/admin/settings/platform-fees/:serviceType', async (request: Request, response: Response) => {
    const adminEmail = await requireAdministrator(request, response);
    if (!adminEmail) return;
    const serviceType = normalizeDriverServiceType(request.params.serviceType);
    const amount = Number(request.body?.amount);

    try {
      const fee = await setDailyPlatformFee(serviceType, amount, adminEmail);
      response.json({ fee });
    } catch (error: any) {
      response.status(400).json({ error: error?.message || 'Enter a valid daily platform fee.' });
    }
  });

  /**
   * A same-day all-Driver fee-gate pass for an operational incident. This is
   * server-controlled, does not create paid commission records, and leaves
   * approval, account status, and the individual Driver bypass unchanged.
   */
  app.patch('/api/admin/settings/driver-fee-bypass', async (request: Request, response: Response) => {
    const adminEmail = await requireAdministrator(request, response);
    if (!adminEmail) return;
    const enabled = request.body?.enabled === true;
    const reason = String(request.body?.reason || '').trim();
    if (enabled && !reason) {
      response.status(400).json({ error: 'Enter a reason for the all-Driver fee pass.' });
      return;
    }
    if (reason.length > 500) {
      response.status(400).json({ error: 'The pass reason must be 500 characters or fewer.' });
      return;
    }

    try {
      const now = new Date().toISOString();
      const date = now.slice(0, 10);
      const current = visibleGlobalDriverFeeBypass(
        await adminFirestore.get(PLATFORM_SETTINGS_COLLECTION, GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT),
        date,
      );
      const bypass = enabled
        ? buildGlobalDriverFeeBypass(date, reason, adminEmail, now)
        : revokeGlobalDriverFeeBypass(current, adminEmail, now);
      await adminFirestore.set(PLATFORM_SETTINGS_COLLECTION, GLOBAL_DRIVER_FEE_BYPASS_DOCUMENT, bypass);
      await adminFirestore.create('account_lifecycle_events', {
        account_role: 'driver',
        action: enabled ? 'all_driver_fee_bypass_granted' : 'all_driver_fee_bypass_revoked',
        actor_type: 'administrator',
        actor_id: adminEmail,
        fee_bypass_scope: 'all_approved_drivers',
        fee_bypass_date: date,
        fee_bypass_reason: enabled ? bypass.reason : null,
      });
      response.json({ success: true, bypass: enabled ? bypass : null });
    } catch (error) {
      console.error('[Admin settings] Failed to update all-Driver fee bypass:', error);
      response.status(503).json({ error: 'The all-Driver fee pass could not be updated. Please try again.' });
    }
  });

  /** Category fares are editable only through this authenticated, access-code protected API. */
  app.get('/api/admin/settings/fares', async (request: Request, response: Response) => {
    const adminEmail = await requireAdministrator(request, response);
    if (!adminEmail) return;
    try {
      response.json({ fareRates: await listFareRateConfigs() });
    } catch (error) {
      console.error('[Admin settings] Failed to load category fares:', error);
      response.status(503).json({ error: 'Category pricing is temporarily unavailable. Please refresh.' });
    }
  });

  app.put('/api/admin/settings/fares/:category', async (request: Request, response: Response) => {
    const adminEmail = await requireAdministrator(request, response);
    if (!adminEmail) return;
    const category = normalizeFareCategory(request.params.category);
    if (category !== String(request.params.category || '').trim().toLowerCase()) {
      response.status(400).json({ error: 'Choose a supported ride category.' });
      return;
    }
    try {
      const fareRate = await setFareRateConfig(category, request.body, adminEmail);
      response.json({ fareRate });
    } catch (error: any) {
      response.status(400).json({ error: error?.message || 'Enter valid non-negative pricing values.' });
    }
  });

  app.get('/api/admin/access', async (request: Request, response: Response) => {
    const adminEmail = await ownerOnly(request, response);
    if (!adminEmail) return;

    try {
      const all = await adminFirestore.list(ACCESS_COLLECTION, {}, 'created_date', 'desc', 200);
      const byEmail = new Map<string, ReturnType<typeof accessRecord>>();
      for (const record of all) {
        const normalized = accessRecord(record);
        if (!normalized.email) continue;
        const current = byEmail.get(normalized.email);
        if (!current || normalized.id === normalized.email) byEmail.set(normalized.email, normalized);
      }
      for (const ownerEmail of ADMINISTRATOR_OWNER_EMAILS) byEmail.set(ownerEmail, {
        id: ownerEmail,
        email: ownerEmail,
        name: 'HY3N account owner',
        phone: '',
        role: 'owner',
        isActive: true,
        createdAt: null,
        updatedAt: null,
      });
      response.json({ administrators: [...byEmail.values()].sort((a, b) => a.email.localeCompare(b.email)) });
    } catch (error) {
      console.error('[Admin settings] Failed to list administrator access:', error);
      response.status(503).json({ error: 'Administrator records are temporarily unavailable.' });
    }
  });

  app.post('/api/admin/administrators', async (request: Request, response: Response) => {
    const adminEmail = await ownerOnly(request, response);
    if (!adminEmail) return;
    try {
      // Count even invalid authenticated submissions. No unauthenticated writes.
      await claimAdministratorCreationAttempt(String(response.locals.administratorUid || adminEmail));
      const input = administratorCreationInput(request.body);
      const administrator = await createAdministrator(input, adminEmail);
      response.status(201).json({ administrator });
    } catch (error) {
      if (error instanceof AdministratorCreationError) {
        response.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      // Password-bearing SDK exceptions must never reach response/logging.
      console.error('[Administrator creation] Operation unavailable.');
      response.status(503).json({ error: 'Administrator creation is temporarily unavailable.', code: 'ADMINISTRATOR_CREATION_UNAVAILABLE' });
    }
  });

  app.put('/api/admin/access/:email', async (request: Request, response: Response) => {
    const adminEmail = await ownerOnly(request, response);
    if (!adminEmail) return;
    const email = cleanEmail(request.params.email);
    const name = String(request.body?.name || '').trim().slice(0, 120);
    const isActive = request.body?.isActive !== false;
    if (!email) {
      response.status(400).json({ error: 'Enter a valid administrator email address.' });
      return;
    }
    if (isAdministratorOwner(email) && !isActive) {
      response.status(400).json({ error: 'The HY3N account owner cannot be revoked.' });
      return;
    }

    try {
      const access = await setAdministratorAccess(email, name, isActive, adminEmail);
      response.json({ administrator: accessRecord(access) });
    } catch (error) {
      if (error instanceof AdministratorCreationError) {
        response.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      console.error('[Admin settings] Failed to update administrator access.');
      response.status(503).json({ error: 'Administrator access could not be updated.' });
    }
  });
}
