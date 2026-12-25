import { appSchemas, openApiDocument, schemas } from "@/lib/openapi";
import { issueSchemas } from "@/lib/openapi-issues";
import { logSchemas } from "@/lib/openapi-logs";
import { appsApiSchemas, onCallSchemas } from "@/lib/openapi-apps";

/**
 * The API reference, rendered from the OpenAPI document so it cannot
 * describe an endpoint the server does not have. One block per operation:
 * method and path, the words, the parameters, the body's fields, a curl
 * that works once the ids are filled in, and what comes back.
 */

type Schema = Record<string, unknown>;

/** Every component a reference can name; the document holds only those it uses. */
const COMPONENTS: Record<string, Schema> = {
  ...schemas,
  ...appSchemas,
  ...issueSchemas,
  ...logSchemas,
  ...appsApiSchemas,
  ...onCallSchemas,
};

/** Follows a $ref into the components, or returns the schema itself. */
function resolve(schema: Schema | undefined): Schema {
  if (!schema) return {};
  const ref = schema.$ref;
  if (typeof ref === "string") {
    const name = ref.split("/").pop() ?? "";
    return COMPONENTS[name] ?? {};
  }
  if (Array.isArray(schema.oneOf)) {
    const real = (schema.oneOf as Schema[]).find((p) => p.type !== "null");
    return real ? resolve(real) : {};
  }
  return schema;
}

function refName(schema: Schema | undefined): string | null {
  const ref = schema?.$ref;
  return typeof ref === "string" ? (ref.split("/").pop() ?? null) : null;
}

/** "string", "number", "Monitor[]", "object, or null". */
function typeOf(schema: Schema): string {
  const name = refName(schema);
  if (name) return name;
  if (Array.isArray(schema.oneOf)) {
    const parts = schema.oneOf as Schema[];
    const real = parts.find((p) => p.type !== "null");
    return `${real ? typeOf(real) : "any"}${parts.some((p) => p.type === "null") ? ", or null" : ""}`;
  }
  const types = Array.isArray(schema.type)
    ? (schema.type as string[])
    : typeof schema.type === "string"
      ? [schema.type]
      : ["object"];
  const orNull = types.includes("null");
  const base = types.find((t) => t !== "null") ?? "object";
  if (base === "array") {
    const items = schema.items as Schema | undefined;
    return `${items ? typeOf(items) : "any"}[]${orNull ? ", or null" : ""}`;
  }
  const options = Array.isArray(schema.enum)
    ? ` (${schema.enum.join(", ")})`
    : "";
  return `${base}${options}${orNull ? ", or null" : ""}`;
}

