import { CopyButton } from "./CopyButton";
import { SettingsSection } from "./SettingsSection";
import { WidgetPreview } from "./WidgetPreview";

/** What each machine-readable address next to the page is for. */
const FEEDS: Array<{ name: string; use: string }> = [
  { name: "status.json", use: "for scripts and dashboards" },
  { name: "feed.xml", use: "incidents and maintenance, for RSS readers" },
  { name: "feed.atom", use: "the same, as Atom" },
  { name: "maintenance.ics", use: "planned maintenance, for calendars" },
];

/**
 * The page's address, the badge and the widget running, and the feeds,
 * each with what to paste to use it.
 */
export function ShareEmbed({
  pageUrl,
  embedKey = null,
}: {
  pageUrl: string;
  /** While the page is locked, every embed carries this key. */
  embedKey?: string | null;
}) {
  const base = pageUrl.replace(/\/$/, "");
  const key = embedKey ? `?key=${embedKey}` : "";
  const badge = `${base}/badge.svg${key}`;
  const widget = `${base}/widget.js${key}`;
  return (
    <>
      <SettingsSection title="Link" description="The page's public address.">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <a
            href={base}
            target="_blank"
            rel="noreferrer"
            className="link min-w-0 text-[14.5px] break-all"
          >
            {base}
          </a>
          <CopyButton text={base} label="Copy link" />
        </div>
        {embedKey && (
          <p className="text-muted mt-3 text-[13.5px] leading-relaxed">
            The page is locked, so the badge, widget and feeds below carry its
            key. Anyone who sees the key sees the status.
          </p>
        )}
      </SettingsSection>
      <SettingsSection
        title="Badge"
        description="Up, slow or down as an image, for a README or a site footer."
      >
        <div className="flex flex-wrap items-center gap-2">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={badge}
            alt="The page's status badge"
            height={20}
            className="mr-2"
          />
          <CopyButton
            text={`[![Status](${badge})](${base})`}
            label="Copy Markdown"
          />
          <CopyButton
            text={`<a href="${base}"><img src="${badge}" alt="Status"></a>`}
            label="Copy HTML"
          />
        </div>
      </SettingsSection>
      <SettingsSection
        title="Widget"
        description="A dot and a few words linking to the page, where you paste the tag."
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-2">
            <WidgetPreview src={widget} />
          </span>
          <CopyButton
            text={`<script src="${widget}"></script>`}
            label="Copy script tag"
          />
        </div>
        <p className="hint">It checks again every minute while visible.</p>
      </SettingsSection>
      <SettingsSection
        title="Feeds"
        description="The page's state and history in forms other tools read."
      >
        <ul className="space-y-1.5 text-[14.5px]">
          {FEEDS.map((f) => (
            <li key={f.name} className="flex flex-wrap items-baseline gap-x-2">
              <a
                href={`${base}/${f.name}${key}`}
                target="_blank"
                rel="noreferrer"
                className="link font-mono text-[13.5px]"
              >
                {f.name}
              </a>
              <span className="text-muted text-[13.5px]">{f.use}</span>
            </li>
          ))}
        </ul>
      </SettingsSection>
    </>
  );
}
