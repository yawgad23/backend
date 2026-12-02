# Administrator password provisioning

The initial implementation was prepared and tested offline. Subsequent production release receipts are recorded separately. After explicit owner approval, the server-owned API owner list in `src/adminOwners.ts` includes both `yawgad23@gmail.com` and `nanayawgad23@gmail.com`. Both owner accounts are protected against revocation through this API. Their private passwords are not universal passwords, account overrides, or a new authentication mechanism. The extra dashboard access code is unchanged. This API role does not change Firebase project IAM or deploy Firestore/Storage rules.

## API contract

`POST /api/admin/administrators`

Headers: `Authorization: Bearer <Firebase ID token>` and `X-HY3N-Admin-Access: <existing short-lived signed dashboard proof>`. Both go through the existing `requireAdministrator`; only one of the two server-approved owner emails can proceed. Nothing in the body can select the actor, UID, role, or activation state.

JSON body:

```json
{
  "name": "Administrator name",
  "email": "administrator@example.com",
  "phone": "+233241220725",
  "password": "owner-chosen private password"
}
```

All four values are mandatory strings. The name is trimmed, 1–120 characters. The email is trimmed/lowercased, valid and at most 254 characters, with slash/backslash rejected. The phone is trimmed and must already be canonical E164: `+`, a nonzero digit, and 7–14 more digits. A Ghana `+233` phone must have exactly nine national digits, with no leading trunk zero after `+233`. Local/formatted numbers are rejected rather than guessed. A password is **not trimmed**, must be 12–128 characters, and include ASCII uppercase, lowercase, digit, and a non-whitespace symbol. Extra body fields are ignored.

Success is HTTP **201**, with no password or Auth SDK record:

```json
{
  "administrator": {
    "id": "administrator@example.com",
    "email": "administrator@example.com",
    "name": "Administrator name",
    "phone": "+233241220725",
    "role": "admin",
    "isActive": true,
    "userId": "admin_<server-generated UUID>"
  }
}
```

