import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RULE_MATCHES, RULE_SUBJECTS } from "@/db/schema";
import { CATEGORY_TAG, LEVEL_TAG } from "../../sdk/src/levels";
import {
  BUILTIN_LEVELS,
  FIELD_TYPES,
  KEY_MAX,
  LABEL_MAX,
  RULES_MAX,
  RULE_VALUE_MAX,
  SCHEMA_CAPS,
  SCHEMA_COLORS,
  SEVERITY_RANGES,
  UNIT_MAX,
  readDesired,
} from "./app-schema";

/**
 * The Python SDK (sdk-python) writes a schema's desired state and the lists
 * and limits it checks against into its test fixtures
 * (sdk-python/tests/sample_schema.py); its own tests hold the package to
 * them, and these hold the server to them, so the two stay in step.
 */
function fixture(name: string): Record<string, unknown> {
  const url = new URL(
    `../../sdk-python/tests/fixtures/${name}`,
    import.meta.url,
  );
  return JSON.parse(readFileSync(url, "utf8")) as Record<string, unknown>;
}

type Settings = Record<string, Record<string, unknown>>;

describe("the Python SDK's schema", () => {
  it("is a desired state the server reads as written", () => {
    const desired = fixture("desired.json");
    const read = readDesired(desired);
    const kinds = [
      ["level", "levels"],
      ["category", "categories"],
      ["field", "fields"],
    ] as const;
    for (const [kind, plural] of kinds) {
      const given = desired[plural] as Settings;
      expect(Object.keys(given).length).toBeGreaterThan(0);
      expect([...(read[plural] ?? new Map()).entries()]).toEqual(
        Object.entries(given).map(([key, settings]) => [
          key,
          { op: "set", kind, key, ...settings },
        ]),
      );
    }
    const rules = desired.rules as Record<string, unknown>[];
    expect(rules.length).toBeGreaterThan(0);
    expect(read.rules).toEqual(
      rules.map((r) => ({
        subject: r.subject,
        tagKey: r.tagKey ?? null,
        match: r.match,
        value: r.value,
        level: r.level ?? null,
        category: r.category ?? null,
      })),
    );
  });

  it("checks against the server's own lists and limits", () => {
    expect(fixture("constants.json")).toEqual({
      colors: SCHEMA_COLORS,
      likes: SEVERITY_RANGES.map((r) => r.like),
      severityRanges: Object.fromEntries(
        SEVERITY_RANGES.map((r) => [r.like, [r.from, r.to]]),
      ),
      builtinLevels: BUILTIN_LEVELS,
      fieldTypes: FIELD_TYPES,
      ruleSubjects: RULE_SUBJECTS,
      ruleMatches: RULE_MATCHES,
      keyMax: KEY_MAX,
      caps: SCHEMA_CAPS,
      rulesMax: RULES_MAX,
      labelMax: LABEL_MAX,
      unitMax: UNIT_MAX,
      ruleValueMax: RULE_VALUE_MAX,
      levelTag: LEVEL_TAG,
      categoryTag: CATEGORY_TAG,
    });
  });
});
