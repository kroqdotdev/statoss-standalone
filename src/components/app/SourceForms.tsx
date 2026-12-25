"use client";

import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  addSource,
  removeSource,
  rotateKey,
  saveSource,
} from "@/app/app/[pageId]/alerts/actions";
import { ConfirmButton } from "./ConfirmButton";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

export function AddSourceForm({
  pageId,
  pages,
  full,
}: {
  pageId: string;
  /**
   * Where it can go, when the form is not on a page: the team's status
   * pages and its projects' on-call (sourcePlaces); the source goes on the
   * one picked.
   */
  pages?: Array<{ id: string; name: string }>;
  /** Why no more can be added, or null. */
  full: string | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(addSource, {});
  return (
    <form onSubmit={action} className="space-y-3">
      {pages && pages.length > 1 ? (
        <label className="block">
          <span className="label">Opens alerts on</span>
          <select
            name="pageId"
            className="field"
            defaultValue={pageId}
            disabled={full !== null}
          >
            {pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <input type="hidden" name="pageId" value={pageId} />
      )}
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          placeholder="Grafana prod"
          required
          disabled={full !== null}
        />
      </label>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          className="btn-primary btn-sm"
          disabled={pending || full !== null}
        >
          Add source
        </button>
        <FormMessage state={full ? { error: full } : state} />
      </div>
    </form>
  );
}

export interface SourceChoice {
  id: string;
  name: string;
  kind: string;
  ticked: boolean;
  /** Waiting for its link to be opened. */
  note: string | null;
}

export interface SourcePerson {
  userId: string;
  name: string;
  email: string;
  ticked: boolean;
}

const REPEATS: Array<[number, string]> = [
  [0, "Never"],
  [1, "Every minute"],
  [2, "Every 2 minutes"],
  [5, "Every 5 minutes"],
  [10, "Every 10 minutes"],
  [15, "Every 15 minutes"],
  [30, "Every 30 minutes"],
  [60, "Every hour"],
];

const GROUPS: Array<[number, string]> = [
  [0, "Off"],
  [2, "2 minutes"],
  [5, "5 minutes"],
  [10, "10 minutes"],
  [30, "30 minutes"],
];

export interface Paging {
  /** "page", "none" or a policy's id. */
  value: string;
  policies: Array<{ id: string; name: string }>;
  /** How the page's own policy reads in the list. */
  pageLabel: string;
}

/**
 * Where alerts go, how often they repeat and group, and who is paged: the
 * fields a source and an issue alert rule share.
 */
export function RoutingFields({
  ownRouting,
  repeatMinutes,
  groupMinutes,
  destinations,
  people,
  pageLabel,
  pageAlertsOff,
  paging,
}: {
  ownRouting: boolean;
  repeatMinutes: number;
  groupMinutes: number;
  destinations: SourceChoice[];
  people: SourcePerson[];
  /** "This page's alert destinations". */
  pageLabel: string;
  /** The page has alerts off, so following it sends nothing. */
  pageAlertsOff?: boolean;
  /** With on-call's escalation. */
  paging?: Paging;
}) {
  const [own, setOwn] = useState(ownRouting);
  return (
    <>
      <fieldset className="space-y-2">
        <legend className="label">Alerts go to</legend>
        <label className="flex items-start gap-2 text-[14.5px]">
          <input
            type="radio"
            name="routing"
            value="page"
            checked={!own}
            onChange={() => setOwn(false)}
            className="mt-1"
          />
          <span>
            {pageLabel}
            {pageAlertsOff && (
              <span className="text-fail block text-[13.5px]">
                Alerts are off there, so nothing is sent.
              </span>
            )}
          </span>
        </label>
        <label className="flex items-start gap-2 text-[14.5px]">
          <input
            type="radio"
            name="routing"
            value="own"
            checked={own}
            onChange={() => setOwn(true)}
            className="mt-1"
          />
          <span>The destinations and people ticked here</span>
        </label>
      </fieldset>
      <div className={own ? "space-y-4" : "hidden"}>
        <fieldset className="space-y-1.5">
          <legend className="label">Destinations</legend>
          {destinations.length === 0 && (
            <p className="text-muted text-[13.5px]">
              None yet. Add them under Settings, Destinations.
            </p>
          )}
          {destinations.map((d) => (
            <label key={d.id} className="flex items-start gap-2 text-[14.5px]">
              <input
                type="checkbox"
                name="destination"
                value={d.id}
                defaultChecked={d.ticked}
                className="mt-1"
              />
              <span>
                {d.kind}: {d.name}
                {d.note && (
                  <span className="text-muted block text-[13.5px]">
                    {d.note}
                  </span>
                )}
              </span>
            </label>
          ))}
        </fieldset>
        <fieldset className="space-y-1.5">
          <legend className="label">People, by email</legend>
          {people.map((p) => (
            <label
              key={p.userId}
              className="flex items-start gap-2 text-[14.5px]"
            >
              <input
                type="checkbox"
                name="member"
                value={p.userId}
                defaultChecked={p.ticked}
                className="mt-1"
              />
              <span>
                {p.name || p.email}
                {p.name && <span className="text-muted"> {p.email}</span>}
              </span>
            </label>
          ))}
        </fieldset>
      </div>
      <label className="block">
        <span className="label">Repeat until acknowledged</span>
        <select
          name="repeatMinutes"
          className="field"
          defaultValue={String(repeatMinutes)}
        >
          {REPEATS.map(([n, label]) => (
            <option key={n} value={n}>
              {label}
            </option>
          ))}
        </select>
        <span className="hint">
          Email repeats at most every 30 minutes, 24 times an alert.
        </span>
      </label>
      <label className="block">
        <span className="label">Group alerts that arrive within</span>
        <select
          name="groupMinutes"
          className="field"
          defaultValue={String(groupMinutes)}
        >
          {GROUPS.map(([n, label]) => (
            <option key={n} value={n}>
              {label}
            </option>
          ))}
        </select>
        <span className="hint">
          Of the first alert. Grouped alerts page nobody on their own.
        </span>
      </label>
      {paging && (
        <label className="block">
          <span className="label">Escalation policy</span>
          <select name="paging" className="field" defaultValue={paging.value}>
            <option value="page">{paging.pageLabel}</option>
            {paging.policies.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value="none">None</option>
          </select>
        </label>
      )}
    </>
  );
}

export function SourceSettingsForm({
  pageId,
  source,
  destinations,
  people,
  pageAlertsOn,
  internal = false,
  paging,
}: {
  pageId: string;
  source: {
    id: string;
    name: string;
    ownRouting: boolean;
    repeatMinutes: number;
    groupMinutes: number;
  };
  destinations: SourceChoice[];
  people: SourcePerson[];
  pageAlertsOn: boolean;
  /** The source is in a project's on-call, not on a status page. */
  internal?: boolean;
  /**
   * With on-call's escalation: who its alerts page ("page", "none" or a
   * policy's id), the team's policies, and the page's own policy's name.
   */
  paging?: {
    value: string;
    policies: Array<{ id: string; name: string }>;
    pagePolicy: string | null;
  };
}) {
  const [state, action, pending] = useFormAction<ActionState>(saveSource, {});
  return (
    <form onSubmit={action} className="space-y-5">
      <input type="hidden" name="pageId" value={pageId} />
      <input type="hidden" name="sourceId" value={source.id} />
      <label className="block">
        <span className="label">Name</span>
        <input
          name="name"
          className="field"
          maxLength={80}
          defaultValue={source.name}
          required
        />
      </label>
      <RoutingFields
        ownRouting={source.ownRouting}
        repeatMinutes={source.repeatMinutes}
        groupMinutes={source.groupMinutes}
        destinations={destinations}
        people={people}
        pageLabel={
          internal
            ? "The project's on-call destinations"
            : "This page's alert destinations"
        }
        pageAlertsOff={!pageAlertsOn}
        paging={
          paging && {
            value: paging.value,
            policies: paging.policies,
            pageLabel: `${internal ? "The project's on-call policy" : "The page's policy"}, ${paging.pagePolicy ?? "none set"}`,
          }
        }
      />
      <div className="flex items-center gap-3">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Save
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function RotateKeyForm({
  pageId,
  sourceId,
}: {
  pageId: string;
  sourceId: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(rotateKey, {});
  const id = `rotate-${sourceId}`;
  return (
    <form onSubmit={action} id={id} className="mt-3 space-y-2">
      <input type="hidden" name="pageId" value={pageId} />
      <input type="hidden" name="sourceId" value={sourceId} />
      <ConfirmButton
        form={id}
        question="The old key stops working at once."
        yes="Make a new key"
        tone="primary"
        className="btn-secondary btn-sm"
        disabled={pending}
      >
        New key
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}

export function RemoveSourceForm({
  pageId,
  sourceId,
}: {
  pageId: string;
  sourceId: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(removeSource, {});
  const id = `remove-${sourceId}`;
  return (
    <form onSubmit={action} id={id} className="space-y-2">
      <input type="hidden" name="pageId" value={pageId} />
      <input type="hidden" name="sourceId" value={sourceId} />
      <ConfirmButton
        form={id}
        question="Its key stops working and its open alerts are resolved."
        yes="Remove source"
        disabled={pending}
      >
        Remove source
      </ConfirmButton>
      <FormMessage state={state} />
    </form>
  );
}
