/** Server-owned account authority; never a shared/master password or client input. */
export const ADMINISTRATOR_OWNER_EMAILS: readonly string[] = Object.freeze([
  'yawgad23@gmail.com',
  'nanayawgad23@gmail.com',
]);

export function isAdministratorOwner(value: unknown): boolean {
  return typeof value === 'string'
    && ADMINISTRATOR_OWNER_EMAILS.includes(value.trim().toLowerCase());
}
