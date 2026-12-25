import type { ReactNode } from "react";

/**
 * One section of a settings screen, stacked: the heading, one line saying
 * what it decides, then its list or form. A hairline between sections.
 * For screens in a SectionLayout, whose column is too narrow for a
 * heading beside the fields.
 */
export function FormSection({
  title,
  description,
  danger = false,
  id,
  children,
}: {
  title: string;
  /** What the section decides, in one line. */
  description?: ReactNode;
  /** Destructive sections get a red heading and no other decoration. */
  danger?: boolean;
  id?: string;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className="border-rule scroll-mt-6 border-t py-8 first:border-t-0 first:pt-0 last:pb-0"
    >
      <h2 className={`display-sm text-[1.25rem] ${danger ? "text-fail" : ""}`}>
        {title}
      </h2>
      {description && (
        <p className="text-muted mt-1 text-[14px] leading-snug text-pretty">
          {description}
        </p>
      )}
      <div className={description ? "mt-4" : "mt-3.5"}>{children}</div>
    </section>
  );
}
