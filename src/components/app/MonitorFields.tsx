"use client";

import { hostnameOf, withScheme } from "@/lib/address";
import { useId, useState } from "react";
import { MONITOR_TYPES, type MonitorType } from "@/db/schema";
import {
  DEFAULT_CERTIFICATE_WARN_DAYS,
  DEFAULT_DOMAIN_WARN_DAYS,
  DNS_TYPES,
  LATENCY_TYPES,
  REMOTE_TYPES,
  METHODS,
  TYPE_HINTS,
  TYPE_LABELS,
  TYPE_MIN_INTERVAL_SECONDS,
  MAX_SLOW_THRESHOLD_MS,
} from "@/lib/monitor-types";
import { formatInterval } from "@/lib/format";
import { VendorComponentSelect } from "./VendorComponentSelect";
import type { HomeRegionView } from "@/lib/locations";
import { isRegion, regionOf, type Region } from "@/lib/regions";
import { regionFieldName } from "@/lib/slow-thresholds";

export interface MonitorFieldDefaults {
  name: string;
  type: MonitorType;
  url: string;
  expectStatus: number | null;
  groupName: string | null;
  method: string;
  /** "Name: value" lines. */
  headers: string;
  body: string | null;
  keyword: string | null;
  keywordMode: "present" | "absent";
  slowThresholdMs: number | null;
  /** Some regions' own thresholds, by region. */
  slowThresholds?: Partial<Record<string, number>> | null;
  port: number | null;
  dnsType: string | null;
  dnsExpect: string | null;
  warnDays: number | null;
  heartbeatPeriodSeconds: number | null;
  heartbeatGraceSeconds: number | null;
  vendorUrl: string | null;
  vendorComponent: string | null;
  /** The monitor's own locations for response times; null follows the page. */
  latencyLocations?: string[] | null;
  /** Checked from this region alone; null is every region. */
  pinnedRegion?: string | null;
  /** The places its regions' checks run from; null follows the page. */
  homePlaces?: string[] | null;
  /** How often it is checked, when less often than the server; null is the server's. */
  intervalSeconds?: number | null;
}

/** The intervals offered past the server's own, in seconds. */
const INTERVALS = [120, 300, 600, 900, 1800, 3600, 6 * 3600, 12 * 3600, 86_400];

/**
 * How often to check: the server's interval (or the type's, for a type
 * that runs less often), or a longer one of the monitor's own.
 */
