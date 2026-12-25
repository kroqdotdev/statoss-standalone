"use client";

import Link from "next/link";
import { useState } from "react";
import type { ActionState } from "@/app/app/actions";
import { addSearchToDashboard } from "@/app/app/dashboards/dashboard-actions";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/**
 * Explore's search taken elsewhere: onto a
 * dashboard as a bar widget by level, or into a new issue alert rule for
 * one app, its search carried in the address. The buttons sit at the end
 * of the toolbar; the form they open takes the row under it.
 */

interface Choice {
  id: string;
  name: string;
}

function AddToDashboard({
  query,
  title,
  dashboards,
  nameMax,
  titleMax,
}: {
  query: string;
  title: string;
  dashboards: Choice[];
  nameMax: number;
  titleMax: number;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    addSearchToDashboard,
    {},
  );
  const [target, setTarget] = useState(dashboards[0]?.id ?? "");
  return (
    <form onSubmit={action} className="grid gap-4 sm:grid-cols-2">
      <input type="hidden" name="query" value={query} />
      <label className="block min-w-0">
        <span className="label">Dashboard</span>
        <select
          name="dashboardId"
          className="field"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        >
          {dashboards.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
          <option value="">A new dashboard</option>
        </select>
      </label>
      {target === "" && (
        <label className="block min-w-0">
          <span className="label">Name</span>
          <input name="name" className="field" maxLength={nameMax} required />
        </label>
      )}
      <label className="block min-w-0 sm:col-span-2">
        <span className="label">Title</span>
        <input
          name="title"
          className="field"
          maxLength={titleMax}
          defaultValue={title}
        />
      </label>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <button type="submit" className="btn-primary btn-sm" disabled={pending}>
          Add
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

function PickApp({ apps, search }: { apps: Choice[]; search: string }) {
  const [appId, setAppId] = useState(apps[0]?.id ?? "");
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="block min-w-0 flex-1">
        <span className="label">App</span>
        <select
          className="field"
          value={appId}
          onChange={(e) => setAppId(e.target.value)}
        >
          {apps.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      <Link
        href={`/app/apps/${appId}/alerts/new${search}`}
        className="btn-primary btn-sm mb-1"
      >
        Continue
      </Link>
    </div>
  );
}

export function ExploreActions({
  query,
  title,
  dashboards,
  nameMax,
  titleMax,
  alert,
}: {
  /** The search as a widget's query, in JSON. */
  query: string;
  title: string;
  dashboards: Choice[];
  nameMax: number;
  titleMax: number;
  /** The apps a rule can be made for and the search as the rule form reads it; null for none. */
  alert: { apps: Choice[]; search: string } | null;
}) {
  const [open, setOpen] = useState<"dashboard" | "alert" | null>(null);
  const toggle = (p: "dashboard" | "alert") => setOpen(open === p ? null : p);
  return (
    <>
      <button
        type="button"
        className="btn-secondary btn-sm"
        aria-expanded={open === "dashboard"}
        onClick={() => toggle("dashboard")}
      >
        Add to dashboard
      </button>
      {alert &&
        (alert.apps.length === 1 ? (
          <Link
            href={`/app/apps/${alert.apps[0].id}/alerts/new${alert.search}`}
            className="btn-secondary btn-sm"
          >
            New alert rule
          </Link>
        ) : (
          <button
            type="button"
            className="btn-secondary btn-sm"
            aria-expanded={open === "alert"}
            onClick={() => toggle("alert")}
          >
            New alert rule
          </button>
        ))}
      {open && (
        <div className="sheet-inset order-last mt-1 w-full max-w-[40rem] p-4">
          {open === "dashboard" ? (
            <AddToDashboard
              query={query}
              title={title}
              dashboards={dashboards}
              nameMax={nameMax}
              titleMax={titleMax}
            />
          ) : (
            alert && <PickApp apps={alert.apps} search={alert.search} />
          )}
        </div>
      )}
    </>
  );
}
