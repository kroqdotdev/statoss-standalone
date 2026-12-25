import type { Metadata } from "next";
import Link from "next/link";
import { FormSection } from "@/components/app/FormSection";
import { PageHeader } from "@/components/app/PageHeader";
import { AddProber, ProberEdit } from "@/components/app/ProberForms";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { env } from "@/lib/env";
import { flyRegions } from "@/lib/fly-places";
import { formatDuration } from "@/lib/format";
import { homeRegion, locationLabel } from "@/lib/locations";
import { proberInfo } from "@/lib/prober";
import { storedProbers } from "@/lib/prober-registry";
import { allRegions, regionName, regionOf } from "@/lib/regions";
import { requireAdmin } from "@/lib/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Probers" };

/** One prober as the list shows it. */
interface Row {
  name: string;
  label: string;
  /** Its own label, as stored; empty when it shows its name or Fly.io's. */
  storedLabel: string;
  region: string;
  /** Its region as it was given, for the field. */
  regionText: string;
  online: boolean;
  lastSeen: number | null;
  firstSeen: number | null;
  /** Checks it answered since this server started. */
  results: number;
  spare: boolean;
  fly: boolean;
}

/**
 * Probers, for the admin alone: where checks run from. Every prober that
 * polls takes turns for every monitor; this lists them with where they
 * are, whether they poll, and lets the admin rename, move or remove one,
 * and add another.
 */
export default async function ProbersPage() {
  await requireAdmin();
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const live = new Map(proberInfo(now).probers.map((p) => [p.name, p]));
  const stored = storedProbers(db);
  const names = [
    ...new Set([...stored.map((p) => p.name), ...live.keys()]),
  ].filter((name) => name !== env.proberName);
  const byName = new Map(stored.map((p) => [p.name, p]));
  const rows: Row[] = names
    .map((name) => {
      const row = byName.get(name);
      const seen = live.get(name);
      return {
        name,
        label: locationLabel(name),
        storedLabel: row?.label ?? "",
        region: regionName(regionOf(name)),
        regionText: row?.region ?? regionName(regionOf(name)),
        online: seen?.online ?? false,
        lastSeen: seen?.lastSeen ?? row?.lastSeenAt ?? null,
        firstSeen: row?.firstSeenAt ?? null,
        results: seen?.results ?? 0,
        spare: env.proberSpares.includes(name),
        fly: row?.source === "fly" && row.flyMachineId !== null,
      };
    })
    .sort(
      (a, b) =>
        a.region.localeCompare(b.region) || a.label.localeCompare(b.label),
    );
  const regions = [
    ...new Set([
      ...allRegions().map(regionName),
      ...stored.map((p) => p.region),
    ]),
  ];
  const flyReady = env.flyApiToken !== undefined;
  return (
    <>
      <PageHeader
        title="Probers"
        sub="Where checks run from. Only the admin sees this screen."
        actions={
          <Link href="/app/server" className="btn-secondary btn-sm">
            Server
          </Link>
        }
      />

      <FormSection
        title="Probers"
        description="Every prober that polls takes turns checking every monitor, and a failure one of them sees is looked at again by another in its region. Probers in PROBER_SPARES only stand in where a region is short of one."
      >
        <ul className="sheet sheet-list">
          <li className="sheet-row px-4 py-3 lg:px-5">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="font-medium">{env.homeLabel}</span>
              <span className="text-muted text-[13.5px]">
                {regionName(homeRegion())}
              </span>
              <span className="chip bg-up-tint text-up">Online</span>
            </div>
            <p className="text-muted mt-0.5 text-[13.5px]">
              This server checks from where it runs, in HOME_REGION
              {env.proberName
                ? `, through its own prober ${env.proberName}`
                : ""}
              .
            </p>
          </li>
          {rows.map((r) => (
            <li key={r.name} className="sheet-row px-4 py-3 lg:px-5">
              <details>
                <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-medium break-words">{r.label}</span>
                  {r.label !== r.name && (
                    <code className="text-muted font-mono text-[12.5px]">
                      {r.name}
                    </code>
                  )}
                  <span className="text-muted text-[13.5px]">{r.region}</span>
                  {r.online ? (
                    <span className="chip bg-up-tint text-up">Online</span>
                  ) : r.lastSeen === null ? (
                    <span className="chip bg-bg-sunken text-muted">
                      Starting
                    </span>
                  ) : (
                    <span className="chip bg-bg-sunken text-muted">
                      Offline
                    </span>
                  )}
                  {r.spare && (
                    <span className="chip bg-bg-sunken text-muted">Spare</span>
                  )}
                  {r.fly && (
                    <span className="chip bg-bg-sunken text-muted">Fly.io</span>
                  )}
                  <span className="text-muted ml-auto text-[13.5px] tabular-nums">
                    {r.results.toLocaleString("en-US")}{" "}
                    {r.results === 1 ? "check" : "checks"} since this server
                    started
                  </span>
                </summary>
                <p className="text-muted mt-1 text-[13.5px]">
                  {r.online
                    ? "Polling now."
                    : r.lastSeen === null
                      ? "Not polled yet."
                      : `Last polled ${formatDuration(now - r.lastSeen)} ago.`}
                  {r.firstSeen !== null && (
                    <>
                      {" "}
                      First seen{" "}
                      <LocalTime ts={r.firstSeen} style="when" now={now} />.
                    </>
                  )}
                </p>
                <ProberEdit
                  name={r.name}
                  label={r.storedLabel}
                  region={r.regionText}
                  regions={regions}
                  fly={r.fly}
                  canStop={flyReady}
                />
              </details>
            </li>
          ))}
        </ul>
        {rows.length === 0 && (
          <p className="text-muted mt-3 text-[14px]">
            No prober has polled yet, so every check runs on this server. Add
            one below to check from somewhere else too.
          </p>
        )}
      </FormSection>

      <FormSection
        title="Add a prober"
        description="A prober is one small script that asks this server for checks, runs them, and sends back what it saw. Nothing connects to it, so it works behind a firewall or NAT."
      >
        <AddProber
          url={env.appUrl.replace(/\/$/, "")}
          secret={env.proberSecret}
          image={env.proberImage}
          flyRegions={flyRegions().map((p) => ({
            code: p.code,
            label: p.label,
          }))}
          flyReady={flyReady}
          flyApp={env.flyProberApp}
        />
      </FormSection>
    </>
  );
}
