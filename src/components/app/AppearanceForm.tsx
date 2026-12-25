"use client";

import { FromFile, Kept } from "./FromFile";
import { useId, useState } from "react";
import {
  updateAppearance,
  uploadAsset,
  type ActionState,
} from "@/app/app/actions";
import { nearSignal } from "@/lib/accent";
import { timezoneGroups } from "@/lib/format";
import type { RangeKey } from "@/lib/ranges";
import { OVERVIEW_MIN } from "@/lib/overview";
import {
  CUSTOM_CSS_MAX,
  FOOTER_LABEL_MAX,
  FOOTER_LINKS_MAX,
} from "@/lib/page-customization";
import { AppearancePreview } from "./AppearancePreview";
import { FormMessage } from "./FormMessage";
import { SaveBar } from "./SaveBar";
import { SettingsSection } from "./SettingsSection";
import { useFormAction } from "./useFormAction";

/** One image slot: what is there now, a file field, and a remove button. */
function AssetField({
  pageId,
  kind,
  current,
  hint,
}: {
  pageId: string;
  kind: "logo" | "favicon";
  /** The image's URL when one is set. */
  current: string | null;
  hint: string;
}) {
  const [state, action, pending] = useFormAction<ActionState>(uploadAsset, {});
  const label = kind === "logo" ? "Logo" : "Favicon";
  const inputId = useId();
  return (
    <form onSubmit={action} className="space-y-2">
      <input type="hidden" name="pageId" value={pageId} />
      <input type="hidden" name="kind" value={kind} />
      <label htmlFor={inputId} className="label">
        {label}
      </label>
      <div className="flex flex-wrap items-center gap-3">
        {current && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={current}
            alt={`The page's ${kind}`}
            className={`bg-bg-sunken rounded-md object-contain ${
              kind === "logo" ? "h-10 max-w-[10rem]" : "size-8"
            }`}
          />
        )}
        <input
          id={inputId}
          type="file"
          name="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/x-icon"
          className="file:btn-secondary file:btn-sm text-[13.5px] file:mr-3"
        />
        <button
          type="submit"
          disabled={pending}
          className="btn-secondary btn-sm"
        >
          {pending ? "Saving" : "Upload"}
        </button>
        {current && (
          <button
            type="submit"
            name="remove"
            value="1"
            disabled={pending}
            className="btn-ghost btn-sm"
          >
            Remove
          </button>
        )}
      </div>
      <span className="hint">{hint}</span>
      <FormMessage state={state} />
    </form>
  );
}

