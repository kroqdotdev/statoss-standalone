/** In development a link a mail carries is also logged, so the flow works without email. */
export function logLinkInDev(kind: string, url: string): void {
  if (process.env.NODE_ENV !== "production")
    console.log(`[auth] ${kind} link: ${url}`);
}
