/** A plan as POST /api/v1/apps/{app}/schema/plan answers it. */
export interface PlanAnswer {
  handle: string | null;
  version: number;
  summary: string;
  effects: Effect[];
  warnings: string[];
  confirm: boolean;
}

/** What a change does to one value or rule. */
export interface Effect {
  what: string;
  action: "added" | "changed" | "removed";
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** The settings as people read them; the rest by their own name. */
const NAMES: Record<string, string> = {
  mergedInto: "merged into",
  ownerId: "owner",
  fieldType: "type",
  tagKey: "tag",
};

function nameOf(key: string): string {
  return NAMES[key] ?? key;
}

export function show(value: unknown): string {
  if (value === null || value === undefined) return "none";
  if (value === true) return "yes";
  if (value === false) return "no";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

/**
 * The settings a value has, for one that is added or removed: those that
 * say something. Kept goes without saying, and the place in a list is
 * shown only when it moves.
 */
function settings(s: Record<string, unknown>): string {
  return Object.entries(s)
    .filter(
      ([k, v]) =>
        v !== null &&
        v !== false &&
        v !== undefined &&
        k !== "kept" &&
        k !== "position",
    )
    .map(([k, v]) => `${nameOf(k)} ${show(v)}`)
    .join(", ");
}

/** One effect: its line, then a line per setting that changes. */
export function effectLines(e: Effect): string[] {
  // A rule's line already says what it matches and sets: "rule When the
  // logger is ...", read mid-sentence.
  const rule = e.what.startsWith("rule ");
  const what = rule ? e.what.replace(/^rule When /, "rule when ") : e.what;
  const lines = [`  ${e.action} ${what}`];
  if (e.action === "changed" && e.before && e.after) {
    const keys = new Set([...Object.keys(e.before), ...Object.keys(e.after)]);
    for (const k of keys) {
      const was = e.before[k];
      const now = e.after[k];
      if (JSON.stringify(was ?? null) === JSON.stringify(now ?? null)) continue;
      lines.push(`    ${nameOf(k)} ${show(was)} -> ${show(now)}`);
    }
  } else if (!rule) {
    const s = e.action === "added" ? e.after : e.before;
    const text = s ? settings(s) : "";
    if (text) lines.push(`    ${e.action === "removed" ? "was " : ""}${text}`);
  }
  return lines;
}

/** A plan as the CLI prints it. */
export function planLines(app: string, plan: PlanAnswer): string[] {
  if (plan.handle === null) return ["No change."];
  const n = plan.effects.length;
  const lines = [`Plan for ${app}: ${n} ${n === 1 ? "change" : "changes"}`];
  if (n === 0) lines.push(`  ${plan.summary}`);
  for (const e of plan.effects) lines.push(...effectLines(e));
  for (const w of plan.warnings) lines.push(`Warning: ${w}`);
  return lines;
}
