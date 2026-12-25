import { describe, expect, it } from "vitest";
import {
  eventSearchSql,
  readExploreSearch,
  type EventTerm,
} from "./explore-search";
import { BY_NUM } from "./search-fixtures/lookups";

function read(q: string) {
  const out = readExploreSearch(q, BY_NUM);
  if (!out.ok) throw new Error(out.error);
  return out;
}

function refusal(q: string): string | null {
  const out = readExploreSearch(q, BY_NUM);
  return out.ok ? null : out.error;
}

/** A term with its per-app maps as plain lists, to compare. */
function plain(t: EventTerm): unknown {
  if (t.kind === "level" || t.kind === "category")
    return { ...t, byApp: [...t.byApp] };
  if (t.kind === "field" || t.kind === "compare" || t.kind === "has")
    return { ...t, field: { ...t.field, keysByApp: [...t.field.keysByApp] } };
  if (t.kind === "any") return { ...t, terms: t.terms.map(plain) };
  return t;
}

const terms = (q: string) => read(q).clauses.flat().map(plain);

const BROWSER = {
  keysByApp: [[1, ["browser", "browser.name"]]],
  rawKey: "browser",
};

describe("readExploreSearch", () => {
  it("reads negation, OR, phrases and regular expressions over the text", () => {
    const r = read('-healthz "connection reset" /time ?out/i boom OR bang');
    expect(r.clauses.map((c) => c.map(plain))).toEqual([
      [{ kind: "text", value: "healthz", not: true }],
      [{ kind: "text", value: "connection reset", not: false }],
      [{ kind: "regex", value: "(?i)time ?out", not: false }],
      [
        { kind: "text", value: "boom", not: false },
        { kind: "text", value: "bang", not: false },
      ],
    ]);
    expect(r.written).toEqual([
      "-healthz",
      '"connection reset"',
      "/time ?out/i",
      "boom OR bang",
    ]);
    // A path stays a word; a value in slashes is a value, as in Sentry.
    expect(terms("/api/users/ route:/api/")).toEqual([
      { kind: "text", value: "/api/users/", not: false },
    ]);
    expect(read("route:/api/").fields).toMatchObject([{ value: "/api/" }]);
  });

  it("reads Sentry's forms on fields: !, lists, wildcards, comparisons and has:", () => {
    expect(
      terms(
        "!browser:Chrome browser:[Chrome, Firefox] route:/api* route:*users* user.id:>40 has:user.id !has:route",
      ),
    ).toEqual([
      {
        kind: "field",
        field: BROWSER,
        match: "is",
        value: "Chrome",
        not: true,
      },
      {
        kind: "any",
        not: false,
        terms: [
          {
            kind: "field",
            field: BROWSER,
            match: "is",
            value: "Chrome",
            not: false,
          },
          {
            kind: "field",
            field: BROWSER,
            match: "is",
            value: "Firefox",
            not: false,
          },
        ],
      },
      {
        kind: "field",
        field: {
          keysByApp: [
            [1, ["route"]],
            [2, ["route"]],
          ],
          rawKey: "route",
        },
        match: "starts",
        value: "/api",
        not: false,
      },
      expect.objectContaining({ match: "holds", value: "users" }),
      expect.objectContaining({ kind: "compare", op: ">", value: 40 }),
      expect.objectContaining({ kind: "has", not: false }),
      expect.objectContaining({ kind: "has", not: true }),
    ]);
  });

  it("reads levels by name, range and list, and categories, through each app's schema", () => {
    expect(terms("level:>=warning !level:error -category:billing")).toEqual([
      {
        kind: "level",
        byApp: [
          [1, ["fatal", "error", "warning", "heads-up", "warn"]],
          [2, ["fatal", "error", "warning"]],
        ],
        not: false,
      },
      {
        kind: "level",
        byApp: [
          [1, ["error"]],
          [2, ["error"]],
        ],
        not: true,
      },
      {
        kind: "category",
        byApp: [
          [1, ["billing", "bill"]],
          [2, ["billing"]],
        ],
        not: true,
      },
    ]);
    expect(terms("level:[error, heads-up]")).toEqual([
      expect.objectContaining({ kind: "any", terms: expect.any(Array) }),
    ]);
  });

  it("refuses, in one clause, what it cannot honour", () => {
    for (const [q, says] of [
      ["is:unresolved", "is: is for Issues."],
      ["assigned:me", "assigned: is for Issues."],
      ["pattern:12", "pattern: is for Logs."],
      ["nothing:x*", "nothing names no field of these apps."],
      ["nothing:>5", "nothing names no field of these apps."],
      ["has:nothing", "has:nothing names no field of these apps."],
      ["category:bill*", "category: takes a category's name."],
      ["/(/", "/(/ is not a regular expression."],
      ["/a(?=b)/", "cannot look ahead or behind"],
      [
        Array.from({ length: 11 }, (_, i) => `user.id:${i}`).join(" OR "),
        "A search names at most 10 fields.",
      ],
      [
        Array.from({ length: 31 }, (_, i) => `w${i}`).join(" OR "),
        "A search has at most 30 terms.",
      ],
    ] as const)
      expect(refusal(q), q.slice(0, 40)).toContain(says);
    // A plain key no app has is words, as it always was.
    expect(terms("-nothing:here")).toEqual([
      { kind: "text", value: "nothing:here", not: true },
    ]);
  });
});

