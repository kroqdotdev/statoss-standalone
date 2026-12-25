import type { Values } from "./args.ts";
import { appFor, connect, ORG, slugOf, type Io } from "./context.ts";
import { CliError } from "./errors.ts";

/**
 * Releases and deploys through the Sentry-compatible API, as sentry-cli
 * 2 sends them.
 */

const VERSION_MAX = 200;

function versionOf(raw: string): string {
  const v = raw.trim();
  if (!v) throw new CliError("Name the release's version.");
  if (v.length > VERSION_MAX)
    throw new CliError(`A version is at most ${VERSION_MAX} characters.`);
  return v;
}

export async function releasesNew(
  version: string,
  values: Values,
  io: Io,
): Promise<number> {
  const v = versionOf(version);
  const { app } = await appFor(values, io, true);
  const client = connect(values, io);
  const slug = await slugOf(client, app!);
  await client.request(
    "POST",
    `/api/0/projects/${ORG}/${encodeURIComponent(slug)}/releases/`,
    { json: { version: v }, idempotent: true },
  );
  io.out(`Made release ${v} of ${slug}.`);
  return 0;
}

export async function releasesFinalize(
  version: string,
  values: Values,
  io: Io,
): Promise<number> {
  const v = versionOf(version);
  const { app } = await appFor(values, io, false);
  const client = connect(values, io);
  const slug = app ? await slugOf(client, app) : null;
  // The server's clock says when, so a build machine's does not.
  await client.request(
    "PUT",
    slug
      ? `/api/0/projects/${ORG}/${encodeURIComponent(slug)}/releases/${encodeURIComponent(v)}/`
      : `/api/0/organizations/${ORG}/releases/${encodeURIComponent(v)}/`,
    { json: {}, idempotent: true },
  );
  io.out(`Finalized release ${v}${slug ? ` of ${slug}` : ""}.`);
  return 0;
}

export async function releasesDeploy(
  version: string,
  values: Values,
  io: Io,
): Promise<number> {
  const v = versionOf(version);
  const environment = values.env?.trim();
  if (!environment)
    throw new CliError("Name the deploy's environment with --env.");
  const { app } = await appFor(values, io, false);
  const client = connect(values, io);
  const slug = app ? await slugOf(client, app) : null;
  const name = values.name?.trim();
  await client.request(
    "POST",
    `/api/0/organizations/${ORG}/releases/${encodeURIComponent(v)}/deploys/`,
    {
      json: {
        environment,
        ...(name ? { name } : {}),
        ...(slug ? { projects: [slug] } : {}),
      },
    },
  );
  io.out(`Recorded the deploy of ${v} to ${environment}.`);
  return 0;
}
