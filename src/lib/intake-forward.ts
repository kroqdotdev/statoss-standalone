/**
 * Events and log lines sent to the app's own address, passed on to the
 * intake. An installation then needs one address for everything, whatever
 * proxy is in front of it: a DSN is `https://<key>@<the app's host>/<number>`.
 * The Caddy of docker-compose.yml sends these paths to the intake itself.
 *
 * INTAKE_INTERNAL_URL is where the server reaches the intake; unset, the
 * paths are not the app's.
 */
const PATHS =
  /^\/(?:api\/\d{1,10}\/(?:envelope|store)|v1\/logs|logs|logs\/heroku)\/?$/;

export function intakeTarget(
  pathname: string,
  search: string,
  base = process.env.INTAKE_INTERNAL_URL,
): URL | null {
  if (!base || !PATHS.test(pathname)) return null;
  // Without the closing slash, which the intake takes either way: Next would
  // answer a rewrite to one with a redirect.
  return new URL(`${pathname.replace(/\/$/, "")}${search}`, base);
}
