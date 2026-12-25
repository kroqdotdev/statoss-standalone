import {
  authInfo,
  handleSentry,
  sentryCaller,
  sentryJson,
} from "@/lib/sentry-api";

/** sentry-cli info: the API's version and the scopes of the key. */
export function GET(request: Request) {
  return handleSentry(() => sentryJson(authInfo(sentryCaller(request, false))));
}
