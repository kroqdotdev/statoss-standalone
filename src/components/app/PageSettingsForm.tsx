"use client";

import { FromFile } from "./FromFile";
import { useState } from "react";
import { updatePage, type ActionState } from "@/app/app/actions";
import { normalizeSlug } from "@/lib/slug";
import { FormMessage } from "./FormMessage";
import { SaveBar } from "./SaveBar";
import { SettingsSection } from "./SettingsSection";
import { useFormAction } from "./useFormAction";

/** "43 min" of allowed downtime in 30 days at a target percentage. */
function budgetMinutes(target: number): string {
  const minutes = Math.round(((100 - target) / 100) * 30 * 24 * 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${h} h` : `${h} h ${rest} min`;
}

/**
 * The General screen's form, with one Save: what the page is called and
 * where it lives, the lines under its headline, the uptime it aims for,
 * and which regions its figures come from.
 */
export function PageSettingsForm({
  page,
  addressPrefix,
  addressSuffix,
  regions,
  fromFile = null,
}: {
  page: {
    id: string;
    name: string;
    slug: string;
    description: string;
    supportUrl: string;
    uptimeTarget: number | null;
  };
  addressPrefix: string;
  addressSuffix: string;
  /**
   * The regions to choose from, with the ones that set the response time
   * and the ones whose outages count. Null with one region: the section is not drawn.
   */
  regions: {
    locations: Array<{ name: string; label: string }>;
    latency: string[];
    uptime: string[];
    /** The regions with places to pick between, and the page's pick in each. */
    home: Array<{
      region: string;
      label: string;
      places: Array<{ name: string; label: string }>;
      named: string | null;
    }>;
  } | null;
  /** What config.yaml sets on a page it made; null for one made here. */
  fromFile?: string[] | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(updatePage, {});
  const lock = (key: string) => fromFile?.includes(key) ?? false;
  const [slug, setSlug] = useState(page.slug);
  const [name, setName] = useState(page.name);
  const [target, setTarget] = useState<number | null>(page.uptimeTarget);
  return (
    <form onSubmit={action}>
      {fromFile && <FromFile what="page" className="mb-6" />}
      <SettingsSection
        title="Page"
        description="Its name and the address visitors open."
      >
        <div className="space-y-5">
          <label className="block">
            <span className="label">Name</span>
            <input
              name="name"
              readOnly={lock("name")}
              required
              maxLength={80}
              className="field"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <span className="hint">
              The headline reads &quot;{name.trim() || "Your page"} is up.&quot;
              Alerts and update emails start with it.
            </span>
          </label>
          <div>
            <label className="label" htmlFor="slug">
              Address
            </label>
            <div className="bg-bg-raised focus-within:border-ink flex items-stretch rounded-lg border border-[var(--field-border)] transition-[border-color,box-shadow] focus-within:shadow-[0_0_0_3px_var(--up-soft)]">
              <span className="border-rule bg-bg-sunken text-muted flex items-center rounded-l-lg border-r px-3 text-[14.5px]">
                {addressPrefix}
              </span>
              <input
                id="slug"
                name="slug"
                readOnly={lock("slug")}
                required
                maxLength={40}
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent px-3 py-2.5 text-[15px] outline-none"
                value={slug}
                onChange={(e) => setSlug(normalizeSlug(e.target.value))}
              />
              {addressSuffix && (
                <span className="border-rule bg-bg-sunken text-muted flex items-center rounded-r-lg border-l px-3 text-[14.5px]">
                  {addressSuffix}
                </span>
              )}
            </div>
            {slug !== page.slug ? (
              <span className="hint text-timeout-ink">
                Saving moves the page to {addressPrefix}
                {slug}
                {addressSuffix}. Links to the old address stop working.
              </span>
            ) : (
              <span className="hint">
                A domain of your own is set under Domain.
              </span>
            )}
          </div>
        </div>
      </SettingsSection>
      <SettingsSection
        title="Under the headline"
        description="Two optional lines visitors read first."
      >
        <div className="space-y-5">
          <label className="block">
            <span className="label">Description</span>
            <input
              name="description"
              readOnly={lock("description")}
              maxLength={200}
              className="field"
              defaultValue={page.description}
            />
            <span className="hint">
              One line under the headline, also what search results show.
            </span>
          </label>
          <label className="block">
            <span className="label">Support link</span>
            <input
              name="supportUrl"
              readOnly={lock("supportUrl")}
              maxLength={300}
              spellCheck={false}
              className="field"
              placeholder="https:// or mailto:"
              defaultValue={page.supportUrl}
            />
            <span className="hint">
              A Contact support link beside Get updates. Empty: no link.
            </span>
          </label>
        </div>
      </SettingsSection>
      <SettingsSection
        title="Uptime target"
        description="The downtime the page allows itself each month."
      >
        <label className="block">
          <span className="label">Target</span>
          <div className="flex items-center gap-2">
            <input
              name="uptimeTarget"
              readOnly={lock("uptimeTarget")}
              type="number"
              min={90}
              max={99.999}
              step={0.001}
              inputMode="decimal"
              className="field max-w-[8rem]"
              placeholder="off"
              defaultValue={page.uptimeTarget ?? ""}
              onChange={(e) => {
                const v = Number(e.target.value.replace(",", "."));
                setTarget(e.target.value === "" || Number.isNaN(v) ? null : v);
              }}
            />
            <span className="text-muted text-[14.5px]">%</span>
          </div>
          <span className="hint">
            {target === null
              ? "Empty: the page shows no downtime budget."
              : `${budgetMinutes(target)} of downtime in 30 days.`}
          </span>
        </label>
      </SettingsSection>
      {regions !== null && (
        <SettingsSection
          title="Regions"
          description="Where checks run from, which regions set the response time, and which outages count."
        >
          <div className="space-y-5">
            {regions.home.length > 0 && (
              <fieldset className="min-w-0 space-y-2 text-[14.5px] leading-snug">
                <legend className="label">Home place</legend>
                <input type="hidden" name="hasHomePlaces" value="1" />
                <div className="flex flex-wrap gap-x-5 gap-y-3">
                  {regions.home.map((r) => (
                    <label
                      key={r.region}
                      className="block w-full max-w-[16rem]"
                    >
                      <span className="text-muted mb-1 block text-[13.5px]">
                        {r.label}
                      </span>
                      <select
                        name="homePlaces"
                        defaultValue={r.named ?? ""}
                        className="field max-w-[16rem]"
                      >
                        <option value="">Fastest place</option>
                        {r.places.map((p) => (
                          <option key={p.name} value={p.name}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
                <span className="hint">
                  A place picked here runs every check in its region; the others
                  look again at failures and slow readings. A monitor can choose
                  its own.
                </span>
              </fieldset>
            )}
            <fieldset className="min-w-0 space-y-2 text-[14.5px] leading-snug">
              <legend className="label">Response times from</legend>
              <input type="hidden" name="hasLatency" value="1" />
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {regions.locations.map((l) => (
                  <label key={l.name} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      name="latencyLocations"
                      value={l.name}
                      defaultChecked={regions.latency.includes(l.name)}
                      className="size-4 accent-[var(--brand)]"
                    />
                    {l.label}
                  </label>
                ))}
              </div>
              <span className="hint">
                The page shows the median of these. A monitor can choose its
                own.
              </span>
            </fieldset>
            <fieldset className="min-w-0 space-y-2 text-[14.5px] leading-snug">
              <legend className="label">Outages count in</legend>
              <input type="hidden" name="hasUptimeRegions" value="1" />
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {regions.locations.map((r) => (
                  <label key={r.name} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      name="uptimeRegions"
                      value={r.name}
                      defaultChecked={regions.uptime.includes(r.name)}
                      className="size-4 accent-[var(--brand)]"
                    />
                    {r.label}
                  </label>
                ))}
              </div>
              <span className="hint">
                An outage elsewhere shows on that region&apos;s lane only.
              </span>
            </fieldset>
          </div>
        </SettingsSection>
      )}
      <input type="hidden" name="pageId" value={page.id} />
      <SaveBar>
        <button type="submit" disabled={pending} className="btn-primary">
          Save page
        </button>
        <FormMessage state={state} saved="Page saved." />
      </SaveBar>
    </form>
  );
}
