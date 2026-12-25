import type { ReactNode } from "react";

/**
 * One settings section: the heading in a narrow left column, with a line
 * under it saying what the section decides, the form on the right, a
 * hairline between sections. The headings line up into an index the eye
 * can run down without reading a field.
 */
export function SettingsSection({
  title,
  description,
  danger = false,
  children,
}: {
  title: string;
  /** What the section decides, in one line. */
  description?: ReactNode;
  /** Destructive sections get a red heading and no other decoration. */
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="border-rule grid gap-x-8 gap-y-3 border-t py-8 first:border-t-0 first:pt-0 md:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="min-w-0">
        <h2
          className={`text-[16px] leading-6 font-medium ${danger ? "text-fail" : ""}`}
        >
          {title}
        </h2>
        {description && (
          <p className="text-muted mt-1 text-[13px] leading-snug text-pretty">
            {description}
          </p>
        )}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}
