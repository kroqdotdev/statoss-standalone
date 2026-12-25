import { onCallOn } from "./on-call";
import type { Db } from "@/db";
import type { AlertSource, App } from "@/db/schema";
import {
  accountDestinations,
  destinationName,
  KIND_NAMES,
} from "./alert-destinations";
import { appSchema, SchemaLookup, type Like } from "./app-schema";
import { environmentsOf } from "./apps";
import { teamPolicies } from "./escalation";
import {
  CATEGORIES_MAX,
  CATEGORY_MAX,
  defaultRuleInput,
  ENVIRONMENT_MAX,
  ruleCategories,
  ruleEnvironments,
  ruleTags,
  TAG_KEY_MAX,
  TAG_VALUE_MAX,
  TAGS_MAX,
  type RuleView,
} from "./issue-alerts";
import { sourceTicks } from "./on-call";
import { rulePageChoices, rulePageStart } from "./rule-page";
import { teamMembers } from "./teams";

/** What a new rule starts with when it comes from a search in Explore. */
export interface RulePrefill {
  environments: string[];
  tags: Array<[string, string]>;
  /** A built-in level, or "" for any. */
  minLevel: string;
  categories: string[];
}

type Params = Record<string, string | string[] | undefined>;

function all(v: string | string[] | undefined): string[] {
  return (Array.isArray(v) ? v : v === undefined ? [] : [v])
    .map((x) => x.trim())
    .filter((x) => x !== "");
}

/** The level a rule's threshold takes for a level's range: below info, any. */
const THRESHOLD: Record<Like, string> = {
  fatal: "fatal",
  error: "error",
  warning: "warning",
  info: "info",
  debug: "",
  trace: "",
};

/**
 * Explore's search as a new rule's values: the
 * environment, field values as tags, the level's range as the threshold
 * and the categories, each name read through the app's schema. Null when
 * the address carries none of them.
 */
export function rulePrefill(
  db: Db,
  a: App,
  params: Params,
): RulePrefill | null {
  const env = all(params.environment)[0]?.slice(0, ENVIRONMENT_MAX);
  const tags = all(params.tag);
  const levels = all(params.level);
  const categories = all(params.category);
  if (!env && tags.length + levels.length + categories.length === 0)
    return null;
  const l = new SchemaLookup(appSchema(db, a));
  const lowest = levels
    .map((name) => l.level(l.levelKeys(name)[0] ?? name))
    .sort((x, y) => x.severity - y.severity)[0];
  return {
    environments: env ? [env] : [],
    tags: tags
      .flatMap((t): Array<[string, string]> => {
        const at = t.indexOf("=");
        if (at <= 0) return [];
        const name = t.slice(0, at).trim();
        const key = l.knowsField(name) ? (l.fieldKeys(name)[0] ?? name) : name;
        return [
          [key.slice(0, TAG_KEY_MAX), t.slice(at + 1).slice(0, TAG_VALUE_MAX)],
        ];
      })
      .slice(0, TAGS_MAX),
    minLevel: lowest ? THRESHOLD[lowest.like] : "",
    categories: [
      ...new Set(
        categories.map((name) =>
          (l.categoryKeys(name)[0] ?? name).slice(0, CATEGORY_MAX),
        ),
      ),
    ].slice(0, CATEGORIES_MAX),
  };
}

/** What the rule form shows: the rule's values, or a new rule's defaults, and the choices. */
export function ruleFormProps(
  db: Db,
  teamId: string,
  a: App,
  view: RuleView | null,
  prefill: RulePrefill | null = null,
) {
  const rule = view?.rule;
  const source = view?.source;
  const shared = routingFormProps(db, teamId, a, source);
  const start = defaultRuleInput(rulePageStart(db, a, shared.pages));
  const categories = rule ? ruleCategories(rule) : (prefill?.categories ?? []);
  const shown = appSchema(db, a).categories.filter(
    (c) => c.mergedInto === null && !c.hidden,
  );
  return {
    appId: a.id,
    ruleId: rule?.id ?? null,
    values: {
      name: source?.name ?? "",
      pageId: source?.pageId ?? start.pageId,
      enabled: rule?.enabled ?? true,
      onNew: rule?.onNew ?? start.onNew,
      onRegressed: rule?.onRegressed ?? start.onRegressed,
      onEscalating: rule?.onEscalating ?? start.onEscalating,
      eventCount: rule?.eventCount ?? 0,
      eventMinutes: rule?.eventMinutes ?? start.eventMinutes,
      minPriority: rule?.minPriority ?? start.minPriority,
      minLevel: rule?.minLevel ?? prefill?.minLevel ?? "",
      environments: (rule
        ? ruleEnvironments(rule)
        : (prefill?.environments ?? [])
      ).join(", "),
      release: rule?.release ?? "",
      tags: (rule ? ruleTags(rule) : (prefill?.tags ?? []))
        .map(([k, v]) => `${k}=${v}`)
        .join("\n"),
      categories,
      throttle: rule?.throttle ?? start.throttle,
    },
    /** The app's categories, and any the rule names that it no longer shows. */
    categories: [
      ...shown.map((c) => ({ key: c.key, label: c.label })),
      ...categories
        .filter((k) => !shown.some((c) => c.key === k))
        .map((k) => ({ key: k, label: k })),
    ],
    ...shared,
    environments: environmentsOf(db, [a.id]),
  };
}

export type RuleFormProps = ReturnType<typeof ruleFormProps>;

/**
 * What a rule's form offers for where its alerts go and who is paged: the
 * team's status pages and the app's project's on-call (src/lib/rule-page.ts),
 * destinations, people and policies, with what its source ticks. Issue and
 * log alert rules share it.
 */
export function routingFormProps(
  db: Db,
  teamId: string,
  a: App,
  source: AlertSource | undefined,
) {
  const pages = rulePageChoices(db, a, source?.pageId);
  const ticks = source
    ? sourceTicks(db, source.id)
    : { destinationIds: [], memberIds: [] };
  const ticked = new Set(ticks.destinationIds);
  const people = new Set(ticks.memberIds);
  const policies = teamPolicies(db, teamId);
  return {
    routing: {
      ownRouting: source?.ownRouting ?? false,
      repeatMinutes: source?.repeatMinutes ?? 0,
      groupMinutes: source?.groupMinutes ?? 0,
    },
    pages,
    destinations: accountDestinations(db, teamId).map((d) => ({
      id: d.id,
      name: destinationName(d),
      kind: KIND_NAMES[d.kind],
      ticked: ticked.has(d.id),
      note:
        d.confirmedAt === null ? "Waiting for its link to be followed." : null,
    })),
    people: teamMembers(db, teamId).map((m) => ({
      userId: m.userId,
      name: m.name,
      email: m.email,
      ticked: people.has(m.userId),
    })),
    paging: onCallOn()
      ? {
          value: !source
            ? "none"
            : source.paging === "own"
              ? (source.escalationPolicyId ?? "none")
              : source.paging,
          policies: policies.map((p) => ({ id: p.id, name: p.name })),
          pageLabel: "The page's policy",
        }
      : undefined,
  };
}
