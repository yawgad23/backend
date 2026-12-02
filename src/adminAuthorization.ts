import type { Request, Response } from 'express';
import { adminFirestore, getAdminAuth } from './firebaseAdmin';
import { requireAdministratorAccessCode } from './adminAccessCode';
import { isAdministratorOwner } from './adminOwners';

function bearerToken(request: Request): string {
  const value = String(request.headers.authorization || '');
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || '';
}

export async function hasAdministratorEmailAccess(email: string): Promise<boolean> {
  if (isAdministratorOwner(email)) return true;
  const normalizedEmail = email.toLowerCase();
  const canonical = await adminFirestore.get('admin_access', normalizedEmail);
  // A canonical revoke or incomplete provisioning must never be bypassed by
  // an older active row with a generated document ID.
  if (canonical) return canonical.is_active === true
    && (canonical.provisioning_status == null || canonical.provisioning_status === 'complete');

  // Older dashboard versions created administrator records with generated
  // document IDs. Recognize those active records during the migration, while
  // all new writes use the canonical email document ID.
  const legacyMatches = await adminFirestore.list('admin_access', { email: normalizedEmail }, null, 'desc', 5);
  return legacyMatches.some((access) => access?.is_active === true
    && (access.provisioning_status == null || access.provisioning_status === 'complete'));
}

/** Verifies the Firebase identity plus server-side administrator record only. */
export async function requireAdministratorIdentity(request: Request, response: Response): Promise<string | null> {
  const token = bearerToken(request);
  if (!token) {
    response.status(401).json({ error: 'Sign in to continue.' });
    return null;
  }

  try {
    const decoded = await getAdminAuth().verifyIdToken(token);
    const email = String(decoded.email || '').trim().toLowerCase();
    if (!email || !(await hasAdministratorEmailAccess(email))) {
      response.status(403).json({ error: 'Administrator access is required.' });
      return null;
    }
    // Verified server identity only; never accept a body/header UID for limits.
    response.locals ||= {};
    response.locals.administratorUid = decoded.uid;
    return email;
  } catch {
    response.status(401).json({ error: 'Your administrator session has expired. Please sign in again.' });
    return null;
  }
}

/**
 * Protects every operational admin endpoint with both the administrator
 * identity and the short-lived, server-signed access-code proof.
 */
export async function requireAdministrator(request: Request, response: Response): Promise<string | null> {
  const email = await requireAdministratorIdentity(request, response);
  if (!email) return null;
  if (!(await requireAdministratorAccessCode(request, response, email))) return null;
  return email;
}
