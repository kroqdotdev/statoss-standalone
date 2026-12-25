"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  addLogRule,
  deleteLogRule,
  previewLogRule,
  saveLogRule,
  type PreviewState,
} from "@/app/app/apps/log-rule-actions";
import type { LogRuleFormProps } from "@/lib/log-rule-views";
import { ConfirmButton } from "./ConfirmButton";
import { FormMessage } from "./FormMessage";
import { RoutingFields } from "./SourceForms";
import { useFormAction } from "./useFormAction";

const KINDS: Array<[string, string]> = [
  ["match", "At least"],
  ["fewer", "Fewer than"],
  ["absent", "No lines"],
];

function within(minutes: number): string {
  if (minutes === 1) return "the last minute";
  if (minutes === 60) return "the last hour";
  if (minutes === 1440) return "the last day";
  return `the last ${minutes.toLocaleString("en")} minutes`;
}

/** The preview under the search: how many lines it finds in the window now. */
function Preview({
  state,
  minutes,
  counting,
}: {
  state: PreviewState;
  minutes: number;
  counting: boolean;
}) {
  let text = "";
  if (counting) text = "Counting";
  else if (state.error) text = state.error;
  else if (state.count !== undefined)
    text = `${state.count.toLocaleString("en")} ${state.count === 1 ? "line" : "lines"} in ${within(minutes)}.`;
  return (
    <p
      role="status"
      aria-live="polite"
      className={`mt-1.5 min-h-5 text-[13.5px] ${state.error && !counting ? "text-fail" : "text-muted"}`}
    >
      {text}
    </p>
  );
}

/** A log alert rule: a search, a condition over a window, and where it goes. */
export function LogRuleForm(props: LogRuleFormProps) {
  const { values: v, limits } = props;
  const [state, action, pending] = useFormAction<ActionState>(
    props.ruleId ? saveLogRule : addLogRule,
    {},
  );
  const [pageId, setPageId] = useState(v.pageId);
  const [kind, setKind] = useState<string>(v.kind);
  const page = props.pages.find((p) => p.id === pageId);
  const form = useRef<HTMLFormElement>(null);
  const [preview, setPreview] = useState<PreviewState & { minutes: number }>({
    minutes: v.windowMinutes,
  });
  const [counting, startCounting] = useTransition();
  // A change to the search, the window or the environments counts again
  // once typing stops. Only the latest count is shown: one asked before it
  // that answers after it is dropped.
  const [asked, setAsked] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      const el = form.current;
      if (!el) return;
      const data = new FormData(el);
      const minutes = Number(data.get("windowMinutes"));
      const mine = ++latest.current;
      startCounting(async () => {
        const result = await previewLogRule({}, data);
        if (mine !== latest.current) return;
        startCounting(() => setPreview({ ...result, minutes }));
      });
    }, 600);
    return () => clearTimeout(timer);
  }, [asked]);
  const ask = () => setAsked((n) => n + 1);
  return (
    <form ref={form} onSubmit={action} className="space-y-6">
      <input type="hidden" name="appId" value={props.appId} />
      {props.ruleId && (
        <input type="hidden" name="ruleId" value={props.ruleId} />
      )}
      <div className="space-y-4">
        <label className="block">
          <span className="label">Name</span>
          <input
            name="name"
            className="field"
            maxLength={80}
            defaultValue={v.name}
            placeholder="Checkout errors"
            required
          />
        </label>
        <label className="block">
          <span className="label">Opens alerts on</span>
          <select
            name="pageId"
            className="field"
            value={pageId}
            onChange={(e) => setPageId(e.target.value)}
          >
            {/* Status pages, and the project's on-call where it has no page. */}
            {props.pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-start gap-2 text-[14.5px]">
          <input
            type="checkbox"
            name="enabled"
            defaultChecked={v.enabled}
            className="mt-1 size-4 accent-[var(--brand)]"
          />
          <span>On</span>
        </label>
      </div>

      <div>
        <label className="block">
          <span className="label">Search</span>
          <input
            name="query"
            className="field font-mono text-[13.5px]"
            maxLength={limits.queryMax}
            defaultValue={v.query}
            placeholder="level:error service:checkout"
            spellCheck={false}
            autoComplete="off"
            onChange={ask}
          />
          <span className="hint">As in Logs. Empty for every line.</span>
        </label>
        <Preview
          state={preview}
          minutes={preview.minutes}
          counting={counting}
        />
      </div>

      <fieldset className="space-y-4">
        <legend className="text-[15px] font-medium">When</legend>
        <div className="flex flex-wrap items-center gap-2 text-[14.5px]">
          <select
            name="kind"
            className="field w-auto"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            aria-label="Condition"
          >
            {KINDS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {kind !== "absent" && (
            <>
              <input
                name="threshold"
                type="number"
                min={1}
                max={limits.thresholdMax}
                className="field w-28"
                defaultValue={v.threshold}
                aria-label="Lines"
                required
              />
              <span>lines</span>
            </>
          )}
          <span>in</span>
          <input
            name="windowMinutes"
            type="number"
            min={limits.windowMin}
            max={limits.windowMax}
            className="field w-24"
            defaultValue={v.windowMinutes}
            aria-label="Minutes"
            onChange={ask}
            required
          />
          <span>minutes</span>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="label">Fire after it holds for</span>
            <span className="flex items-center gap-2 text-[14.5px]">
              <input
                name="confirmMinutes"
                type="number"
                min={0}
                max={limits.confirmMax}
                className="field w-24"
                defaultValue={v.confirmMinutes}
                required
              />
              minutes
            </span>
            <span className="hint">0 fires at once.</span>
          </label>
          <label className="block">
            <span className="label">Resolve after it is false for</span>
            <span className="flex items-center gap-2 text-[14.5px]">
              <input
                name="recoverMinutes"
                type="number"
                min={0}
                max={limits.recoverMax}
                className="field w-24"
                defaultValue={v.recoverMinutes}
                required
              />
              minutes
            </span>
          </label>
        </div>
        <label className="block">
          <span className="label">Environments</span>
          <input
            name="environments"
            className="field"
            defaultValue={v.environments}
            placeholder="production"
            onChange={ask}
          />
          <span className="hint">
            Comma-separated; empty for any.
            {props.environments.length > 0 &&
              ` Seen: ${props.environments.join(", ")}.`}
          </span>
        </label>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="text-[15px] font-medium">Then</legend>
        <RoutingFields
          ownRouting={props.routing.ownRouting}
          repeatMinutes={props.routing.repeatMinutes}
          groupMinutes={props.routing.groupMinutes}
          destinations={props.destinations}
          people={props.people}
          pageLabel={
            page?.internal
              ? "The project's on-call destinations"
              : "The page's alert destinations"
          }
          pageAlertsOff={page ? !page.alertsOn : false}
          paging={
            props.paging && page?.internal
              ? { ...props.paging, pageLabel: "The project's on-call policy" }
              : props.paging
          }
        />
      </fieldset>

      <div className="flex items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          {props.ruleId ? "Save" : "Create log alert"}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function DeleteLogRuleForm({
  appId,
  ruleId,
}: {
  appId: string;
  ruleId: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    deleteLogRule,
    {},
  );
  const id = `remove-log-rule-${ruleId}`;
  return (
    <form onSubmit={action} id={id} className="space-y-2">
      <input type="hidden" name="appId" value={appId} />
      <input type="hidden" name="ruleId" value={ruleId} />
      <ConfirmButton
        form={id}
        question="Remove this log alert?"
        disabled={pending}
      >
        Remove log alert
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}
