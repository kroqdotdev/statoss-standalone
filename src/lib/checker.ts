// The app's default for private addresses, before the checks use the guard.
import "./net";
import { runCheck as run } from "../../prober/check.mjs";
import type { CheckOutcome, CheckSpec } from "../../prober/check.mjs";
import {
  DEFAULT_CERTIFICATE_WARN_DAYS,
  DEFAULT_DOMAIN_WARN_DAYS,
  parseHeaders,
  SMTP_STARTTLS_PORTS,
  type RequestColumns,
} from "./monitor-types";

export type { CheckOutcome, CheckSpec };
export * from "./monitor-types";

export function monitorSpec(m: RequestColumns): CheckSpec {
  switch (m.type) {
    case "tcp":
      return {
        type: "tcp",
        url: m.url,
        port: m.port,
        ...(m.keyword ? { keyword: m.keyword } : {}),
      };
    case "dns":
      return {
        type: "dns",
        url: m.url,
        dnsType: m.dnsType ?? "A",
        dnsExpect: m.dnsExpect,
      };
    case "ping":
      return { type: "ping", url: m.url };
    case "certificate":
      return {
        type: "certificate",
        url: m.url,
        port: m.port ?? 443,
        warnDays: m.warnDays ?? DEFAULT_CERTIFICATE_WARN_DAYS,
        ...(SMTP_STARTTLS_PORTS.has(m.port ?? 443)
          ? { starttls: "smtp" as const }
          : {}),
      };
    case "domain":
      return {
        type: "domain",
        url: m.url,
        warnDays: m.warnDays ?? DEFAULT_DOMAIN_WARN_DAYS,
      };
    default:
      return {
        type: "http",
        url: m.url,
        method: m.method,
        headers: parseHeaders(m.headers),
        body: m.body,
        expectStatus: m.expectStatus,
        keyword: m.keyword,
        keywordMode: m.keywordMode,
      };
  }
}

/**
 * A check as this server runs it: with the timeout and the user agent of
 * the settings checkTimeoutSeconds and userAgent, which the caller reads.
 * The prober gets them in the spec, so every place runs it alike.
 */
export function withCheckSettings(
  spec: CheckSpec,
  settings: { timeoutSeconds: number; userAgent: string },
): CheckSpec {
  const ua = settings.userAgent.trim();
  return {
    ...spec,
    timeoutMs: settings.timeoutSeconds * 1000,
    ...(ua !== "" && (spec.type ?? "http") === "http" ? { userAgent: ua } : {}),
  };
}

export const runCheck: (spec: CheckSpec) => Promise<CheckOutcome> = run;
