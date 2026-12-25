import { PageHeader } from "@/components/app/PageHeader";
import { areaPath, type Scope } from "@/lib/scope";

/**
 * Issues, Events and Releases share one header, in a project and with
 * every project; the issue list is its index. Inside a project its alert
 * rules are a tab too.
 */
export function IssuesHeader({
  scope,
  count,
  apps,
}: {
  scope: Pick<Scope, "base" | "project">;
  /** Unresolved issues, beside the Issues tab. */
  count?: number;
  /**
   * The address's pick of apps, carried to Issues, Events and Releases:
   * it is kept nowhere else, and the three share it.
   */
  apps?: string;
}) {
  const kept = apps ? `?apps=${encodeURIComponent(apps)}` : "";
  return (
    <PageHeader
      // Inside a project, whose it is: the sidebar is hidden on a phone.
      crumbs={
        scope.project
          ? [{ href: scope.base, label: scope.project.name }]
          : undefined
      }
      title="Issues"
      tabsLabel="Issues sections"
      tabs={[
        // The plain address too: a tab with a pick in it is still current.
        ...(["issues", "explore", "releases"] as const).map((area, i) => ({
          href: `${areaPath(scope, area)}${kept}`,
          also: [areaPath(scope, area)],
          label: ["Issues", "Events", "Releases"][i],
          ...(area === "issues" ? { count } : {}),
        })),
        ...(scope.project
          ? [{ href: areaPath(scope, "alerts"), label: "Alert rules" }]
          : []),
      ]}
    />
  );
}
