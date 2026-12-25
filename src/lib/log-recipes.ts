/**
 * The ways logs come in, as snippets to copy: the docs
 * show them with placeholders, an app's Logs tab with its own key. Facts
 * from each sender's own documentation, checked 8 Oct 2026.
 */

export interface RecipeBlock {
  /** What the block is, when a recipe has more than one. */
  label?: string;
  code: string;
}

export interface LogRecipe {
  /** The anchor on the docs page and the app's tab. */
  id: string;
  title: string;
  /** One clause: where it goes, or what it needs. */
  note?: string;
  blocks: RecipeBlock[];
}

export interface RecipeValues {
  /** The app's DSN key, or a placeholder. */
  key: string;
  /** The app's DSN, or a placeholder. */
  dsn: string;
  /** The host that takes events on this server. */
  host: string;
}

/** Every way in, the key and the address filled in. */
export function logRecipes({ key, dsn, host }: RecipeValues): LogRecipe[] {
  const base = `https://${host}`;
  return [
    {
      id: "statoss-sdk",
      title: "JavaScript and TypeScript: @statoss/sdk",
      note: "Version 0.4.0 or later.",
      blocks: [
        { code: "npm install @statoss/sdk" },
        {
          code: `import * as StatOSS from "@statoss/sdk";

StatOSS.init({ dsn: "${dsn}", logs: true });

StatOSS.logger.info("Order paid", { orderId: 7 });
StatOSS.logger.warn(StatOSS.logger.fmt\`Search took \${ms} ms\`);`,
        },
      ],
    },
    {
      id: "statoss-python",
      title: "Python: statoss",
      note: "Version 0.2.0 or later.",
      blocks: [
        { code: "pip install statoss" },
        {
          code: `import statoss

statoss.init(dsn="${dsn}", enable_logs=True)

statoss.logger.info("Order {order_id} paid", order_id=7)`,
        },
      ],
    },
    {
      id: "statoss-rust",
      title: "Rust: statoss",
      note: "Version 0.1.0 or later. The feature log takes the log crate.",
      blocks: [
        {
          code: "cargo add statoss --features tracing\ncargo add tracing tracing-subscriber",
        },
        {
          code: `use tracing_subscriber::prelude::*;

let _statoss = statoss::init(statoss::Options::new().dsn("${dsn}").logs(true));
tracing_subscriber::registry().with(statoss::tracing::layer()).init();

tracing::info!(order_id = 7, "Order paid");`,
        },
      ],
    },
    {
      id: "sentry-javascript",
      title: "Sentry's JavaScript SDKs",
      note: "Version 9.41.0 or later. Before 10.71.0, add enableLogs: true.",
      blocks: [
        {
          code: `import * as Sentry from "@sentry/node";

Sentry.init({ dsn: "${dsn}" });

Sentry.logger.info("Order paid", { orderId: 7 });`,
        },
      ],
    },
    {
      id: "sentry-python",
      title: "Sentry's Python SDK",
      note: "sentry-sdk 2.35.0 or later. Before 2.68.0, add enable_logs=True.",
      blocks: [
        {
          code: `import sentry_sdk

sentry_sdk.init(dsn="${dsn}")

sentry_sdk.logger.info("Order {order_id} paid", order_id=7)`,
        },
      ],
    },
    {
      id: "opentelemetry",
      title: "OpenTelemetry SDKs",
      note: "Python also needs opentelemetry-exporter-otlp-proto-http.",
      blocks: [
        {
          code: `OTEL_LOGS_EXPORTER=otlp
OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=${base}/v1/logs
OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_LOGS_HEADERS=Authorization=Bearer%20${key}`,
        },
      ],
    },
    {
      id: "collector",
      title: "OpenTelemetry Collector",
      note: "Before Collector 0.144.0 the exporter is named otlphttp.",
      blocks: [
        {
          code: `exporters:
  otlp_http/statoss:
    endpoint: ${base}
    headers:
      Authorization: "Bearer ${key}"

service:
  pipelines:
    logs:
      receivers: [otlp]
      exporters: [otlp_http/statoss]`,
        },
      ],
    },
    {
      id: "vercel",
      title: "Vercel",
      note: "Pro and Enterprise. Team Settings, Drains, Add Drain: Logs, Custom Endpoint.",
      blocks: [
        {
          code: `Endpoint  ${base}/logs
Format    NDJSON
Header    Authorization: Bearer ${key}`,
        },
      ],
    },
    {
      id: "fly",
      title: "Fly.io",
      note: "Fly's log shipper, as an app of its own.",
      blocks: [
        {
          code: `fly launch --no-deploy --image ghcr.io/superfly/fly-log-shipper:latest
fly secrets set ORG=<org> ACCESS_TOKEN="$(fly tokens create readonly <org>)"
fly secrets set HTTP_URL=${base}/logs HTTP_TOKEN=${key}
# Delete [http_service] from fly.toml, then:
fly deploy --no-public-ips`,
        },
      ],
    },
    {
      id: "cloudflare",
      title: "Cloudflare Workers",
      note: "Observability, Destinations, Add destination: type Logs.",
      blocks: [
        {
          label: "Destination",
          code: `OTLP endpoint  ${base}/v1/logs
Header         Authorization: Bearer ${key}`,
        },
        {
          label: "wrangler.jsonc",
          code: `"observability": {
  "logs": {
    "enabled": true,
    "destinations": ["statoss"]
  }
}`,
        },
      ],
    },
    {
      id: "heroku",
      title: "Heroku",
      note: "Cedar apps.",
      blocks: [
        {
          code: `heroku drains:add https://statoss:${key}@${host}/logs/heroku -a <app>`,
        },
      ],
    },
    {
      id: "json",
      title: "JSON over HTTPS",
      note: "One object, a JSON array, or NDJSON.",
      blocks: [
        {
          code: `curl ${base}/logs \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"level": "error", "message": "Card declined", "service": "checkout", "orderId": 7}'`,
        },
      ],
    },
  ];
}

/** The placeholders the docs show. */
export function placeholderValues(host: string): RecipeValues {
  return {
    key: "<key>",
    dsn: `https://<key>@${host}/<app number>`,
    host,
  };
}
