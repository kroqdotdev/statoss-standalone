import { env } from "./env";

/** The steps that upload an app's source maps, with sentry-cli, for copying. */
export function sourceMapSteps(slug: string): string {
  return `export SENTRY_URL=${env.appUrl.replace(/\/$/, "")}
export SENTRY_AUTH_TOKEN=<an API key with write access>
npx @sentry/cli sourcemaps inject ./dist
npx @sentry/cli sourcemaps upload --org statoss --project ${slug} ./dist`;
}