describe("eventSearchSql", () => {
  it("binds every value, joins OR clauses and negates in place", () => {
    const r = read("-boom /x/ browser:Fire* OR user.id:>4 !has:route");
    const { conds, params } = eventSearchSql(r.clauses, [1, 2], "es");
    expect(conds).toEqual([
      "NOT (positionCaseInsensitiveUTF8(title, {es0:String}) > 0 OR positionCaseInsensitiveUTF8(culprit, {es0:String}) > 0 OR positionCaseInsensitiveUTF8(message, {es0:String}) > 0)",
      "(match(title, {es1:String}) OR match(culprit, {es1:String}) OR match(message, {es1:String}))",
      // App 2 has no browser field: it reads the raw tag, as filters do.
      "(((app_num IN {es3:Array(UInt32)} AND (startsWith(tags[{es4:String}], {es2:String}) OR startsWith(tags[{es5:String}], {es2:String}))) OR (app_num IN {es6:Array(UInt32)} AND (startsWith(tags[{es7:String}], {es2:String})))) OR ((app_num IN {es9:Array(UInt32)} AND (toFloat64OrNull(tags[{es10:String}]) > {es8:Float64}))))",
      "NOT ((app_num IN {es11:Array(UInt32)} AND (mapContains(tags, {es12:String}))))",
    ]);
    expect(params).toEqual({
      es0: "boom",
      es1: "x",
      es2: "Fire",
      es3: [1],
      es4: "browser",
      es5: "browser.name",
      es6: [2],
      es7: "browser",
      es8: 4,
      es9: [1, 2],
      es10: "user.id",
      es11: [1, 2],
      es12: "route",
    });
  });

  it("matches nothing for apps a level or category leaves out, and reads lvl and cat", () => {
    const r = read("level:>=21 category:[billing, x]");
    const { conds } = eventSearchSql(r.clauses, [2], "es");
    expect(conds).toEqual([
      "((app_num IN {es0:Array(UInt32)} AND has({es1:Array(String)}, lvl)))",
      "(((app_num IN {es2:Array(UInt32)} AND has({es3:Array(String)}, cat))) OR ((app_num IN {es4:Array(UInt32)} AND has({es5:Array(String)}, cat))))",
    ]);
    expect(
      eventSearchSql([[{ kind: "level", byApp: new Map(), not: false }]], [1])
        .conds,
    ).toEqual(["(0)"]);
  });
});
