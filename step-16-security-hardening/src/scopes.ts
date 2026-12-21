/**
 * What a connection may do (step 16). The user grants these when they connect an app:
 *
 *   read    see the company's data
 *   write   add to it: orders, drafts, reports
 *   admin   run the company: members, settings, policies, imports
 *
 * A scope limits the APP, the role limits the PERSON, and both must allow a call (guard.ts).
 */
export const SCOPES = { read: "stockroom:read", write: "stockroom:write", admin: "stockroom:admin" } as const;
