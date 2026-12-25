import type { CSSProperties } from "react";
import { accentVars } from "@/lib/accent";

/** A day's checks, drawn as the strip draws them: mostly passed, one slow, one failed. */
const BARS = Array.from({ length: 36 }, (_, i) =>
  i === 23 ? "slow" : i === 29 ? "fail" : "up",
);

function Pane({
  theme,
  name,
  description,
  logoUrl,
  support,
  style,
}: {
  theme: "light" | "dark";
  name: string;
  description: string | null;
  logoUrl: string | null;
  support: boolean;
  style: CSSProperties | undefined;
}) {
  return (
    <div
      className={`public-page house ${theme === "dark" ? "house-dark" : "house-light"} border-rule min-w-0 rounded-lg border p-4`}
      style={style}
    >
      <p className="text-muted mb-3 text-[12.5px]">
        {theme === "light" ? "Light" : "Dark"}
      </p>
      {logoUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={logoUrl}
          alt=""
          className="mb-3 h-6 max-w-[8rem] object-contain"
        />
      )}
      <p className="flex items-center gap-2 text-[20px] leading-tight font-semibold">
        <span
          aria-hidden="true"
          className="bg-up size-2.5 shrink-0 rounded-full"
        />
        <span className="min-w-0 truncate">{name || "Your page"} is up.</span>
      </p>
      {description && (
        <p className="text-muted mt-1 truncate text-[13.5px]">{description}</p>
      )}
      <p className="mt-2 flex flex-wrap gap-x-4 text-[13.5px]">
        <span className="link">Get updates</span>
        {support && <span className="link">Contact support</span>}
      </p>
      <div aria-hidden="true" className="mt-4 flex h-6 items-end gap-[2px]">
        {BARS.map((b, i) => (
          <span
            key={i}
            className={`h-full flex-1 rounded-[1px] ${
              b === "up" ? "bg-up-soft" : b === "slow" ? "bg-slow" : "bg-fail"
            }`}
          />
        ))}
      </div>
      <span className="accent-bg mt-4 inline-flex rounded-lg px-3 py-1.5 text-[13.5px] font-medium">
        Subscribe
      </span>
    </div>
  );
}

/**
 * The page's head as visitors see it, with the accent and theme as they
 * stand in the form, before anything is saved: both themes when the page
 * follows the visitor's system, the one it is fixed to otherwise.
 */
export function AppearancePreview({
  name,
  description,
  logoUrl,
  support,
  accent,
  theme,
}: {
  name: string;
  description: string | null;
  logoUrl: string | null;
  /** Whether the page has a support link. */
  support: boolean;
  accent: string;
  theme: "auto" | "light" | "dark";
}) {
  const style = accentVars(accent.trim().toLowerCase()) as
    CSSProperties | undefined;
  const themes: Array<"light" | "dark"> =
    theme === "auto" ? ["light", "dark"] : [theme];
  return (
    <div>
      <p className="label">Preview</p>
      <div
        className={`grid gap-3 ${themes.length === 2 ? "sm:grid-cols-2" : ""}`}
      >
        {themes.map((t) => (
          <Pane
            key={t}
            theme={t}
            name={name}
            description={description}
            logoUrl={logoUrl}
            support={support}
            style={style}
          />
        ))}
      </div>
    </div>
  );
}
