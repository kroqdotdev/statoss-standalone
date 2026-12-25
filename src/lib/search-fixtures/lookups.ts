import {
  SchemaLookup,
  type AppSchema,
  type CategoryView,
  type FieldView,
  type LevelView,
} from "../app-schema";

/**
 * Two apps' schemas for the search golden tests (src/lib/search-golden.test.ts):
 * app 1 has its own level, a merged level, a category with a merged
 * spelling and fields with a merged key; app 2 has the built-in levels
 * and one field.
 */

interface Item {
  key: string;
  label?: string;
  severity?: number;
  mergedInto?: string;
}

function schema(
  appId: string,
  levels: Item[],
  categories: Item[],
  fields: Item[],
): AppSchema {
  return {
    appId,
    version: 1,
    levels: levels.map(
      (l) =>
        ({
          key: l.key,
          label: l.label ?? l.key,
          severity: l.severity ?? 17,
          mergedInto: l.mergedInto ?? null,
        }) as LevelView,
    ),
    categories: categories.map(
      (c) =>
        ({
          key: c.key,
          label: c.label ?? c.key,
          hidden: false,
          mergedInto: c.mergedInto ?? null,
        }) as CategoryView,
    ),
    fields: fields.map(
      (f) =>
        ({
          key: f.key,
          label: f.label ?? f.key,
          filterable: true,
          mergedInto: f.mergedInto ?? null,
        }) as FieldView,
    ),
    rules: [],
  };
}

const BUILT_IN: Item[] = [
  { key: "fatal", label: "Fatal", severity: 21 },
  { key: "error", label: "Error", severity: 17 },
  { key: "warning", label: "Warning", severity: 13 },
  { key: "info", label: "Info", severity: 9 },
  { key: "debug", label: "Debug", severity: 5 },
];

export const WEB = new SchemaLookup(
  schema(
    "a1",
    [
      ...BUILT_IN,
      { key: "heads-up", label: "Heads up", severity: 14 },
      { key: "warn", severity: 13, mergedInto: "warning" },
    ],
    [
      { key: "billing", label: "Billing" },
      { key: "bill", mergedInto: "billing" },
    ],
    [
      { key: "browser", label: "Browser" },
      { key: "browser.name", mergedInto: "browser" },
      { key: "route", label: "Route" },
      { key: "user.id", label: "User id" },
    ],
  ),
);

export const API = new SchemaLookup(
  schema("a2", BUILT_IN, [], [{ key: "route", label: "Route" }]),
);

/** By app id, as Issues reads them. */
export const BY_ID = new Map([
  ["a1", WEB],
  ["a2", API],
]);

/** By app number, as Explore reads them. */
export const BY_NUM = new Map([
  [1, WEB],
  [2, API],
]);
