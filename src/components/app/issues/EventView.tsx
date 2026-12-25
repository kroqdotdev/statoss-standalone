import type {
  StoredBreadcrumb,
  StoredEvent,
  StoredException,
  StoredFrame,
} from "../../../../intake/event";
import { LocalTime } from "@/components/LocalTime";

/**
 * One stored event, as the issue page and the sample show it: the
 * exception with its stack (in-app frames open, the rest folded), or the
 * message; breadcrumbs, the last few inline and the rest folded; then the
 * request, the user, contexts, tags, extra data and why it grouped. Plain
 * details elements fold, so it needs no script.
 */

const INLINE_BREADCRUMBS = 8;

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="border-rule border-t pt-5">
      <h2 className="text-[15px] font-medium">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Pairs({ rows }: { rows: [string, React.ReactNode][] }) {
  const shown = rows.filter(
    ([, v]) => v !== "" && v !== null && v !== undefined,
  );
  if (shown.length === 0) return null;
  return (
    <dl className="grid grid-cols-[minmax(7rem,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13.5px]">
      {shown.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 font-mono text-[12.5px] break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Any JSON value as indented text, for data with no fixed shape. */
function Json({ value }: { value: unknown }) {
  return (
    <pre className="bg-bg-sunken max-h-80 overflow-auto rounded px-3 py-2 font-mono text-[12px] leading-relaxed">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function plain(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function frameLabel(f: StoredFrame): string {
  return f.file || f.module || f.path || "<unknown>";
}

function Frame({ frame }: { frame: StoredFrame }) {
  const where = (
    <span className="flex flex-wrap items-baseline gap-x-2 font-mono text-[12.5px]">
      <span className={frame.inApp ? "font-medium" : ""}>
        {frameLabel(frame)}
      </span>
      {frame.function && <span>in {frame.function}</span>}
      {frame.line !== null && (
        <span className="text-muted">
          line {frame.line}
          {frame.column !== null ? `:${frame.column}` : ""}
        </span>
      )}
    </span>
  );
  // A frame a source map placed: where it was in the minified file.
  const m = frame.minified;
  const minified = m && (
    <p className="text-muted px-3 pb-1.5 font-mono text-[11.5px] break-all">
      Minified: {m.path.slice(m.path.lastIndexOf("/") + 1) || m.path}
      {m.line !== null
        ? ` line ${m.line}${m.column !== null ? `:${m.column}` : ""}`
        : ""}
      {m.function ? ` in ${m.function}` : ""}
    </p>
  );
  const lines = [
    ...(frame.preContext ?? []),
    ...(frame.contextLine !== undefined ? [frame.contextLine] : []),
    ...(frame.postContext ?? []),
  ];
  const first =
    frame.line !== null ? frame.line - (frame.preContext?.length ?? 0) : null;
  const vars = frame.vars && Object.keys(frame.vars).length > 0;
  if (lines.length === 0 && !vars)
    return (
      <div>
        <div className="px-3 py-1.5">{where}</div>
        {minified}
      </div>
    );
  return (
    <details open={frame.inApp} className="group">
      <summary className="sheet-row cursor-pointer list-none px-3 py-1.5">
        {where}
      </summary>
      {minified}
      {lines.length > 0 && (
        <pre className="bg-bg-sunken overflow-x-auto py-1.5 font-mono text-[12px] leading-relaxed">
          {lines.map((text, i) => {
            const n = first !== null ? first + i : null;
            const here = n !== null && n === frame.line;
            return (
              <span
                key={i}
                className={`block px-3 ${here ? "bg-fail-tint" : ""}`}
              >
                <span className="text-muted mr-4 inline-block w-10 text-right select-none">
                  {n ?? ""}
                </span>
                {text}
              </span>
            );
          })}
        </pre>
      )}
      {vars && (
        <div className="px-3 py-2">
          <Json value={frame.vars} />
        </div>
      )}
    </details>
  );
}

/** Frames newest first; library frames between app frames fold together. */
function Frames({ frames }: { frames: StoredFrame[] }) {
  const newest = [...frames].reverse();
  const blocks: (StoredFrame | StoredFrame[])[] = [];
  const anyInApp = newest.some((f) => f.inApp);
  for (const f of newest) {
    const last = blocks[blocks.length - 1];
    if (anyInApp && !f.inApp) {
      if (Array.isArray(last)) last.push(f);
      else blocks.push([f]);
    } else blocks.push(f);
  }
  return (
    // On the sheet's white, so a frame under the pointer shows as paper.
    <div className="border-rule bg-bg-raised divide-y divide-[var(--rule)] overflow-hidden rounded-lg border">
      {blocks.map((b, i) =>
        Array.isArray(b) ? (
          <details key={i}>
            <summary className="text-muted sheet-row cursor-pointer px-3 py-1.5 text-[12.5px]">
              {b.length === 1
                ? "1 library frame"
                : `${b.length} library frames`}
            </summary>
            <div className="divide-y divide-[var(--rule)]">
              {b.map((f, j) => (
                <Frame key={j} frame={f} />
              ))}
            </div>
          </details>
        ) : (
          <Frame key={i} frame={b} />
        ),
      )}
    </div>
  );
}

function Exception({ ex, first }: { ex: StoredException; first: boolean }) {
  const handled = ex.mechanism?.handled;
  return (
    <div className={first ? "" : "mt-6"}>
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-[15px] font-medium">{ex.type || "Error"}</span>
        {ex.mechanism && (
          <span className="text-muted text-[12.5px]">
            {ex.mechanism.type}
            {handled === false ? ", unhandled" : handled ? ", handled" : ""}
          </span>
        )}
      </p>
      {ex.value && (
        <p className="mt-1 font-mono text-[13px] break-words whitespace-pre-wrap">
          {ex.value}
        </p>
      )}
      {ex.frames.length > 0 && (
        <div className="mt-3">
          <Frames frames={ex.frames} />
        </div>
      )}
    </div>
  );
}

function Crumb({ c, now }: { c: StoredBreadcrumb; now: number }) {
  const data =
    c.data && Object.keys(c.data).length > 0 ? JSON.stringify(c.data) : "";
  return (
    <tr className="border-rule border-t align-top">
      <td className="text-muted py-1.5 pr-3 font-mono text-[12px] whitespace-nowrap tabular-nums">
        {c.timestamp ? (
          <LocalTime ts={Date.parse(c.timestamp)} style="clock" now={now} />
        ) : (
          ""
        )}
      </td>
      <td className="text-muted py-1.5 pr-3 text-[12.5px] whitespace-nowrap">
        {c.category || c.type}
      </td>
      <td className="py-1.5 font-mono text-[12.5px] break-all">
        {c.message}
        {c.message && data ? " " : ""}
        {data && <span className="text-muted">{data}</span>}
      </td>
    </tr>
  );
}

function Breadcrumbs({
  crumbs,
  now,
}: {
  crumbs: StoredBreadcrumb[];
  now: number;
}) {
  const latest = [...crumbs].reverse();
  const head = latest.slice(0, INLINE_BREADCRUMBS);
  const rest = latest.slice(INLINE_BREADCRUMBS);
  const table = (rows: StoredBreadcrumb[], offset: number) => (
    <table className="w-full table-fixed text-left">
      <colgroup>
        <col className="w-24" />
        <col className="w-28" />
        <col />
      </colgroup>
      <tbody>
        {rows.map((c, i) => (
          <Crumb key={offset + i} c={c} now={now} />
        ))}
      </tbody>
    </table>
  );
  return (
    <div>
      {table(head, 0)}
      {rest.length > 0 && (
        <details className="mt-1">
          <summary className="text-muted cursor-pointer py-1.5 text-[13px]">
            {rest.length} earlier
          </summary>
          {table(rest, head.length)}
        </details>
      )}
    </div>
  );
}

const RULES: Record<string, string> = {
  fingerprint: "The SDK's fingerprint",
  in_app_frames: "The app's own stack frames",
  frames: "The stack frames",
  exception: "The exception's type and value",
  message: "The message",
  title: "The title",
};

export function EventView({ event, now }: { event: StoredEvent; now: number }) {
  const thrownFirst = [...event.exceptions].reverse();
  return (
    <div className="space-y-6">
      {thrownFirst.length > 0 ? (
        <section>
          {thrownFirst.map((ex, i) => (
            <Exception key={i} ex={ex} first={i === 0} />
          ))}
        </section>
      ) : (
        <section>
          <pre className="font-mono text-[13.5px] break-words whitespace-pre-wrap">
            {event.message || event.title}
          </pre>
          {event.stacktrace.length > 0 && (
            <div className="mt-3">
              <Frames frames={event.stacktrace} />
            </div>
          )}
        </section>
      )}
      {event.breadcrumbs.length > 0 && (
        <Section title="Breadcrumbs">
          <Breadcrumbs crumbs={event.breadcrumbs} now={now} />
        </Section>
      )}
      {event.request && (
        <Section title="Request">
          <p className="font-mono text-[13px] break-all">
            {event.request.method && (
              <span className="font-medium">{event.request.method} </span>
            )}
            {event.request.url}
            {event.request.query ? `?${event.request.query}` : ""}
          </p>
          {Object.keys(event.request.headers).length > 0 && (
            <details className="mt-2">
              <summary className="text-muted cursor-pointer text-[13px]">
                Headers
              </summary>
              <div className="mt-2">
                <Pairs rows={Object.entries(event.request.headers)} />
              </div>
            </details>
          )}
          {event.request.data !== undefined && (
            <div className="mt-2">
              <Json value={event.request.data} />
            </div>
          )}
        </Section>
      )}
      {event.user && (
        <Section title="User">
          <Pairs
            rows={[
              ["ID", event.user.id],
              ["Email", event.user.email],
              ["Username", event.user.username],
              ["Name", event.user.name],
              ["IP address", event.user.ip],
            ]}
          />
        </Section>
      )}
      {Object.keys(event.tags).length > 0 && (
        <Section title="Tags">
          <ul className="flex flex-wrap gap-2">
            {Object.entries(event.tags).map(([k, v]) => (
              <li
                key={k}
                className="border-rule flex overflow-hidden rounded-md border text-[12.5px]"
              >
                <span className="bg-bg-sunken text-muted px-2 py-0.5">{k}</span>
                <span className="px-2 py-0.5 break-all">{v}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {Object.keys(event.contexts).length > 0 && (
        <Section title="Contexts">
          <div className="space-y-4">
            {Object.entries(event.contexts).map(([name, value]) => (
              <div key={name}>
                <h3 className="text-muted text-[12.5px] font-medium">{name}</h3>
                <div className="mt-1">
                  {value &&
                  typeof value === "object" &&
                  !Array.isArray(value) ? (
                    <Pairs
                      rows={Object.entries(
                        value as Record<string, unknown>,
                      ).map(([k, v]) => [k, plain(v)])}
                    />
                  ) : (
                    <Json value={value} />
                  )}
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}
      {Object.keys(event.extra).length > 0 && (
        <Section title="Extra data">
          <Json value={event.extra} />
        </Section>
      )}
      <Section title="Event">
        <Pairs
          rows={[
            ["Event ID", event.eventId],
            [
              "Time",
              <LocalTime
                key="t"
                ts={Date.parse(event.timestamp)}
                style="dateTime"
                now={now}
              />,
            ],
            ["Environment", event.environment],
            ["Release", event.release],
            ["Server", event.serverName],
            ["Transaction", event.transaction],
            ["Logger", event.logger],
            ["SDK", event.sdk ? `${event.sdk.name} ${event.sdk.version}` : ""],
            ["Grouped by", RULES[event.grouping.rule] ?? event.grouping.rule],
          ]}
        />
        {event.grouping.parts.length > 0 && (
          <details className="mt-2">
            <summary className="text-muted cursor-pointer text-[13px]">
              What was grouped on
            </summary>
            <pre className="bg-bg-sunken mt-2 overflow-x-auto rounded px-3 py-2 font-mono text-[12px] leading-relaxed">
              {event.grouping.parts.join("\n")}
            </pre>
          </details>
        )}
      </Section>
    </div>
  );
}

/** The event as Markdown, for pasting into an AI assistant or a ticket. */
export function eventMarkdown(
  title: string,
  shortId: string,
  event: StoredEvent,
): string {
  const out: string[] = [`# ${shortId}: ${title}`, ""];
  if (event.culprit) out.push(`Culprit: ${event.culprit}`);
  if (event.environment) out.push(`Environment: ${event.environment}`);
  if (event.release) out.push(`Release: ${event.release}`);
  out.push(`Time: ${event.timestamp}`, "");
  for (const ex of [...event.exceptions].reverse()) {
    out.push(`## ${ex.type}: ${ex.value}`, "", "```");
    for (const f of [...ex.frames].reverse()) {
      out.push(
        `${f.inApp ? "" : "  "}at ${f.function || "?"} (${frameLabel(f)}${f.line !== null ? `:${f.line}` : ""}${f.column !== null ? `:${f.column}` : ""})`,
      );
      if (f.inApp && f.contextLine !== undefined)
        out.push(`    > ${f.contextLine.trim()}`);
    }
    out.push("```", "");
  }
  if (event.exceptions.length === 0 && event.message)
    out.push("## Message", "", event.message, "");
  const crumbs = event.breadcrumbs.slice(-10);
  if (crumbs.length > 0) {
    out.push("## Last breadcrumbs", "");
    for (const c of crumbs)
      out.push(`- ${c.timestamp} ${c.category || c.type}: ${c.message}`);
    out.push("");
  }
  const tags = Object.entries(event.tags);
  if (tags.length > 0) {
    out.push("## Tags", "");
    for (const [k, v] of tags) out.push(`- ${k}: ${v}`);
  }
  return out.join("\n");
}
