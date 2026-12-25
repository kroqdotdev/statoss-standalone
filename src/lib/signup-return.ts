/*
 * Where the confirmation link from a new account lands. Shared by the
 * sign-up form and its test, so it imports only the helpers that import
 * nothing.
 */

import { oauthParam } from "./oauth-return";

/**
 * The login page with the notice for a good link, and what the person was
 * on their way to. The login page sends the signed-in person on: to the
 * invitation, else the app's consent page, else the app. An invitation and a consent page never mix; the invitation wins.
 */
export function verifiedCallback({
  invite = null,
  oauth = null,
}: {
  invite?: string | null;
  /** A consent page path from oauthReturn. */
  oauth?: string | null;
}): string {
  return `/login?notice=verified${invite ? `&invite=${invite}` : oauth ? `&${oauthParam(oauth)}` : ""}`;
}
