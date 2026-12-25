"use client";

import { FromFile } from "./FromFile";
import type { HomeRegionView } from "@/lib/locations";
import { useRef, useState } from "react";
import {
  setComponentState,
  updateMonitor,
  type ActionState,
} from "@/app/app/actions";
import { checkNowFromMenu } from "@/app/app/[pageId]/monitors/actions";
import { CheckNowButton } from "./CheckNowButton";
import type { MonitorGlance } from "@/lib/dashboard-data";
import {
  describeFailure,
  formatCount,
  formatDuration,
  formatExpiry,
  formatInterval,
  formatPercent,
  formatSpan,
} from "@/lib/format";
import {
  describeTarget,
  headerLines,
  LATENCY_TYPES,
  REMOTE_TYPES,
  TYPE_LABELS,
} from "@/lib/monitor-types";
import Link from "next/link";
import type { VendorView } from "@/lib/vendors";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";
import { MiniStrip } from "./MiniStrip";
import { regionThresholdList, storedThresholds } from "@/lib/slow-thresholds";
import { MonitorFields } from "./MonitorFields";
import { ProbeUrl } from "./ProbeUrl";
import { StatusChip } from "./StatusChip";

function lastResult(glance: MonitorGlance, now: number): string {
  const c = glance.latest;
  const { monitor } = glance;
  if (monitor.type === "heartbeat") {
    if (monitor.heartbeatLastAt === null) return "No ping received yet";
    return `Last ping ${formatSpan(now - monitor.heartbeatLastAt)} ago`;
  }
  if (!c) return "Waiting for the first check";
  const ago = formatSpan(now - c.ts);
  if (c.ok) {
    const parts = [
      c.statusCode ? String(c.statusCode) : "Passed",
      c.latencyMs !== null ? `in ${formatCount(c.latencyMs)} ms` : "",
      glance.latestFrom ? `from ${glance.latestFrom}` : "",
    ].filter((p) => p !== "");
    return `${parts.join(" ")}, ${ago} ago`;
  }
  return `${describeFailure(c.error, c.statusCode)}, ${ago} ago`;
}

/** "slow above 500 ms, 900 ms from North America", or "" with no threshold. */
function slowText(monitor: MonitorGlance["monitor"]): string {
  const own = regionThresholdList(storedThresholds(monitor.slowThresholds)).map(
    (t) => `${t.ms} ms from ${t.name}`,
  );
  if (monitor.slowThresholdMs === null)
    return own.length > 0 ? `slow above ${own.join(", ")}` : "";
  return [`slow above ${monitor.slowThresholdMs} ms`, ...own].join(", ");
}

/** The small tags under the target: what the check expects, in words. */
function extrasOf(glance: MonitorGlance, now: number): string[] {
  const { monitor } = glance;
  switch (monitor.type) {
    case "http":
      return [
        monitor.method !== "GET" ? monitor.method : "",
        monitor.expectStatus ? `expects ${monitor.expectStatus}` : "",
        monitor.keyword
          ? `${monitor.keywordMode === "absent" ? "must not contain" : "must contain"} "${monitor.keyword}"`
          : "",
        monitor.headers ? "with headers" : "",
        monitor.body ? "with a body" : "",
        slowText(monitor),
      ].filter((x) => x !== "");
    case "dns":
      return [
        monitor.dnsExpect ? `must contain "${monitor.dnsExpect}"` : "",
        slowText(monitor),
      ].filter((x) => x !== "");
    case "certificate":
    case "domain":
      return [
        monitor.expiresAt !== null
          ? `${monitor.type === "certificate" ? "valid until" : "registered until"} ${formatExpiry(monitor.expiresAt, now)}`
          : "",
        `fails ${monitor.warnDays ?? 14} days before expiry`,
      ].filter((x) => x !== "");
    case "heartbeat":
      return [
        formatInterval(monitor.heartbeatPeriodSeconds ?? 3600),
        monitor.heartbeatGraceSeconds
          ? `${formatDuration(monitor.heartbeatGraceSeconds * 1000)} grace`
          : "",
      ].filter((x) => x !== "");
    default:
      return [slowText(monitor)].filter((x) => x !== "");
  }
}

