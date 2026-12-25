import type { AlertSeverity } from "@/db/schema";

/**
 * Sentry's webhooks, from an internal integration (issue alerts, metric
 * alerts, issue changes) or the older WebHooks plugin, sent to a source's
 * URL. A Sentry issue is one alert, opened again when it comes back;
 * a metric alert is one alert per Sentry incident.
 * https://docs.sentry.io/organization/integrations/integration-platform/webhooks/
 */

export type SentryReading =
  | {
      kind: "trigger";
      dedupKey: string;
      summary: string;
      severity: AlertSeverity;
      affected: string | null;
      details: Record<string, unknown>;
    }
  | { kind: "resolve"; dedupKey: string }
  | { kind: "ignore" };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function idOf(v: unknown): string | undefined {
  return typeof v === "number" ? String(v) : str(v);
}

/** Sentry's levels as severities: fatal pages hardest, debug least. */
export function severityOfLevel(level: unknown): AlertSeverity {
  switch (level) {
    case "fatal":
      return "critical";
    case "warning":
      return "warning";
    case "info":
    case "debug":
      return "info";
    default:
      return "error";
  }
}

function link(url: string | undefined): Record<string, unknown> {
  return url ? { links: [{ href: url, text: "Open in Sentry" }] } : {};
}

/** Reads one webhook by its Sentry-Hook-Resource header, or the plugin's shape without one. */
export function readSentry(
  resource: string | null,
  body: unknown,
): SentryReading | { error: string } {
  if (!isObject(body)) return { error: "The body is not a JSON object." };
  const action = str(body.action);
  const data = isObject(body.data) ? body.data : null;
  switch (resource) {
    case "event_alert": {
      const event = data && isObject(data.event) ? data.event : null;
      const issue = event ? idOf(event.issue_id) : undefined;
      if (!event || !issue) return { error: "data.event.issue_id is missing." };
      return {
        kind: "trigger",
        dedupKey: `issue:${issue}`,
        summary: str(event.title) ?? "Sentry issue",
        severity: severityOfLevel(event.level),
        affected: str(event.culprit) ?? null,
        details: {
          details: {
            ...(str(data?.triggered_rule)
              ? { rule: data?.triggered_rule }
              : {}),
            ...(str(event.level) ? { level: event.level } : {}),
            ...(str(event.environment)
              ? { environment: event.environment }
              : {}),
          },
          ...link(str(event.web_url)),
        },
      };
    }
    case "metric_alert": {
      const metric =
        data && isObject(data.metric_alert) ? data.metric_alert : null;
      const id = metric ? idOf(metric.id) : undefined;
      if (!metric || !id) return { error: "data.metric_alert.id is missing." };
      if (action === "resolved")
        return { kind: "resolve", dedupKey: `metric:${id}` };
      if (action !== "critical" && action !== "warning")
        return { kind: "ignore" };
      const rule = isObject(metric.alert_rule)
        ? str(metric.alert_rule.name)
        : undefined;
      return {
        kind: "trigger",
        dedupKey: `metric:${id}`,
        summary: str(data?.description_title) ?? rule ?? "Sentry metric alert",
        severity: action === "critical" ? "critical" : "warning",
        affected: rule ?? null,
        details: {
          ...(str(data?.description_text)
            ? { description: data?.description_text }
            : {}),
          ...link(str(data?.web_url)),
        },
      };
    }
    case "issue": {
      const issue = data && isObject(data.issue) ? data.issue : null;
      const id = issue ? idOf(issue.id) : undefined;
      if (!issue || !id) return { error: "data.issue.id is missing." };
      if (
        action === "resolved" ||
        action === "archived" ||
        action === "ignored"
      )
        return { kind: "resolve", dedupKey: `issue:${id}` };
      if (action !== "created" && action !== "unresolved")
        return { kind: "ignore" };
      const project = isObject(issue.project)
        ? str(issue.project.slug)
        : undefined;
      return {
        kind: "trigger",
        dedupKey: `issue:${id}`,
        summary: str(issue.title) ?? "Sentry issue",
        severity: severityOfLevel(issue.level),
        affected: str(issue.culprit) ?? project ?? null,
        details: {
          details: {
            ...(str(issue.shortId) ? { issue: issue.shortId } : {}),
            ...(project ? { project } : {}),
            ...(action === "unresolved" ? { regression: "yes" } : {}),
          },
          ...link(str(issue.web_url)),
        },
      };
    }
    case null: {
      // The WebHooks plugin: the issue's id, its message and its URL at the top.
      const id = idOf(body.id);
      if (!id || (!str(body.message) && !str(body.culprit)))
        return { error: "Not a Sentry webhook." };
      return {
        kind: "trigger",
        dedupKey: `issue:${id}`,
        summary: str(body.message) ?? str(body.culprit) ?? "Sentry issue",
        severity: severityOfLevel(body.level),
        affected: str(body.culprit) ?? str(body.project_slug) ?? null,
        details: {
          details: {
            ...(str(body.project_name) ? { project: body.project_name } : {}),
            ...(str(body.level) ? { level: body.level } : {}),
          },
          ...link(str(body.url)),
        },
      };
    }
    default:
      // installation, comment, error and the rest say nothing to page about.
      return { kind: "ignore" };
  }
}
