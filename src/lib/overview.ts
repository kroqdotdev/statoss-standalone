/**
 * The list of monitors under a status page's headline
 * (src/components/status/RollCall.tsx): what the page, the dashboard and
 * the API share about it, with nothing that reaches the database.
 */

/** The fewest monitors a page needs before the list is drawn: below it the details start right under the headline. */
export const OVERVIEW_MIN = 4;

/** Where a monitor's details are on the page, for the list's links. */
export function monitorAnchor(id: string): string {
  return `monitor-${id}`;
}