/** A figure at the row's right: passed, median. */
function Readout({
  value,
  unit,
  tone = "",
}: {
  value: string;
  unit: string;
  tone?: string;
}) {
  return (
    <div className="min-w-[3.5rem] text-right">
      <div
        className={`font-display text-[19px] leading-none font-medium tabular-nums ${tone}`}
      >
        {value}
      </div>
      <div className="text-muted mt-1 text-[12px]">{unit}</div>
    </div>
  );
}

export function MonitorCard({
  glance,
  now,
  groups,
  heartbeatUrl,
  remove,
  archive,
  move,
  first,
  last,
  vendor = null,
  paused = false,
  late = false,
  locations = null,
  pinRegions = [],
  homeRegions = [],
  serverInterval,
  startEditing = false,
  fromFile = false,
}: {
  glance: MonitorGlance;
  now: number;
  groups: string[];
  /** heartbeat: the URL the job pings. */
  heartbeatUrl: string | null;
  remove: (formData: FormData) => Promise<void>;
  /** Takes it off the page and stops its checks, keeping its history. */
  archive: (formData: FormData) => Promise<void>;
  move: (formData: FormData) => Promise<void>;
  /** Whether the card is at either end of the page's order. */
  first: boolean;
  last: boolean;
  /** The vendor this component follows and what its page says, if it does. */
  vendor?: VendorView | null;
  /** Whether the server's limits have stopped this monitor's checks. */
  paused?: boolean;
  /** Whether the last check is older than the interval allows (see checkLate). */
  late?: boolean;
  /** The locations to choose from for response times; null hides the choice. */
  locations?: Array<{ name: string; label: string }> | null;
  /** The regions with a prober, for pinning. */
  pinRegions?: Array<{ name: string; label: string }>;
  /** The regions with places to pick between, and the page's pick in each. */
  homeRegions?: HomeRegionView[];
  /** The server's check interval in seconds, the shortest a monitor can have. */
  serverInterval: number;
  /** Opened with the editor out: the overview's Edit lands here. */
  startEditing?: boolean;
  /** Made by config.yaml, which writes it again: shown, not changed. */
  fromFile?: boolean;
}) {
  const [editing, setEditing] = useState(startEditing);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const editForm = useRef<HTMLFormElement>(null);
  const [stateState, stateAction, settingState] = useFormAction<ActionState>(
    setComponentState,
    {},
  );
  // Shown separately from the action state, so a reopened editor does not
  // start with "Saved." or a stale error from last time.
  const [shown, setShown] = useState<ActionState>({});
  const [, action, pending] = useFormAction<ActionState>(
    async (prev, formData) => {
      const result = await updateMonitor(prev, formData);
      setShown(result);
      if (result.ok) setEditing(false);
      return result;
    },
    {},
  );
  const { monitor } = glance;
  const remote = REMOTE_TYPES.has(monitor.type);
  const component = monitor.type === "component";
  const timed = LATENCY_TYPES.has(monitor.type);
  const overall =
    glance.status === "up"
      ? "operational"
      : glance.status === "slow"
        ? "degraded"
        : glance.status === "down"
          ? "major"
          : "unknown";
  const word = component
    ? { up: "Operational", slow: "Degraded", down: "Down" }
    : { up: "Up", slow: "Slow", down: "Down" };
  // All up and checked lately says nothing; the chip is for what is not.
  // Down or slow stays that however old the last check is; the line under
  // the strip says when it ran.
  const chipLabel = paused
    ? "Paused by the limits"
    : glance.status === "unknown"
      ? "Waiting"
      : glance.status !== "up"
        ? `${word[glance.status]} ${formatDuration(now - (glance.since ?? now))}`
        : late && glance.latest
          ? `No check for ${formatSpan(now - glance.latest.ts)}`
          : null;
  const extras = extrasOf(glance, now);
  const dot = paused
    ? "bg-transparent ring-1 ring-inset ring-faint"
    : glance.status === "down"
      ? "bg-fail ring-fail-tint ring-[3px]"
      : glance.status === "slow"
        ? "bg-slow"
        : glance.status === "up" && !late
          ? "bg-up"
          : "bg-rule-strong";
  const items: MenuItem[] = [
    ...(!component && !paused
      ? [
          {
            label: "Check now",
            action: checkNowFromMenu,
            fields: { monitorId: monitor.id },
          },
        ]
      : []),
    {
      label: editing
        ? "Close the editor"
        : fromFile
          ? "Show the settings"
          : "Edit",
      onSelect: () => toggleEdit(),
    },
    ...(first || fromFile
      ? []
      : [
          {
            label: "Move up",
            action: move,
            fields: { monitorId: monitor.id, direction: "up" },
          },
        ]),
    ...(last || fromFile
      ? []
      : [
          {
            label: "Move down",
            action: move,
            fields: { monitorId: monitor.id, direction: "down" },
          },
        ]),
    ...(fromFile
      ? []
      : [
          { separator: true as const },
          {
            label: component ? "Archive component" : "Archive monitor",
            action: archive,
            fields: { monitorId: monitor.id },
          },
          {
            label: component ? "Remove component" : "Remove monitor",
            action: remove,
            fields: { monitorId: monitor.id },
            confirm: `Remove ${monitor.name} and its history?`,
            danger: true,
          },
        ]),
  ];
  function toggleEdit() {
    setShown({});
    setEditing((v) => !v);
    setConfirmRemove(false);
  }

  return (
    <ContextRow
      as="article"
      items={items}
      label={monitor.name}
      // Its own address on the tab, which Find links to; "edit" while its editor is out.
      id={editing ? "edit" : `monitor-${monitor.id}`}
      // A row of the sheet's list; with its editor out it is a form, which stays white.
      // Clear of the sticky band when its address brings it into view.
      className={`scroll-mt-24 px-4 py-4 lg:px-5 ${editing ? "" : "sheet-row"}`}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={`mt-[7px] size-2.5 shrink-0 rounded-full ${dot}`}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-[15.5px] leading-tight font-medium">
              {monitor.name}
            </h3>
            {chipLabel && (
              <StatusChip
                status={paused || late ? "unknown" : overall}
                label={chipLabel}
              />
            )}
          </div>
          <p className="text-muted mt-1 truncate text-[13.5px]">
            {component ? "Component" : TYPE_LABELS[monitor.type]}
            {monitor.groupName ? ` in ${monitor.groupName}` : ""},{" "}
            {vendor ? (
              <>
                follows{" "}
                <a
                  href={vendor.url}
                  target="_blank"
                  rel="noreferrer"
                  className="link"
                >
                  {vendor.name}
                </a>
                {vendor.component ? `, ${vendor.component}` : ""}
              </>
            ) : (
              describeTarget(monitor)
            )}
          </p>
          {extras.length > 0 && (
            <p className="mt-1.5 flex flex-wrap gap-1.5">
              {extras.map((x) => (
                <span
                  key={x}
                  className="bg-bg-sunken text-muted rounded px-1.5 py-0.5 text-[12.5px]"
                >
                  {x}
                </span>
              ))}
            </p>
          )}

          {!editing &&
            vendor &&
            (vendor.problem || vendor.incidents.length > 0) && (
              <div className="mt-3 text-[13.5px] leading-relaxed">
                {vendor.problem && (
                  <p className="text-muted">{vendor.problem}</p>
                )}
                {vendor.incidents.map((i) => (
                  <p key={i.url + i.name}>
                    <a
                      href={i.url}
                      target="_blank"
                      rel="noreferrer"
                      className="link"
                    >
                      {i.name}
                    </a>{" "}
                    <Link
                      href={`/app/${monitor.pageId}/incidents?${new URLSearchParams(
                        {
                          title: `${vendor.name}: ${i.name}`,
                          message: `${vendor.name} reports: ${i.name}. ${i.url}`,
                          impact:
                            vendor.state === "down" ? "partial" : "degraded",
                          monitor: monitor.id,
                        },
                      ).toString()}`}
                      className="link ml-1"
                    >
                      Open an incident
                    </Link>
                  </p>
                ))}
              </div>
            )}

          {!editing && component && (!vendor || vendor.state === null) && (
            <form
              onSubmit={stateAction}
              className="mt-3 flex flex-wrap items-center gap-2"
            >
              <input type="hidden" name="monitorId" value={monitor.id} />
              <span className="text-muted mr-1 text-[13.5px]">Set state</span>
              <span
                role="radiogroup"
                aria-label="State"
                className="bg-bg-sunken border-rule inline-flex gap-0.5 rounded-lg border p-[3px] text-[13px]"
              >
                {(["up", "slow", "down"] as const).map((s) => (
                  <button
                    key={s}
                    type="submit"
                    name="status"
                    value={s}
                    role="radio"
                    disabled={settingState}
                    aria-checked={glance.status === s}
                    className={`rounded-md px-2.5 py-1 font-medium pointer-coarse:min-h-10 ${
                      glance.status === s
                        ? "bg-bg-raised text-ink shadow-card"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    {word[s]}
                  </button>
                ))}
              </span>
              <FormMessage state={stateState} />
            </form>
          )}

          {!editing && monitor.type === "heartbeat" && heartbeatUrl && (
            <div className="mt-3 flex min-w-0 items-center gap-2 text-[13px]">
              <span className="text-muted shrink-0">Ping</span>
              <code className="min-w-0 flex-1 text-[12.5px] break-all">
                {heartbeatUrl}
              </code>
              <CopyButton
                text={heartbeatUrl}
                className="btn-ghost btn-sm shrink-0"
              />
            </div>
          )}

          {!editing && !component && (
            <>
              <MiniStrip
                buckets={glance.buckets}
                className="mt-3 h-3.5"
                widthPx={520}
              />
              <p className="text-muted mt-1.5 text-[13px]">
                {paused
                  ? "Paused by the server's limits."
                  : `${lastResult(glance, now)}.`}{" "}
                {glance.last24h.total === 0
                  ? "No checks in 24 h."
                  : `${formatCount(glance.last24h.total)} checks in 24 h, ${glance.last24h.total - glance.last24h.up} failed.`}
              </p>
            </>
          )}
        </div>

        {!component && !editing && (
          <div className="hidden shrink-0 gap-5 pt-0.5 sm:flex">
            <Readout
              value={
                glance.last24h.total === 0
                  ? "–"
                  : formatPercent(glance.last24h.up, glance.last24h.total)
              }
              unit="passed"
              tone={
                glance.last24h.total > 0 &&
                glance.last24h.up < glance.last24h.total
                  ? "text-fail"
                  : glance.last24h.total === 0
                    ? "text-muted"
                    : ""
              }
            />
            <Readout
              value={
                timed && glance.last24h.latencyMs !== null
                  ? `${formatCount(glance.last24h.latencyMs)} ms`
                  : "–"
              }
              unit="median"
              tone={
                timed && glance.last24h.latencyMs !== null
                  ? glance.status === "slow"
                    ? "text-slow"
                    : ""
                  : "text-muted"
              }
            />
          </div>
        )}
        <div className="flex max-w-[60%] shrink-0 flex-wrap items-center justify-end gap-1">
          {/* On a phone it is in the row's menu, which leaves the name its room. */}
          {!component && !paused && (
            <div className="hidden sm:block">
              <CheckNowButton monitorId={monitor.id} />
            </div>
          )}
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={toggleEdit}
          >
            {editing
              ? fromFile
                ? "Close"
                : "Cancel"
              : fromFile
                ? "Settings"
                : "Edit"}
          </button>
          <RowMenuButton />
        </div>
      </div>

      {editing && (
        <div className="pl-[1.375rem]">
          <form
            ref={editForm}
            onSubmit={action}
            className="border-rule mt-4 space-y-4 border-t pt-4"
          >
            <input type="hidden" name="monitorId" value={monitor.id} />
            {fromFile && <FromFile what="monitor" />}
            <fieldset disabled={fromFile} className="min-w-0 space-y-4">
              <MonitorFields
                groups={groups}
                regionLatency={glance.regionMedians}
                dayLatency={
                  LATENCY_TYPES.has(monitor.type) &&
                  glance.last24h.latencyMs != null
                    ? {
                        medianMs: glance.last24h.latencyMs,
                        p95Ms: glance.last24h.latencyP95 ?? null,
                      }
                    : null
                }
                defaults={{
                  name: monitor.name,
                  type: monitor.type,
                  url: monitor.url,
                  expectStatus: monitor.expectStatus,
                  groupName: monitor.groupName,
                  method: monitor.method,
                  headers: headerLines(monitor.headers),
                  body: monitor.body,
                  keyword: monitor.keyword,
                  keywordMode: monitor.keywordMode,
                  slowThresholdMs: monitor.slowThresholdMs,
                  slowThresholds: storedThresholds(monitor.slowThresholds),
                  port: monitor.port,
                  dnsType: monitor.dnsType,
                  dnsExpect: monitor.dnsExpect,
                  warnDays: monitor.warnDays,
                  heartbeatPeriodSeconds: monitor.heartbeatPeriodSeconds,
                  heartbeatGraceSeconds: monitor.heartbeatGraceSeconds,
                  vendorUrl: monitor.vendorUrl,
                  vendorComponent: monitor.vendorComponent,
                  latencyLocations: monitor.latencyLocations,
                  pinnedRegion: monitor.pinnedRegion,
                  homePlaces: monitor.homePlaces,
                  intervalSeconds: monitor.intervalSeconds,
                }}
                serverInterval={serverInterval}
                locations={locations}
                pinRegions={pinRegions}
                homeRegions={homeRegions}
              />
            </fieldset>
            {remote && <ProbeUrl form={editForm} />}
            <div
              className={`flex flex-wrap items-center gap-3 ${fromFile ? "hidden" : ""}`}
            >
              <button type="submit" disabled={pending} className="btn-primary">
                Save {component ? "component" : "monitor"}
              </button>
              <FormMessage state={shown} saved="Saved." />
            </div>
          </form>
          <div
            className={`border-rule mt-5 flex flex-wrap items-center justify-end gap-3 border-t pt-4 ${fromFile ? "hidden" : ""}`}
          >
            {confirmRemove ? (
              <>
                <span className="text-muted text-[13.5px]">
                  Remove {monitor.name} and its history?
                </span>
                <button
                  type="submit"
                  form={`remove-${monitor.id}`}
                  className="btn-danger btn-sm"
                >
                  Yes, remove it
                </button>
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  onClick={() => setConfirmRemove(false)}
                >
                  Keep it
                </button>
              </>
            ) : (
              <>
                <button
                  type="submit"
                  form={`archive-${monitor.id}`}
                  className="btn-ghost btn-sm"
                >
                  Archive
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm text-fail"
                  onClick={() => setConfirmRemove(true)}
                >
                  Remove this {component ? "component" : "monitor"}
                </button>
              </>
            )}
          </div>
          <form id={`remove-${monitor.id}`} action={remove}>
            <input type="hidden" name="monitorId" value={monitor.id} />
          </form>
          <form id={`archive-${monitor.id}`} action={archive}>
            <input type="hidden" name="monitorId" value={monitor.id} />
          </form>
        </div>
      )}
    </ContextRow>
  );
}
