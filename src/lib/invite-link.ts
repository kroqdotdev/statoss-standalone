/**
 * An invitation carried through sign-in and sign-up, so a person lands on
 * it again afterwards. Only an id is carried, never a path, so the value
 * cannot send anyone elsewhere.
 */
export function inviteId(value: unknown): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(v) ? v : null;
}

/** The header a sign-up without mail names its invitation in. */
export const INVITE_HEADER = "x-statoss-invite";

export function invitePath(id: string): string {
  return `/invite/${id}`;
}