export function AppearanceForm({
  page,
  monitors,
  logoUrl,
  faviconUrl,
  timezones,
  ranges,
  fromFile = null,
}: {
  page: {
    id: string;
    name: string;
    description: string | null;
    supportUrl: string | null;
    accent: string;
    theme: "auto" | "light" | "dark";
    timezone: string;
    noindex: boolean;
    showDeploys: boolean;
    showLocations: boolean;
    /** Null when the page has no vendor components. */
    vendorsCount: boolean | null;
    /** The range the page opens on, within what the server keeps. */
    defaultRange: RangeKey;
    foldGroups: boolean;
    overview: boolean;
    /** Null when the poweredBy setting is off for every page: the box is not drawn. */
    poweredBy: boolean | null;
    customCss: string;
    footerLinks: Array<{ label: string; url: string }>;
  };
  /** The ranges the server keeps, for the opening range. */
  ranges: Array<{ key: RangeKey; label: string }>;
  logoUrl: string | null;
  faviconUrl: string | null;
  timezones: string[];
  /** The page's monitors in page order, and whether each is in the overview. */
  monitors: Array<{
    id: string;
    name: string;
    group: string | null;
    listed: boolean;
  }>;
  /** What config.yaml sets on a page it made; null for one made here. */
  fromFile?: string[] | null;
}) {
  const [state, action, pending] = useFormAction<ActionState>(
    updateAppearance,
    {},
  );
  const lock = (key: string) => fromFile?.includes(key) ?? false;
  const [accent, setAccent] = useState(page.accent);
  const [theme, setTheme] = useState(page.theme);
  const [overview, setOverview] = useState(page.overview);
  const near = nearSignal(accent.trim().toLowerCase());
  const box = "mt-0.5 size-4 shrink-0 accent-[var(--brand)]";
  const tick = "flex items-start gap-3 text-[14.5px] leading-snug";
  return (
    <>
      <SettingsSection
        title="Logo and icon"
        description="Saved as soon as they are uploaded."
      >
        <div className="space-y-6">
          <AssetField
            pageId={page.id}
            kind="logo"
            current={logoUrl}
            hint="Above the headline and at the top of update emails. Up to 512 KB: PNG, JPEG, WebP, GIF or SVG."
          />
          <AssetField
            pageId={page.id}
            kind="favicon"
            current={faviconUrl}
            hint="The icon in the visitor's browser tab. Without one, the logo is used."
          />
        </div>
      </SettingsSection>
      <form onSubmit={action}>
        {fromFile && <FromFile what="page" className="mb-6" />}
        <SettingsSection
          title="Colours"
          description="The preview shows the page as visitors will see it."
        >
          <div className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="label">Accent colour</span>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    aria-label="Pick the accent colour"
                    value={/^#[0-9a-f]{6}$/i.test(accent) ? accent : "#161715"}
                    onChange={(e) => setAccent(e.target.value)}
                    disabled={lock("accent")}
                    className="border-rule-strong size-10 shrink-0 cursor-pointer rounded-lg border bg-transparent p-1"
                  />
                  <input
                    name="accent"
                    readOnly={lock("accent")}
                    value={accent}
                    onChange={(e) => setAccent(e.target.value)}
                    maxLength={7}
                    spellCheck={false}
                    className="field font-mono"
                    placeholder="default"
                  />
                </div>
                <span className="hint">
                  Links, buttons and the subscribe box. Empty: the text colour.
                </span>
                {near && (
                  <span className="text-timeout-ink mt-1.5 block text-[13.5px] leading-snug">
                    Close to the colour the page uses for {near}.
                  </span>
                )}
              </label>
              <label className="block">
                <span className="label">Theme</span>
                <select
                  name="theme"
                  disabled={lock("theme")}
                  className="field"
                  value={theme}
                  onChange={(e) => setTheme(e.target.value as typeof theme)}
                >
                  <option value="auto">Follow the visitor&apos;s system</option>
                  <option value="light">Always light</option>
                  <option value="dark">Always dark</option>
                </select>
                {lock("theme") && <Kept name="theme" value={theme} />}
                <span className="hint">
                  {theme === "auto"
                    ? "Light or dark, as each visitor's device is set."
                    : `Every visitor sees the page ${theme}.`}
                </span>
              </label>
            </div>
            <AppearancePreview
              name={page.name}
              description={page.description}
              logoUrl={logoUrl}
              support={page.supportUrl !== null}
              accent={accent}
              theme={theme}
            />
          </div>
        </SettingsSection>
        <SettingsSection
          title="Monitors"
          description="How the monitors and their history are drawn."
        >
          <div className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="label">Page opens on</span>
                <select
                  name="defaultRange"
                  disabled={lock("defaultRange")}
                  className="field"
                  defaultValue={page.defaultRange}
                >
                  {ranges.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.label}
                    </option>
                  ))}
                </select>
                {lock("defaultRange") && (
                  <Kept name="defaultRange" value={page.defaultRange} />
                )}
                <span className="hint">
                  The range visitors see first. They can switch.
                </span>
              </label>
              <label className="block">
                <span className="label">Time zone</span>
                <select
                  name="timezone"
                  disabled={lock("timezone")}
                  defaultValue={page.timezone}
                  className="field"
                >
                  {timezoneGroups(timezones, page.timezone).map(
                    ({ group, zones }) => (
                      <optgroup key={group} label={group}>
                        {zones.map((z) => (
                          <option key={z.value} value={z.value}>
                            {z.label}
                          </option>
                        ))}
                      </optgroup>
                    ),
                  )}
                </select>
                {lock("timezone") && (
                  <Kept name="timezone" value={page.timezone} />
                )}
                <span className="hint">
                  Visitors see times in their own zone. This one shows until the
                  page has loaded.
                </span>
              </label>
            </div>
            <div>
              <label className={tick}>
                <input
                  type="checkbox"
                  name="overview"
                  checked={overview}
                  onChange={(e) => setOverview(e.target.checked)}
                  disabled={lock("overview")}
                  className={box}
                />
                {lock("overview") && (
                  <Kept name="overview" value={page.overview && "on"} />
                )}
                <span>
                  List every monitor under the headline
                  <span className="hint">
                    Each name with its state, linked to its details. Shown on
                    pages with {OVERVIEW_MIN} monitors or more.
                  </span>
                </span>
              </label>
              {overview && monitors.length > 0 && (
                <fieldset className="mt-3 ml-7">
                  <legend className="label">In the list</legend>
                  <input type="hidden" name="hasOverviewList" value="1" />
                  <div className="border-rule max-h-72 overflow-y-auto rounded-lg border px-3 py-2">
                    <div className="gap-x-6 sm:columns-2">
                      {monitors.map((m) => (
                        <label
                          key={m.id}
                          className="flex break-inside-avoid items-baseline gap-2.5 py-1 text-[14px]"
                        >
                          <input
                            type="hidden"
                            name="overviewOffered"
                            value={m.id}
                          />
                          <input
                            type="checkbox"
                            name="overviewMonitor"
                            value={m.id}
                            defaultChecked={m.listed}
                            className="size-3.5 shrink-0 translate-y-[2px] accent-[var(--brand)]"
                          />
                          <span className="min-w-0">
                            {m.name}
                            {m.group && (
                              <span className="text-muted"> in {m.group}</span>
                            )}
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <span className="hint">
                    A monitor left out is listed anyway while it is down, slow
                    or in an open incident.
                  </span>
                </fieldset>
              )}
            </div>
            <label className={tick}>
              <input
                type="checkbox"
                name="foldGroups"
                defaultChecked={page.foldGroups}
                disabled={lock("foldGroups")}
                className={box}
              />
              {lock("foldGroups") && (
                <Kept
                  name="foldGroups"
                  value={page.foldGroups === true && "on"}
                />
              )}
              <span>
                Fold groups where everything is up
                <span className="hint">
                  Such a group shows as one row until a visitor opens it.
                </span>
              </span>
            </label>
            <label className={tick}>
              <input
                type="checkbox"
                name="showLocations"
                defaultChecked={page.showLocations}
                disabled={lock("showLocations")}
                className={box}
              />
              {lock("showLocations") && (
                <Kept
                  name="showLocations"
                  value={page.showLocations === true && "on"}
                />
              )}
              <span>
                Show each region
                <span className="hint">
                  A line per region under the headline, and a lane per region
                  under each monitor&apos;s bars.
                </span>
              </span>
            </label>
            <label className={tick}>
              <input
                type="checkbox"
                name="showDeploys"
                defaultChecked={page.showDeploys}
                disabled={lock("showDeploys")}
                className={box}
              />
              {lock("showDeploys") && (
                <Kept
                  name="showDeploys"
                  value={page.showDeploys === true && "on"}
                />
              )}
              <span>
                Show deploy markers to visitors
                <span className="hint">
                  Markers posted through the API always show in the dashboard.
                </span>
              </span>
            </label>
          </div>
        </SettingsSection>
        {page.vendorsCount !== null && (
          <SettingsSection
            title="Page status"
            description="What the headline, badge and status.json go by."
          >
            <label className={tick}>
              <input type="hidden" name="hasVendors" value="1" />
              <input
                type="checkbox"
                name="vendorsCount"
                defaultChecked={page.vendorsCount}
                disabled={lock("vendorsCount")}
                className={box}
              />
              {lock("vendorsCount") && (
                <Kept
                  name="vendorsCount"
                  value={page.vendorsCount === true && "on"}
                />
              )}
              <span>
                Vendor components count toward the page status
                <span className="hint">
                  Off: a vendor&apos;s trouble shows on its row and under the
                  headline, and the status, badge and status.json say only what
                  this page runs.
                </span>
              </span>
            </label>
          </SettingsSection>
        )}
        <SettingsSection
          title="Search and footer"
          description="What search engines and the page's footer show."
        >
          <div className="space-y-5">
            <label className={tick}>
              <input
                type="checkbox"
                name="noindex"
                defaultChecked={page.noindex}
                disabled={lock("noindex")}
                className={box}
              />
              {lock("noindex") && (
                <Kept name="noindex" value={page.noindex === true && "on"} />
              )}
              <span>
                Ask search engines to leave this page out
                <span className="hint">
                  Adds a noindex tag and keeps the page off our sitemap. Anyone
                  with the link can still open it.
                </span>
              </span>
            </label>
            {page.poweredBy !== null && (
              <label className={tick}>
                <input type="hidden" name="hasPoweredBy" value="1" />
                <input
                  type="checkbox"
                  name="poweredBy"
                  defaultChecked={page.poweredBy}
                  disabled={lock("poweredBy")}
                  className={box}
                />
                {lock("poweredBy") && (
                  <Kept
                    name="poweredBy"
                    value={page.poweredBy === true && "on"}
                  />
                )}
                <span>Show &quot;Powered by StatOSS&quot; in the footer</span>
              </label>
            )}
          </div>
        </SettingsSection>
        <SettingsSection
          title="Footer links"
          description={`Up to ${FOOTER_LINKS_MAX}, in this order. Empty rows are left out.`}
        >
          <div className="space-y-2">
            {Array.from({ length: FOOTER_LINKS_MAX }, (_, i) => {
              const link = page.footerLinks[i];
              return (
                <div
                  key={i}
                  className="grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
                >
                  <input
                    name="footerLabel"
                    readOnly={lock("footerLinks")}
                    defaultValue={link?.label ?? ""}
                    maxLength={FOOTER_LABEL_MAX}
                    placeholder="Label"
                    aria-label={`Link ${i + 1}, label`}
                    className="field"
                  />
                  <input
                    name="footerUrl"
                    readOnly={lock("footerLinks")}
                    type="url"
                    defaultValue={link?.url ?? ""}
                    placeholder="https://"
                    aria-label={`Link ${i + 1}, address`}
                    className="field"
                  />
                </div>
              );
            })}
            <span className="hint">
              An address starts with https://, http:// or mailto:.
            </span>
          </div>
        </SettingsSection>
        <SettingsSection
          title="Custom CSS"
          description="Applied to the public page only, after its own styles."
        >
          <label className="block">
            <span className="sr-only">Custom CSS</span>
            <textarea
              name="customCss"
              readOnly={lock("customCss")}
              defaultValue={page.customCss}
              rows={8}
              maxLength={CUSTOM_CSS_MAX}
              spellCheck={false}
              placeholder=".page-footer { font-size: 13px; }"
              className="field font-mono text-[13px]"
            />
            <span className="hint">
              Up to {CUSTOM_CSS_MAX.toLocaleString("en-US")} characters, without
              &quot;&lt;&quot;. A rule here can hide or move anything on the
              page, so check the page after saving.
            </span>
          </label>
        </SettingsSection>
        <input type="hidden" name="pageId" value={page.id} />
        <SaveBar>
          <button type="submit" disabled={pending} className="btn-primary">
            Save appearance
          </button>
          <FormMessage state={state} saved="Appearance saved." />
        </SaveBar>
      </form>
    </>
  );
}
