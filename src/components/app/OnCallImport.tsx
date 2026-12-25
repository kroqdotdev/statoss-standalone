"use client";

import Link from "next/link";
import { useState } from "react";
import {
  importOnCall,
  type ImportState,
  type ImportView,
} from "@/app/app/on-call/actions";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

const KEY_HINT = {
  pagerduty:
    "In PagerDuty: Integrations, API Access Keys, Create New API Key, Read-only.",
  opsgenie:
    "In Opsgenie: Settings, API key management, Add new API key, with Read and Configuration access.",
};

/** What a preview was asked for: the fields that decide what it reads. */
function asked(form: FormData): string {
  return ["provider", "region", "key", "pageId"]
    .map((name) => String(form.get(name) ?? ""))
    .join("\n");
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The import form, its preview and, once imported, what to change in each tool. */
export function ImportForm({
  pages,
}: {
  pages: Array<{ id: string; name: string }>;
}) {
  // A change after a preview needs a new one before the import.
  // Import makes what was previewed: only while the form still says what
  // the preview was asked with, even if it changed while the preview ran.
  const [previewed, setPreviewed] = useState<string | null>(null);
  const [current, setCurrent] = useState("");
  const [state, action, pending] = useFormAction<ImportState>(
    async (prev, formData) => {
      const sent = asked(formData);
      setCurrent(sent);
      const result = await importOnCall(prev, formData);
      if (result.view && !result.view.imported) setPreviewed(sent);
      return result;
    },
    {},
  );
  const [provider, setProvider] = useState<"pagerduty" | "opsgenie">(
    "pagerduty",
  );
  const view = state.view;
  return (
    <div className="space-y-8">
      <form
        onSubmit={action}
        onChange={(e) => setCurrent(asked(new FormData(e.currentTarget)))}
        className="space-y-4"
      >
        <fieldset className="space-y-2">
          <legend className="label">From</legend>
          {(
            [
              ["pagerduty", "PagerDuty"],
              ["opsgenie", "Opsgenie"],
            ] as const
          ).map(([value, label]) => (
            <label
              key={value}
              className="flex items-center gap-2 text-[14.5px]"
            >
              <input
                type="radio"
                name="provider"
                value={value}
                checked={provider === value}
                onChange={() => setProvider(value)}
                className="size-4 accent-[var(--brand)]"
              />
              {label}
            </label>
          ))}
        </fieldset>
        <label className="block">
          <span className="label">Region</span>
          <select name="region" className="field" defaultValue="us">
            <option value="us">US</option>
            <option value="eu">EU</option>
          </select>
        </label>
        <label className="block">
          <span className="label">Read-only API key</span>
          <input
            name="key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            className="field"
            required
          />
          <span className="hint">{KEY_HINT[provider]} It is not kept.</span>
        </label>
        <label className="block">
          <span className="label">Sources go on</span>
          <select name="pageId" className="field">
            {pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            name="act"
            value="preview"
            className={
              view && !view.imported
                ? "btn-secondary btn-sm"
                : "btn-primary btn-sm"
            }
            disabled={pending}
          >
            Preview
          </button>
          {view && !view.imported && previewed === current && (
            <button
              type="submit"
              name="act"
              value="import"
              className="btn-primary btn-sm"
              disabled={pending}
            >
              Import
            </button>
          )}
          <p role="status" className="text-muted text-[13.5px]">
            {pending ? "Reading…" : ""}
          </p>
          {!pending && state.error && <FormMessage state={state} />}
          {!pending && view?.imported && <FormMessage state={state} />}
        </div>
      </form>
      {view && <ImportResult view={view} />}
    </div>
  );
}

function ImportResult({ view }: { view: ImportView }) {
  const { outcome, imported } = view;
  const missing = outcome.people.missing;
  return (
    <div className="space-y-6">
      <h3 className="text-[16px] font-medium">
        {imported ? "Imported" : "The import makes"}
      </h3>
      <p className="text-[14.5px]">
        {plural(outcome.people.matched, "person", "people")} matched by email.
        {missing.length > 0 && (
          <span className="text-muted">
            {" "}
            Not in the team: {missing.slice(0, 10).join(", ")}
            {missing.length > 10 ? ` and ${missing.length - 10} more` : ""}.
          </span>
        )}
      </p>
      <Section title="Schedules" empty="None.">
        {outcome.schedules.map((s, i) => (
          <li key={i}>
            {imported ? (
              <Link href={`/app/on-call/schedules/${s.id}`} className="link">
                {s.name}
              </Link>
            ) : (
              s.name
            )}
            <span className="text-muted">
              , {plural(s.rotations, "rotation", "rotations")}
              {s.overrides > 0
                ? `, ${plural(s.overrides, "override", "overrides")}`
                : ""}
            </span>
          </li>
        ))}
      </Section>
      <Section title="Escalation policies" empty="None.">
        {outcome.policies.map((p, i) => (
          <li key={i}>
            {imported ? (
              <Link href={`/app/on-call/escalation/${p.id}`} className="link">
                {p.name}
              </Link>
            ) : (
              p.name
            )}
            <span className="text-muted">
              , {plural(p.levels, "level", "levels")}
            </span>
          </li>
        ))}
      </Section>
      <Section
        title={imported ? "Change these in each tool" : "Sources"}
        empty="None."
      >
        {outcome.sources.map((s, i) => (
          <li key={i} className="space-y-1 py-1">
            <p>
              {imported ? (
                <Link
                  href={`/app/${view.pageId}/alerts/sources/${s.id}`}
                  className="link"
                >
                  {s.name}
                </Link>
              ) : (
                s.name
              )}
              <span className="text-muted">
                , from {s.from}
                {s.keptKey ? ", keeps its key" : ", gets a new key"}
              </span>
            </p>
            {imported && (
              <div className="text-muted space-y-1 text-[13.5px]">
                <p className="flex flex-wrap items-center gap-2">
                  {s.via === "opsgenie" ? "Base URL" : "URL"}{" "}
                  <code className="bg-bg-sunken rounded px-1.5 py-0.5 font-mono text-[13px] break-all">
                    {
                      view.send[
                        s.via === "pagerduty-v1" ? "pagerdutyV1" : s.via
                      ]
                    }
                  </code>
                  <CopyButton
                    text={
                      view.send[
                        s.via === "pagerduty-v1" ? "pagerdutyV1" : s.via
                      ]
                    }
                  />
                </p>
                {!s.keptKey && (
                  <p className="flex flex-wrap items-center gap-2">
                    Key{" "}
                    <code className="bg-bg-sunken rounded px-1.5 py-0.5 font-mono text-[13px] break-all">
                      {s.key}
                    </code>
                    <CopyButton text={s.key} />
                  </p>
                )}
              </div>
            )}
          </li>
        ))}
      </Section>
      {outcome.notes.length > 0 && (
        <section>
          <h4 className="text-[14.5px] font-medium">Left out or changed</h4>
          <Notes notes={outcome.notes} />
        </section>
      )}
    </div>
  );
}

function Section({
  title,
  empty,
  children,
}: {
  title: string;
  empty: string;
  children: React.ReactNode[];
}) {
  return (
    <section>
      <h4 className="text-[14.5px] font-medium">{title}</h4>
      {children.length === 0 ? (
        <p className="text-muted mt-1 text-[14.5px]">{empty}</p>
      ) : (
        <ul className="mt-2 space-y-1 text-[14.5px]">{children}</ul>
      )}
    </section>
  );
}

/** The notes, the first dozen shown and the rest folded. */
function Notes({ notes }: { notes: string[] }) {
  const list = (items: string[], from: number) => (
    <ul className="text-muted mt-2 list-disc space-y-1 pl-5 text-[13.5px]">
      {items.map((n, i) => (
        <li key={from + i}>{n}</li>
      ))}
    </ul>
  );
  if (notes.length <= 12) return list(notes, 0);
  return (
    <>
      {list(notes.slice(0, 12), 0)}
      <details className="mt-2">
        <summary className="cursor-pointer text-[13.5px]">
          {notes.length - 12} more
        </summary>
        {list(notes.slice(12), 12)}
      </details>
    </>
  );
}