function IntervalField({
  type,
  serverInterval,
  saved,
}: {
  type: MonitorType;
  serverInterval: number;
  saved: number | null;
}) {
  const base = Math.max(serverInterval, TYPE_MIN_INTERVAL_SECONDS[type] ?? 0);
  const longer = INTERVALS.filter((s) => s > base);
  if (saved !== null && saved > base && !longer.includes(saved))
    longer.push(saved);
  longer.sort((a, b) => a - b);
  const label = (s: number) => {
    const text = formatInterval(s);
    return text[0].toUpperCase() + text.slice(1);
  };
  return (
    <label className="block">
      <span className="label">Check</span>
      <select
        name="intervalSeconds"
        // A saved interval the type's own already covers shows as the default.
        defaultValue={saved !== null && saved > base ? String(saved) : ""}
        className="field"
      >
        <option value="">
          {label(base)}
          {base === serverInterval ? ", the server's interval" : ""}
        </option>
        {longer.map((s) => (
          <option key={s} value={s}>
            {label(s)}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Whether any of the HTTP request options differ from their defaults. */
function hasOptions(d: MonitorFieldDefaults | undefined): boolean {
  return (
    d !== undefined &&
    (d.method !== "GET" ||
      d.expectStatus !== null ||
      d.headers !== "" ||
      (d.body ?? "") !== "" ||
      (d.keyword ?? "") !== "")
  );
}

/** Types with an address, whose name can come from its host. */
const ADDRESS_TYPES = new Set<MonitorType>([
  "http",
  "tcp",
  "dns",
  "ping",
  "certificate",
  "domain",
]);

/** The types offered when adding; the order is how often they are wanted. */
const PICKABLE: MonitorType[] = [...MONITOR_TYPES];

export function MonitorFields({
  defaults,
  groups = [],
  dayLatency = null,
  regionLatency = {},
  compact = false,
  autoFocus = false,
  onTypeChange,
  types,
  locations = null,
  pinRegions = [],
  homeRegions = [],
  serverInterval = null,
  resetKey,
}: {
  defaults?: MonitorFieldDefaults;
  /** The server's check interval in seconds; null leaves the choice out. */
  serverInterval?: number | null;
  /** Group names already on the page, offered as suggestions. */
  groups?: string[];
  /** The monitor's response times over the last day, to pick a threshold by. */
  dayLatency?: { medianMs: number; p95Ms: number | null } | null;
  /** Each region's median over the last day, for its own threshold. */
  regionLatency?: Partial<Record<string, number>>;
  compact?: boolean;
  /** Puts the cursor in the name field, for the first monitor of a new page. */
  autoFocus?: boolean;
  /** Told when the type picker changes, so the form around it can adapt. */
  onTypeChange?: (type: MonitorType) => void;
  /** The types on offer. Every type unless the team is out of monitors. */
  types?: MonitorType[];
  /**
   * The check locations to choose from for response times, when there is
   * more than one. Null leaves the choice out and the saved one stands.
   */
  locations?: Array<{ name: string; label: string }> | null;
  /**
   * The regions with a prober, the only ones a monitor can be pinned to:
   * its checks then come from those alone.
   */
  pinRegions?: Array<{ name: string; label: string }>;
  /**
   * The regions with places to pick between, with the page's pick in each:
   * the monitor can run a region's checks from a place of its own choosing.
   */
  homeRegions?: HomeRegionView[];
  /** Changes when the form around it is reset, e.g. after an add. */
  resetKey?: unknown;
}) {
  const offered = types ?? PICKABLE;
  const [chosen, setType] = useState<MonitorType>(
    defaults?.type ?? offered[0] ?? "http",
  );
  // The team ran out of monitors under the form: only a component is left,
  // and the picker follows without a remount, so a message above survives.
  const type = offered.includes(chosen) ? chosen : offered[0];
  const listId = useId();
  // The name an empty Name field gets, from the address typed below it;
  // cleared when the form around it is reset after an add.
  const [typed, setTyped] = useState({
    key: resetKey,
    host: hostnameOf(defaults?.url ?? ""),
  });
  const fromAddress = typed.key === resetKey ? typed.host : "";
  // What "Slow above" holds, for the region fields' placeholders.
  const [slowTyped, setSlowTyped] = useState({
    key: resetKey,
    value: defaults?.slowThresholdMs?.toString() ?? "",
  });
  const slowBase = slowTyped.key === resetKey ? slowTyped.value : "";
  const noteAddress = (value: string) =>
    setTyped({ key: resetKey, host: hostnameOf(value) });
  const editing = defaults !== undefined;
  const grid = compact ? "space-y-3" : "grid gap-3 sm:grid-cols-2";
  const host = (label = "Host") => (
    <label className="block">
      <span className="label">{label}</span>
      <input
        name="host"
        required
        inputMode="url"
        spellCheck={false}
        autoCapitalize="none"
        className="field"
        defaultValue={defaults?.url ?? ""}
        onChange={(e) => noteAddress(e.target.value)}
      />
    </label>
  );

  return (
    <div className="space-y-3">
      {editing ? (
        <input type="hidden" name="type" value={type} />
      ) : (
        <div>
          <span className="label">Type</span>
          <div
            className="flex flex-wrap gap-1.5"
            role="radiogroup"
            aria-label="Type"
          >
            {offered.map((t) => (
              <label
                key={t}
                className={`flex cursor-pointer items-center rounded-md border px-2.5 py-1 text-[13.5px] transition-colors pointer-coarse:min-h-11 ${
                  type === t
                    ? "border-ink bg-ink text-bg"
                    : "border-rule-strong text-muted hover:text-ink hover:border-ink"
                }`}
              >
                <input
                  type="radio"
                  name="type"
                  value={t}
                  checked={type === t}
                  onChange={() => {
                    setType(t);
                    onTypeChange?.(t);
                  }}
                  className="sr-only"
                />
                {TYPE_LABELS[t]}
              </label>
            ))}
          </div>
          <span className="hint">{TYPE_HINTS[type]}</span>
        </div>
      )}

      <div
        className={compact ? "space-y-3" : "grid gap-3 sm:grid-cols-[1fr_2fr]"}
      >
        <label className="block">
          <span className="label">Name</span>
          <input
            name="name"
            // Left empty, a monitor with an address is named after its host.
            required={!ADDRESS_TYPES.has(type)}
            maxLength={80}
            autoFocus={autoFocus}
            className="field"
            placeholder={ADDRESS_TYPES.has(type) ? fromAddress : undefined}
            defaultValue={defaults?.name}
          />
        </label>
        {type === "http" && (
          <label className="block">
            <span className="label">URL</span>
            <input
              name="url"
              required
              inputMode="url"
              spellCheck={false}
              autoCapitalize="none"
              className="field"
              placeholder="https://"
              defaultValue={defaults?.url}
              onChange={(e) => noteAddress(e.target.value)}
              // "example.com" is taken to mean https://example.com, and
              // shown that way before it is saved.
              onBlur={(e) => {
                e.target.value = withScheme(e.target.value);
              }}
            />
          </label>
        )}
        {type === "ping" && host()}
        {type === "dns" && host("Hostname to look up")}
        {type === "domain" && host("Domain")}
        {type === "tcp" && (
          <div className="grid grid-cols-[1fr_6rem] gap-3">
            {host()}
            <label className="block">
              <span className="label">Port</span>
              <input
                name="port"
                type="number"
                required
                min={1}
                max={65535}
                inputMode="numeric"
                className="field"
                defaultValue={defaults?.port ?? ""}
              />
            </label>
          </div>
        )}
        {type === "certificate" && (
          <div className="grid grid-cols-[1fr_6rem] gap-3">
            {host()}
            <label className="block">
              <span className="label">Port</span>
              <input
                name="port"
                type="number"
                min={1}
                max={65535}
                inputMode="numeric"
                className="field"
                placeholder="443"
                defaultValue={
                  defaults?.port && defaults.port !== 443 ? defaults.port : ""
                }
              />
            </label>
          </div>
        )}
      </div>

      {type === "tcp" && (
        <label className="block">
          <span className="label">Greeting must contain</span>
          <input
            name="keyword"
            maxLength={200}
            spellCheck={false}
            className="field"
            placeholder="connecting is enough"
            defaultValue={defaults?.keyword ?? ""}
          />
          <span className="hint">SMTP greets with 220, SSH with SSH-2.0.</span>
        </label>
      )}

      {type === "dns" && (
        <div className={grid}>
          <label className="block">
            <span className="label">Record</span>
            <select
              name="dnsType"
              className="field"
              defaultValue={defaults?.dnsType ?? "A"}
            >
              {DNS_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">Answer must contain</span>
            <input
              name="dnsExpect"
              maxLength={500}
              spellCheck={false}
              className="field"
              placeholder="any answer"
              defaultValue={defaults?.dnsExpect ?? ""}
            />
          </label>
        </div>
      )}

      {(type === "certificate" || type === "domain") && (
        <label className="block">
          <span className="label">Fail when fewer than</span>
          <div className="flex items-center gap-2">
            <input
              name="warnDays"
              type="number"
              min={1}
              max={365}
              inputMode="numeric"
              className="field max-w-[6rem]"
              placeholder={String(
                type === "certificate"
                  ? DEFAULT_CERTIFICATE_WARN_DAYS
                  : DEFAULT_DOMAIN_WARN_DAYS,
              )}
              defaultValue={defaults?.warnDays ?? ""}
            />
            <span className="text-muted text-[14.5px]">days remain</span>
          </div>
          <span className="hint">
            {type === "certificate"
              ? "Checked once an hour. An invalid or expired certificate fails at once."
              : "Asked of the registry a few times a day. Registries that publish no date pass."}
          </span>
        </label>
      )}

      {type === "heartbeat" && (
        <div className={grid}>
          <label className="block">
            <span className="label">Expect a ping every</span>
            <div className="flex items-center gap-2">
              <input
                name="periodMinutes"
                type="number"
                required
                min={1}
                max={60 * 24 * 31}
                inputMode="numeric"
                className="field max-w-[7rem]"
                defaultValue={
                  defaults?.heartbeatPeriodSeconds
                    ? Math.round(defaults.heartbeatPeriodSeconds / 60)
                    : ""
                }
              />
              <span className="text-muted text-[14.5px]">minutes</span>
            </div>
          </label>
          <label className="block">
            <span className="label">Grace</span>
            <div className="flex items-center gap-2">
              <input
                name="graceMinutes"
                type="number"
                min={0}
                max={60 * 24 * 7}
                inputMode="numeric"
                className="field max-w-[7rem]"
                defaultValue={
                  defaults?.heartbeatGraceSeconds !== null &&
                  defaults?.heartbeatGraceSeconds !== undefined
                    ? Math.round(defaults.heartbeatGraceSeconds / 60)
                    : ""
                }
              />
              <span className="text-muted text-[14.5px]">minutes</span>
            </div>
            <span className="hint">
              Down after two checks in a row find no ping within period plus
              grace. The URL to ping appears on the card after saving.
            </span>
          </label>
        </div>
      )}

      {type === "component" && editing && !defaults?.vendorUrl && (
        <label className="block">
          <span className="label">Follow a vendor</span>
          <input
            name="vendorUrl"
            maxLength={300}
            inputMode="url"
            spellCheck={false}
            autoCapitalize="none"
            placeholder="www.githubstatus.com"
            className="field"
          />
          <span className="hint">
            The vendor&apos;s status page. Save, then edit again to pick a part
            of it. Empty: you set the state.
          </span>
        </label>
      )}

      {type === "component" && defaults?.vendorUrl && (
        <VendorComponentSelect
          vendorUrl={defaults.vendorUrl}
          value={defaults.vendorComponent}
        />
      )}

      <div className={grid}>
        <label className="block">
          <span className="label">Group</span>
          <input
            name="groupName"
            maxLength={60}
            list={listId}
            className="field"
            defaultValue={defaults?.groupName ?? ""}
          />
          <datalist id={listId}>
            {groups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </label>
        {LATENCY_TYPES.has(type) && (
          <label className="block">
            <span className="label">Slow above</span>
            <div className="flex items-center gap-2">
              <input
                name="slowThresholdMs"
                type="number"
                min={1}
                max={MAX_SLOW_THRESHOLD_MS}
                inputMode="numeric"
                className="field max-w-[8rem]"
                placeholder="off"
                defaultValue={defaults?.slowThresholdMs ?? ""}
                onChange={(e) =>
                  setSlowTyped({ key: resetKey, value: e.target.value })
                }
              />
              <span className="text-muted text-[14.5px]">ms</span>
            </div>
            {dayLatency !== null && (
              <span className="hint">
                Median {dayLatency.medianMs.toLocaleString("en-US")} ms over 24
                hours
                {dayLatency.p95Ms !== null
                  ? `, 95% under ${dayLatency.p95Ms.toLocaleString("en-US")} ms`
                  : ""}
                .
              </span>
            )}
          </label>
        )}
        {LATENCY_TYPES.has(type) &&
          locations !== null &&
          locations.length > 1 && (
            <RegionThresholdFields
              // Drawn afresh when the form resets; named, as a sibling below is keyed by the same reset.
              key={`thresholds-${String(resetKey ?? "")}`}
              regions={locations}
              saved={defaults?.slowThresholds ?? null}
              base={slowBase}
              medians={regionLatency}
              compact={compact}
            />
          )}
        {LATENCY_TYPES.has(type) && locations !== null && (
          <LatencyLocations
            locations={locations}
            saved={defaults?.latencyLocations ?? null}
          />
        )}
        {REMOTE_TYPES.has(type) && serverInterval !== null && (
          <IntervalField
            key={`interval-${type}-${String(resetKey ?? "")}`}
            type={type}
            serverInterval={serverInterval}
            saved={defaults?.intervalSeconds ?? null}
          />
        )}
        {REMOTE_TYPES.has(type) &&
          locations !== null &&
          homeRegions.length > 0 && (
            <HomePlaces
              key={`home-${String(resetKey ?? "")}`}
              regions={homeRegions}
              saved={defaults?.homePlaces ?? null}
            />
          )}
        {REMOTE_TYPES.has(type) &&
          locations !== null &&
          (pinRegions.length > 0 || defaults?.pinnedRegion) && (
            <label className="block sm:col-span-2">
              <span className="label">Check from</span>
              <select
                name="pinnedRegion"
                defaultValue={defaults?.pinnedRegion ?? ""}
                className="field max-w-[16rem]"
              >
                <option value="">Every region</option>
                {pinRegions.map((l) => (
                  <option key={l.name} value={l.name}>
                    {l.label} only
                  </option>
                ))}
                {defaults?.pinnedRegion &&
                  !pinRegions.some((l) => l.name === defaults.pinnedRegion) && (
                    <option value={defaults.pinnedRegion}>
                      {defaults.pinnedRegion}, no prober there now
                    </option>
                  )}
              </select>
              <span className="hint">
                For a site that lets only some addresses in: checked from the
                probers in that region, nowhere else.
              </span>
            </label>
          )}
      </div>

      {type === "http" && (
        <details className="group" open={hasOptions(defaults)}>
          <summary className="text-muted hover:text-ink flex cursor-pointer items-center text-[13.5px] select-none pointer-coarse:min-h-11">
            Request options
          </summary>
          <div className={`mt-3 ${grid}`}>
            <label className="block">
              <span className="label">Method</span>
              <select
                name="method"
                className="field"
                defaultValue={defaults?.method ?? "GET"}
              >
                {METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="label">Expected status</span>
              <input
                name="expectStatus"
                type="number"
                min={100}
                max={599}
                inputMode="numeric"
                className="field"
                placeholder="any 2xx"
                defaultValue={defaults?.expectStatus ?? ""}
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="label">Keyword</span>
              <div className="flex gap-2">
                <select
                  name="keywordMode"
                  className="field w-auto shrink-0"
                  defaultValue={defaults?.keywordMode ?? "present"}
                  aria-label="Keyword rule"
                >
                  <option value="present">must contain</option>
                  <option value="absent">must not contain</option>
                </select>
                <input
                  name="keyword"
                  maxLength={200}
                  className="field min-w-0 flex-1"
                  defaultValue={defaults?.keyword ?? ""}
                />
              </div>
            </label>
            <label className="block sm:col-span-2">
              <span className="label">Headers</span>
              <textarea
                name="headers"
                rows={2}
                spellCheck={false}
                className="field font-mono text-[13.5px]"
                placeholder="Name: value"
                defaultValue={defaults?.headers ?? ""}
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="label">Body</span>
              <textarea
                name="body"
                rows={2}
                spellCheck={false}
                className="field font-mono text-[13.5px]"
                defaultValue={defaults?.body ?? ""}
              />
            </label>
          </div>
        </details>
      )}
    </div>
  );
}

/**
 * Which locations count toward the monitor's response time: its page's
 * choice, or its own. Sent as one field: empty for the page's choice, a
 * JSON list for its own, so an empty list is refused rather than read as
 * the page's.
 */
/**
 * A threshold of its own for some regions: a reading from one is slow
 * above its number instead of the one above. Empty fields use the one
 * above; "The same in every region" clears them all.
 */
function RegionThresholdFields({
  regions,
  saved,
  base,
  medians,
  compact,
}: {
  regions: Array<{ name: string; label: string }>;
  saved: Partial<Record<string, number>> | null;
  /** What "Slow above" holds now, shown in the empty fields. */
  base: string;
  medians: Partial<Record<string, number>>;
  compact: boolean;
}) {
  const [own, setOwn] = useState(regions.some((r) => saved?.[r.name] != null));
  return (
    <div className="space-y-3 sm:col-span-2">
      <label className="block">
        <span className="label">Slow above, by region</span>
        <select
          className="field max-w-[16rem]"
          value={own ? "own" : "same"}
          onChange={(e) => setOwn(e.target.value === "own")}
        >
          <option value="same">The same in every region</option>
          <option value="own">Different in some regions</option>
        </select>
        {own && <span className="hint">Empty: the number above.</span>}
      </label>
      {own ? (
        <div
          className={`grid grid-cols-2 gap-3 ${compact ? "" : "sm:grid-cols-3"}`}
        >
          {regions.map((r) => {
            const median = medians[r.name];
            return (
              <label key={r.name} className="block">
                <span className="label">{r.label}</span>
                <div className="flex items-center gap-2">
                  <input
                    name={regionFieldName(r.name as Region)}
                    type="number"
                    min={1}
                    max={MAX_SLOW_THRESHOLD_MS}
                    inputMode="numeric"
                    className="field max-w-[8rem]"
                    placeholder={base === "" ? "off" : base}
                    defaultValue={saved?.[r.name] ?? ""}
                  />
                  <span className="text-muted text-[14.5px]">ms</span>
                </div>
                {median != null && (
                  <span className="hint">
                    Median {median.toLocaleString("en-US")} ms over 24 hours.
                  </span>
                )}
              </label>
            );
          })}
        </div>
      ) : (
        regions.map((r) => (
          <input
            key={r.name}
            type="hidden"
            name={regionFieldName(r.name as Region)}
            value=""
          />
        ))
      )}
    </div>
  );
}

function LatencyLocations({
  locations,
  saved,
}: {
  locations: Array<{ name: string; label: string }>;
  saved: string[] | null;
}) {
  // A saved list naming only retired regions shows as the page's choice,
  // which is what saving the form would leave. A place, as lists named
  // before regions, stands for its region.
  const kept = [
    ...new Set(
      (saved ?? []).map((name) => (isRegion(name) ? name : regionOf(name))),
    ),
  ].filter((name) => locations.some((l) => l.name === name));
  const [own, setOwn] = useState(kept.length > 0);
  const [picked, setPicked] = useState<string[]>(
    kept.length > 0 ? kept : locations.map((l) => l.name),
  );
  const toggle = (name: string, on: boolean) =>
    setPicked((now) =>
      on ? [...now, name] : now.filter((other) => other !== name),
    );
  return (
    <div className="space-y-2 sm:col-span-2">
      <label className="block">
        <span className="label">Response times from</span>
        <select
          className="field max-w-[16rem]"
          value={own ? "own" : "page"}
          onChange={(e) => setOwn(e.target.value === "own")}
        >
          <option value="page">The page&apos;s regions</option>
          <option value="own">These regions</option>
        </select>
      </label>
      <input
        type="hidden"
        name="latencyLocations"
        value={
          own
            ? JSON.stringify(
                locations
                  .map((l) => l.name)
                  .filter((name) => picked.includes(name)),
              )
            : ""
        }
      />
      {own && (
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-[14.5px]">
          {locations.map((l) => (
            <label key={l.name} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={picked.includes(l.name)}
                onChange={(e) => toggle(l.name, e.target.checked)}
                className="size-4 accent-[var(--brand)]"
              />
              {l.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Where each region's checks run from for this monitor: the page's choice,
 * the fastest place, or a place. Sent as one list, empty for the page's.
 */
function HomePlaces({
  regions,
  saved,
}: {
  regions: HomeRegionView[];
  saved: string[] | null;
}) {
  const savedIn = (region: string) =>
    (saved ?? []).find((name) =>
      isRegion(name) ? name === region : regionOf(name) === region,
    ) ?? "";
  const [picked, setPicked] = useState<Record<string, string>>(() =>
    Object.fromEntries(regions.map((r) => [r.region, savedIn(r.region)])),
  );
  const chosen = regions.map((r) => picked[r.region]).filter(Boolean);
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-3 sm:col-span-2">
      {regions.map((r) => {
        const value = picked[r.region] ?? "";
        const page =
          r.named === null
            ? "Fastest place"
            : (r.places.find((p) => p.name === r.named)?.label ?? r.named);
        // A saved place no longer on offer still shows as what is saved.
        const extra =
          value !== "" &&
          value !== r.region &&
          !r.places.some((p) => p.name === value)
            ? [{ name: value, label: `${value}, not one of your places now` }]
            : [];
        return (
          <label key={r.region} className="block w-full max-w-[16rem]">
            <span className="label">Home place in {r.label}</span>
            <select
              className="field max-w-[16rem]"
              value={value}
              onChange={(e) =>
                setPicked((now) => ({ ...now, [r.region]: e.target.value }))
              }
            >
              <option value="">Same as the page ({page})</option>
              <option value={r.region}>Fastest place</option>
              {[...r.places, ...extra].map((p) => (
                <option key={p.name} value={p.name}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
        );
      })}
      <input
        type="hidden"
        name="homePlaces"
        value={chosen.length > 0 ? JSON.stringify(chosen) : ""}
      />
    </div>
  );
}