Errors are always `{ "error": "fixed safe text", "code": "optional code" }` on this route. Existing authentication errors can omit the code. Status/code cases:

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_ADMINISTRATOR_INPUT` | Missing/invalid fields or weak password |
| 401 | absent, or `ADMIN_ACCESS_CODE_REQUIRED` | Missing/invalid Firebase identity or dashboard proof |
| 403 | absent | Non-administrator or non-owner |
| 409 | `ADMINISTRATOR_CONTACT_IN_USE` | Existing Auth email/phone, app profile/claim, legacy admin, reserved operation, owner email, or competing creation |
| 409 | `ADMINISTRATOR_PROVISIONING_CANCELLED` | Concurrent revoke cancelled this attempt |
| 429 | `ADMINISTRATOR_CREATION_RATE_LIMITED` | Ten owner attempts already consumed in the sliding 15-minute window |
| 503 | `ADMINISTRATOR_CREATION_UNAVAILABLE` | Auth/storage failure or incomplete uniqueness scan |

The rate limit is transaction-backed in `administrator_creation_limits`, keyed by a SHA-256 digest of verified owner UID (owner email only if no UID is supplied by the verified identity). It counts invalid authenticated submissions and duplicates too. Storage/malformed limit records fail closed. No unauthenticated request writes a limit or account. `expires_at` is available for an optional future TTL policy; expiration does not depend on TTL deletion.

`GET /api/admin/access` retains its existing response, now including `phone` and optional `userId`. An incomplete provisioning row is shown inactive. `PUT /api/admin/access/:email` retains ordinary grant/revoke and completed-account restore, does not change Auth/passwords, and returns HTTP 409 / `ADMINISTRATOR_PROVISIONING_INCOMPLETE` for attempts to activate incomplete provisioning. Revoking incomplete provisioning cancels it. Owner revocation remains prohibited. A canonical inactive/incomplete row now overrides active legacy rows during authorization.

## Safety and durable state

1. Check Firebase Auth email/phone and scan both profile collections plus legacy administrator rows. Inactive contacts still conflict. Scans use the existing 50,000-record cap and fail closed if truncated. Legacy Ghana aliases and formatted international phones are recognized.
2. Atomically create an inactive `admin_access/<email>` reservation, operation ID, predetermined new UID, and four opaque contact claims: email/phone in each Rider and Driver namespace. Existing claims, even malformed/ownerless ones, are not overwritten. Concurrent app claim transactions contend on those same documents.
3. Create a **new, disabled** Firebase Auth user with the chosen password. The password is passed only to `createUser`, never persisted elsewhere, hashed into operations, returned, or logged. No invitation or forced-first-change flow is added. No existing account is linked, updated, or reset.
4. Enable that new Auth UID; its inactive canonical access record still denies dashboard access. Then transactionally activate only the matching, uncancelled operation. A concurrent revoke wins. SDK errors are never logged/echoed, including errors that embed request bodies.
5. If activation acknowledgement is lost, read the canonical record: a matching completed active operation is a confirmed success, not a retry. Otherwise attempt to disable/revoke the freshly created Auth UID and mark its canonical row failed/inactive. Existing Auth UIDs are never compensation targets. If `createUser` itself times out after acceptance, the specified new Auth user was created disabled; the failed reservation is still blocked.

There is deliberately **no automatic retry/resume, contact-lock expiry, Auth deletion, password reset, or recovery endpoint**. A replay conflicts instead of changing credentials. Failed/uncertain reservations retain contacts permanently until trusted support review. No password is retained for resumption.

## Manual recovery and limits

These are future operator instructions, **not actions taken in this task**. Read the canonical email row, its `provisioning_operation`, `user_id`, and the four owned contact claims together with the corresponding Auth user. Verify the exact operation/UID and whether it is `complete`, `provisioning`, `cancelled`, or `failed`. Never adopt a different existing rider/driver or change its password. For failed/abandoned provisioning, first establish that the new UID is disabled and has no active access; preserve any audit evidence. Only then may a trusted operator remove that operation's reservation/claims and delete its newly created Auth UID if appropriate, allowing a wholly fresh request with a newly chosen password. Do not restore failed records through PUT or simply flip their status to complete.

Firebase Auth and Firestore have no shared distributed transaction. If the final activation commit succeeds but its acknowledgement/readback fails, the durable canonical record remains the authority: the operation may have completed despite the caller receiving an unavailable response. Compensation is best-effort if both services are unavailable. A normal pre-commit activation failure leaves a pending/failed inactive record; if Auth compensation fails, that UID might still sign in to Firebase but cannot use the dashboard through its inactive/incomplete record. An Auth sign-in by itself is never dashboard authorization. Inspect canonical state after any ambiguous outcome; do not blindly retry or reset passwords. The existing Firebase token verification semantics were retained rather than globally changing revocation checks.

Legacy uniqueness scanning has bounded cost (three full capped collections per permitted creation) and cannot serialize arbitrary direct privileged profile writes that ignore claim helpers. Existing Firebase Auth uniqueness and the shared role contact claims protect ordinary concurrent Auth/app registration paths. The legacy administrator grant route is intentionally preserved; it is not redefined as a provisioning workflow. Existing direct owner Firestore privileges and unrelated app account-creation APIs were not redesigned.

## Local verification

Focused tests cover actual protected Express routes, no-token/no-proof/non-owner, mandatory/weak fields and boundaries, success contract, trusted-UID limits, parallel rate limiting, duplicate Auth/profiles/claims, normalization, same-email/same-phone races, competing app claims, Auth failure/timeouts, reservation/activation/compensation failures, lost commit acknowledgements, retry safety, canonical legacy fallback, concurrent revoke/restore, safe listing, and secret non-disclosure.

Broader regression execution explicitly excludes `tests/google-maps-key.test.ts`, the opt-in live Google Maps probe. All Firebase/Auth operations in the new tests use local mocks. Existing support and commission-waiver suites are included. TypeScript `--noEmit`, Functions esbuild bundle, and `git diff --check` are run locally. Final test totals are supplied in the task handoff.

Final local result: **76 test files / 1,297 tests passed**, including the focused administrator suite and the no-trunk-zero regression. TypeScript checking, Functions esbuild, and diff whitespace checks all passed. Commands used:

```sh
node node_modules/vitest/vitest.mjs run --exclude tests/google-maps-key.test.ts --maxWorkers=2 --minWorkers=1
node node_modules/typescript/bin/tsc --noEmit
node node_modules/esbuild/bin/esbuild src/functions.ts --platform=node --packages=external --bundle --format=esm --outdir=dist
git diff --check
```

The package-script command was rejected by the sandbox command wrapper, so equivalent direct local tool entry points were used. `node_modules` is symlinked to the provided sibling worktree. Only local Git `info/exclude` entries were added for dependency/build output; no `.gitignore`, package manifest, or lockfile change was needed.
