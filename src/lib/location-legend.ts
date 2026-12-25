import type { MonitorView } from "@/components/status/MonitorSection";

/** Check locations a legend names without a line, see unlinedLocations. */
export interface Unlined {
  /** Counted toward response time, but no strip draws them a line. */
  timed: string[];
  /** Checked for up and down only. */
  upOnly: string[];
}

const byName = (a: string, b: string) => a.localeCompare(b);

/**
 * The locations to name beside the lines: those checked for up and down
 * only on every monitor, and, when some location is up-and-down only, the
 * counted ones no strip draws a line for (a single counted location is the
 * bars themselves).
 */
export function unlinedLocations(monitors: MonitorView[]): Unlined {
  const seen = monitors.flatMap((m) => m.checkedFrom ?? []);
  const counted = new Set(seen.filter((l) => l.counted).map((l) => l.label));
  const upOnly = [
    ...new Set(seen.filter((l) => !counted.has(l.label)).map((l) => l.label)),
  ].sort(byName);
  const drawn = new Set(
    monitors.flatMap((m) => (m.lines ?? []).map((l) => l.label)),
  );
  const timed =
    upOnly.length > 0
      ? [...counted].filter((label) => !drawn.has(label)).sort(byName)
      : [];
  return { timed, upOnly };
}
