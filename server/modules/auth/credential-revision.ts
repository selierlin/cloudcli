/**
 * Compares the revision carried by a session token with the user's current
 * revision.
 *
 * Tokens issued before revisions existed carry no claim; they are treated as
 * revision 0 so enabling the check invalidates them once (a single re-login).
 * A missing user revision also fails closed.
 */
export function isTokenRevisionCurrent(
  tokenRevision: unknown,
  userRevision: unknown
): boolean {
  return Number(tokenRevision ?? 0) === Number(userRevision ?? 0);
}