function Fields({ schema, required }: { schema: Schema; required?: string[] }) {
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const must = new Set(
    (schema.required as string[] | undefined) ?? required ?? [],
  );
  const entries = Object.entries(properties);
  if (entries.length === 0) return null;
  return (
    <div className="overflow-x-auto">
      <table>
        <tbody>
          {entries.map(([name, prop]) => {
            const inner = resolve(prop);
            const nested = (inner.properties ?? {}) as Record<string, Schema>;
            return (
              <tr key={name}>
                <td className="whitespace-nowrap">
                  <code>{name}</code>
                  {must.has(name) && (
                    <span className="text-fail ml-1 text-[11px]">required</span>
                  )}
                </td>
                <td className="text-muted text-[13px] whitespace-nowrap">
                  {typeOf(prop)}
                </td>
                <td className="text-muted">
                  {String(prop.description ?? inner.description ?? "")}
                  {Object.keys(nested).length > 0 && !refName(prop) && (
                    <span className="mt-1 block text-[13px]">
                      {Object.entries(nested)
                        .map(([k, v]) => `${k}: ${String(v.description ?? "")}`)
                        .join(" ")}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// One tone for every method: the colours mean check results, not verbs.
const METHOD_TONE: Record<string, string> = {
  get: "bg-bg-sunken text-ink",
  post: "bg-bg-sunken text-ink",
  put: "bg-bg-sunken text-ink",
  patch: "bg-bg-sunken text-ink",
  delete: "bg-bg-sunken text-ink",
};

interface Operation {
  tags?: string[];
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Array<Record<string, unknown>>;
  requestBody?: {
    content?: Record<string, { schema?: Schema; example?: unknown }>;
  };
  responses?: Record<
    string,
    {
      description?: string;
      content?: { "application/json"?: { schema?: Schema; example?: unknown } };
    }
  >;
}

function curlFor(
  base: string,
  method: string,
  path: string,
  example: unknown,
  /** A body that is a file, not JSON: its content type. */
  file?: string,
): string {
  const filled = path
    .replace("{pageId}", "PAGE_ID")
    .replace("{monitorId}", "MONITOR_ID")
    .replace("{incidentId}", "INCIDENT_ID")
    .replace("{deployId}", "DEPLOY_ID")
    .replace("{app}", "APP")
    .replace("{changeId}", "CHANGE_ID")
    .replace("{key}", "KEY")
    .replace("{ruleId}", "RULE_ID")
    .replace("{dashboardId}", "DASHBOARD_ID")
    .replace("{destinationId}", "DESTINATION_ID")
    .replace("{subscriberId}", "SUBSCRIBER_ID")
    .replace("{invitationId}", "INVITATION_ID")
    .replace("{memberId}", "MEMBER_ID")
    .replace("{keyId}", "KEY_ID")
    .replace("{alertId}", "ALERT_ID");
  const lines = [
    `curl ${method === "get" ? "" : `-X ${method.toUpperCase()} `}${base}${filled} \\`,
  ];
  if (file) {
    lines.push(`  -H "Authorization: Bearer sk_..." \\`);
    lines.push(`  -H "Content-Type: ${file}" \\`);
    lines.push(`  --data-binary @image`);
    return lines.join("\n");
  }
  lines.push(
    `  -H "Authorization: Bearer sk_..."${example !== undefined ? " \\" : ""}`,
  );
  if (example !== undefined) {
    lines.push(`  -H "Content-Type: application/json" \\`);
    lines.push(`  -d '${JSON.stringify(example)}'`);
  }
  return lines.join("\n");
}

function OperationBlock({
  base,
  method,
  path,
  op,
  shared,
}: {
  base: string;
  method: string;
  path: string;
  op: Operation;
  shared: Array<Record<string, unknown>>;
}) {
  const params = [...shared, ...(op.parameters ?? [])];
  const content = op.requestBody?.content ?? {};
  const body = content["application/json"];
  const file = body ? undefined : Object.keys(content)[0];
  const bodySchema = body ? resolve(body.schema) : null;
  const ok = Object.entries(op.responses ?? {}).find(([code]) =>
    code.startsWith("2"),
  );
  const okBody = ok?.[1].content?.["application/json"];
  const errorCodes = Object.keys(op.responses ?? {}).filter(
    (c) => !c.startsWith("2"),
  );
  return (
    <section id={op.operationId} className="border-rule border-t pt-6">
      <h3 className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span
          className={`rounded px-1.5 py-0.5 font-mono text-[11.5px] tracking-wide uppercase ${METHOD_TONE[method] ?? ""}`}
        >
          {method}
        </span>
        {/* Breaks after a slash on a phone rather than pushing the page wide. */}
        <code className="min-w-0 text-[14px] [overflow-wrap:anywhere]">
          {path}
        </code>
        <span className="text-muted text-[14px] font-normal">{op.summary}</span>
      </h3>
      {op.description && <p>{op.description}</p>}
      {params.length > 0 && (
        <div className="overflow-x-auto">
          <table>
            <tbody>
              {params.map((p) => (
                <tr key={String(p.name)}>
                  <td className="whitespace-nowrap">
                    <code>{String(p.name)}</code>
                    <span className="text-muted ml-1 text-[11px]">
                      {String(p.in)}
                    </span>
                  </td>
                  <td className="text-muted">{String(p.description ?? "")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {bodySchema && (
        <>
          <p className="text-ink mt-4 text-[13.5px] font-medium">Body</p>
          <Fields schema={bodySchema} />
        </>
      )}
      <pre>
        <code>{curlFor(base, method, path, body?.example, file)}</code>
      </pre>
      {ok && (
        <>
          <p className="text-ink mt-4 text-[13.5px] font-medium">
            {ok[0]}: {ok[1].description}
            {okBody && refName(okBody.schema)
              ? ` (${refName(okBody.schema)})`
              : ""}
          </p>
          {okBody?.example !== undefined && (
            <pre>
              <code>{JSON.stringify(okBody.example, null, 2)}</code>
            </pre>
          )}
        </>
      )}
      {errorCodes.length > 0 && (
        <p className="text-[13.5px]">
          Errors:{" "}
          {errorCodes
            .map((c) => `${c} ${op.responses?.[c]?.description ?? ""}`)
            .join("; ")}
        </p>
      )}
    </section>
  );
}

/** A tag's section id: "Alert rules" is alert-rules. */
function tagId(name: string): string {
  return name.toLowerCase().replaceAll(" ", "-");
}

/** The reference's sections, one per tag of the OpenAPI document, for the page's contents. */
export function apiSections(): Array<{ id: string; label: string }> {
  return openApiDocument().tags.map((tag) => ({
    id: tagId(tag.name),
    label: tag.name,
  }));
}

export function ApiReference() {
  const doc = openApiDocument();
  const base = doc.servers[0].url;
  const paths = doc.paths as Record<string, Record<string, unknown>>;
  const byTag = new Map<
    string,
    Array<{
      method: string;
      path: string;
      op: Operation;
      shared: Array<Record<string, unknown>>;
    }>
  >();
  for (const [path, item] of Object.entries(paths)) {
    const shared =
      (item.parameters as Array<Record<string, unknown>> | undefined) ?? [];
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      const op = item[method] as Operation | undefined;
      if (!op) continue;
      const tag = op.tags?.[0] ?? "Other";
      const list = byTag.get(tag) ?? [];
      list.push({ method, path, op, shared });
      byTag.set(tag, list);
    }
  }
  return (
    <>
      {doc.tags.map((tag) => (
        <section key={tag.name} id={tagId(tag.name)}>
          <h2>{tag.name}</h2>
          <p>{tag.description}</p>
          <div className="mt-6 space-y-8">
            {(byTag.get(tag.name) ?? []).map((entry) => (
              <OperationBlock
                key={`${entry.method} ${entry.path}`}
                base={base}
                method={entry.method}
                path={entry.path}
                op={entry.op}
                shared={entry.shared}
              />
            ))}
          </div>
        </section>
      ))}
      <section id="resources">
        <h2>Resources</h2>
        <p>
          The shapes the API sends. Times are ISO 8601 in UTC; ids are stable
          for the life of the thing.
        </p>
        {[
          "Page",
          "Monitor",
          "Incident",
          "Update",
          "Deploy",
          "Domain",
          "Access",
          ...("/apps" in paths
            ? [
                "App",
                "AppDetail",
                "AppKey",
                "AppSchema",
                "SchemaPlan",
                "SchemaChange",
                "AlertRule",
                "Dashboard",
                "Widget",
                "WidgetQuery",
                "WidgetData",
                "DashboardPlan",
              ]
            : []),
          ...("/issues" in paths
            ? ["Issue", "EventRow", "Release", "SourceMapBundle"]
            : []),
          ...("/pages/{pageId}/on-call" in paths
            ? ["Alert", "AlertDetail", "OnCall"]
            : []),
          "AlertDestination",
          "AlertSettings",
          "Subscriber",
          "Team",
          "ApiKey",
          "Key",
          "Error",
        ].map((name) => (
          <div key={name} className="mt-6">
            <h3 id={`resource-${name.toLowerCase()}`}>{name}</h3>
            <Fields schema={COMPONENTS[name]} />
          </div>
        ))}
      </section>
    </>
  );
}
