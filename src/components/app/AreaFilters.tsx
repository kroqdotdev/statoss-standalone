import { FilterBar } from "./FilterBar";
import type { AreaContext } from "@/lib/filters-server";

/**
 * Apps, environment and range, as Issues, Events, Releases and Dashboards
 * share them. Inside a project the apps are the project's; with every
 * project they are listed under their projects.
 */
export function AreaFilters({
  context,
  windowed = false,
  behind,
}: {
  context: AreaContext;
  /** Under a window of the page's own, which picking a range ends. */
  windowed?: boolean;
  /**
   * On a list, inside a FILTER_ROW: folds the bar on a phone (FilterFold),
   * with what the list's own folded filters say where they differ from
   * their defaults.
   */
  behind?: readonly string[];
}) {
  return (
    <FilterBar
      filter={context.filter}
      environments={context.environments}
      apps={context.apps.map((a) => ({
        id: a.id,
        name: a.name,
        starred: context.starred.has(a.id),
        mark: context.marker.ofApp(a),
        // With every project, each app under its project's name.
        ...(context.scope.project === null && context.scope.projects.length > 1
          ? { group: context.marker.project(a.projectId)?.name ?? "" }
          : {}),
      }))}
      windowed={windowed}
      behind={behind}
    />
  );
}
