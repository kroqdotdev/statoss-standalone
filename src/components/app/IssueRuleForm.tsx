"use client";

import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { addRule, deleteRule, saveRule } from "@/app/app/apps/rule-actions";
import type { RuleFormProps } from "@/lib/rule-views";
import { ConfirmButton } from "./ConfirmButton";
import { FormMessage } from "./FormMessage";
import { RoutingFields } from "./SourceForms";
import { useFormAction } from "./useFormAction";

const MINUTES: Array<[number, string]> = [
  [1, "a minute"],
  [5, "5 minutes"],
  [15, "15 minutes"],
  [60, "an hour"],
  [1440, "a day"],
];

const THROTTLES: Array<[string, string]> = [
  [
    "release",
    "Once per release and per regression, once a day without a release",
  ],
  ["30", "At most every 30 minutes"],
  ["60", "At most every hour"],
  ["1440", "At most once a day"],
  ["10080", "At most once a week"],
];

function Check({
  name,
  checked,
  children,
  hint,
}: {
  name: string;
  checked: boolean;
  children: string;
  hint?: string;
}) {
  return (
    <label className="flex items-start gap-2 text-[14.5px]">
      <input
        type="checkbox"
        name={name}
        defaultChecked={checked}
        className="mt-1 size-4 accent-[var(--brand)]"
      />
      <span>
        {children}
        {hint && <span className="text-muted block text-[13px]">{hint}</span>}
      </span>
    </label>
  );
}

/** An issue alert rule: when, if, how often, and then where it goes. */
export function IssueRuleForm(props: RuleFormProps) {
  const { values: v } = props;
  const [state, action, pending] = useFormAction<ActionState>(
    props.ruleId ? saveRule : addRule,
    {},
  );
  const [pageId, setPageId] = useState(v.pageId);
  const page = props.pages.find((p) => p.id === pageId);
  return (
    <form onSubmit={action} className="space-y-6">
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
            placeholder="New issues in production"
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
        <Check name="enabled" checked={v.enabled}>
          On
        </Check>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-[15px] font-medium">When</legend>
        <Check name="onNew" checked={v.onNew}>
          A new issue
        </Check>
        <Check name="onRegressed" checked={v.onRegressed}>
          A regression
        </Check>
        <Check
          name="onEscalating"
          checked={v.onEscalating}
          hint="An hour with ten times the issue's hourly average over the week before, and at least 50 events."
        >
          An escalation
        </Check>
        <div className="flex flex-wrap items-center gap-2 pt-1 text-[14.5px]">
          <input
            name="eventCount"
            type="number"
            min={0}
            max={1_000_000}
            className="field w-28"
            defaultValue={v.eventCount || ""}
            placeholder="0"
            aria-label="Events"
          />
          <span>events in</span>
          <select
            name="eventMinutes"
            className="field w-auto"
            defaultValue={String(v.eventMinutes)}
            aria-label="Over"
          >
            {MINUTES.map(([n, label]) => (
              <option key={n} value={n}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <p className="hint">Empty or 0 is off.</p>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="text-[15px] font-medium">If</legend>
        <label className="block">
          <span className="label">Priority</span>
          <select
            name="minPriority"
            className="field"
            defaultValue={v.minPriority}
          >
            <option value="high">High</option>
            <option value="medium">Medium and high</option>
            <option value="low">Any</option>
          </select>
        </label>
        <label className="block">
          <span className="label">Level</span>
          <select name="minLevel" className="field" defaultValue={v.minLevel}>
            <option value="">Any</option>
            <option value="info">Info and up</option>
            <option value="warning">Warning and up</option>
            <option value="error">Error and up</option>
            <option value="fatal">Fatal</option>
          </select>
        </label>
        {props.categories.length > 0 && (
          <fieldset>
            <legend className="label">Categories</legend>
            <div className="flex max-h-48 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
              {props.categories.map((c) => (
                <label
                  key={c.key}
                  className="flex min-w-0 items-center gap-2 text-[14.5px]"
                >
                  <input
                    type="checkbox"
                    name="category"
                    value={c.key}
                    defaultChecked={v.categories.includes(c.key)}
                    className="size-4 shrink-0 accent-[var(--brand)]"
                  />
                  <span className="break-all">{c.label}</span>
                </label>
              ))}
            </div>
            <span className="hint">
              The issue&apos;s category; none for any.
            </span>
          </fieldset>
        )}
        <label className="block">
          <span className="label">Environments</span>
          <input
            name="environments"
            className="field"
            defaultValue={v.environments}
            placeholder="production"
          />
          <span className="hint">
            Comma-separated; empty for any.
            {props.environments.length > 0 &&
              ` Seen: ${props.environments.join(", ")}.`}
          </span>
        </label>
        <label className="block">
          <span className="label">Release</span>
          <input
            name="release"
            className="field"
            maxLength={200}
            defaultValue={v.release}
            placeholder="web@2*"
          />
          <span className="hint">
            Empty for any. A trailing * matches the start.
          </span>
        </label>
        <label className="block">
          <span className="label">Tags</span>
          <textarea
            name="tags"
            rows={2}
            className="field font-mono text-[13.5px]"
            defaultValue={v.tags}
            placeholder="browser=Firefox"
          />
          <span className="hint">One name=value a line; all must match.</span>
        </label>
      </fieldset>

      <label className="block">
        <span className="label">How often an issue alerts</span>
        <select name="throttle" className="field" defaultValue={v.throttle}>
          {THROTTLES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>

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
          {props.ruleId ? "Save" : "Create alert rule"}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function DeleteRuleForm({
  appId,
  ruleId,
}: {
  appId: string;
  ruleId: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(deleteRule, {});
  const id = `remove-rule-${ruleId}`;
  return (
    <form onSubmit={action} id={id} className="space-y-2">
      <input type="hidden" name="appId" value={appId} />
      <input type="hidden" name="ruleId" value={ruleId} />
      <ConfirmButton
        form={id}
        question="Its open alerts are resolved; their issues stay open."
        disabled={pending}
      >
        Remove rule
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}
