import { describe, expect, it } from "vitest";
import { SEVERITY_RANGES } from "./app-schema";
import {
  LOG_LEVELS,
  logWhere,
  parseLogQuery,
  rangeOfSeverity,
  withoutTerm,
  withTerm,
  type LogQuery,
} from "./log-query";

function parsed(input: string): LogQuery {
  const out = parseLogQuery(input);
  if (!out.ok) throw new Error(out.error);
  return out.query;
}

const terms = (input: string) => parsed(input).clauses.flat();

describe("parseLogQuery", () => {
  it("keeps the level ranges the app schema has", () => {
    expect(LOG_LEVELS.map((l) => [l.like, l.from, l.to])).toEqual(
      SEVERITY_RANGES.map((r) => [r.like, r.from, r.to]),
    );
    expect(rangeOfSeverity(18).like).toBe("error");
    expect(rangeOfSeverity(0).like).toBe("info");
  });

  it("reads words, phrases and regular expressions, and leaves out with a minus", () => {
    expect(
      terms('timeout "connection reset" /time(d)? ?out/ -healthz'),
    ).toEqual([
      { kind: "text", value: "timeout", not: false },
      { kind: "text", value: "connection reset", not: false },
      { kind: "regex", value: "time(d)? ?out", not: false },
      { kind: "text", value: "healthz", not: true },
    ]);
  });

  it("reads columns and attributes, with wildcards, numbers and regexes", () => {
    expect(
      terms(
        'service:api env:prod* release:*-rc http.route:*users* user.name:"Ada Lovelace" status:>=500 dur:<0.5 path:/^\\/api/ has:user.id -has:service trace:ABC',
      ),
    ).toEqual([
      { kind: "field", key: "service", match: "is", value: "api", not: false },
      { kind: "field", key: "env", match: "starts", value: "prod", not: false },
      {
        kind: "field",
        key: "release",
        match: "ends",
        value: "-rc",
        not: false,
      },
      {
        kind: "field",
        key: "http.route",
        match: "holds",
        value: "users",
        not: false,
      },
      {
        kind: "field",
        key: "user.name",
        match: "is",
        value: "Ada Lovelace",
        not: false,
      },
      { kind: "compare", key: "status", op: ">=", value: 500, not: false },
      { kind: "compare", key: "dur", op: "<", value: 0.5, not: false },
      { kind: "fieldRegex", key: "path", value: "^\\/api", not: false },
      { kind: "has", key: "user.id", not: false },
      { kind: "has", key: "service", not: true },
      { kind: "field", key: "trace", match: "is", value: "abc", not: false },
    ]);
  });

  it("reads levels by word, number, from one up or down, and an app's own by name", () => {
    expect(
      terms(
        "level:error level:>=warn level:<info level:17 level:payment-failed",
      ),
    ).toEqual([
      { kind: "level", from: 17, to: 20, not: false },
      { kind: "level", from: 13, to: 24, not: false },
      { kind: "level", from: 1, to: 8, not: false },
      { kind: "level", from: 17, to: 17, not: false },
      { kind: "levelName", value: "payment-failed", not: false },
    ]);
  });

  it("joins neighbours with OR, and takes a stray OR as a word", () => {
    expect(parsed("a OR b c").clauses).toHaveLength(2);
    expect(parsed("a OR b c").clauses[0]).toHaveLength(2);
    expect(terms("OR")).toEqual([{ kind: "text", value: "OR", not: false }]);
    expect(terms("a OR")).toEqual([
      { kind: "text", value: "a", not: false },
      { kind: "text", value: "OR", not: false },
    ]);
  });

  it("takes times, addresses and words ending in a colon as words", () => {
    expect(terms("12:30:01 https://example.com/x error: C3:x")).toEqual([
      { kind: "text", value: "12:30:01", not: false },
      { kind: "text", value: "https://example.com/x", not: false },
      { kind: "text", value: "error:", not: false },
      { kind: "field", key: "C3", match: "is", value: "x", not: false },
    ]);
  });

  it("ignores case with /regex/i or RE2's (?i)", () => {
    expect(terms("/time ?out/i /(?i)fail/ path:/^\\/API/i")).toEqual([
      { kind: "regex", value: "(?i)time ?out", not: false },
      { kind: "regex", value: "(?i)fail", not: false },
      { kind: "fieldRegex", key: "path", value: "(?i)^\\/API", not: false },
    ]);
  });

  it("forgives an unclosed quote, and refuses what cannot be read", () => {
    expect(terms('"half written')).toEqual([
      { kind: "text", value: "half written", not: false },
    ]);
    for (const bad of [
      "/(/",
      "level:>=loud",
      "level:30",
      "pattern:abc",
      "service:>5",
      "x".repeat(2_001),
      Array.from({ length: 31 }, (_, i) => `w${i}`).join(" "),
    ])
      expect(parseLogQuery(bad).ok, bad.slice(0, 30)).toBe(false);
  });

  it("refuses what RE2 cannot read, though JavaScript can, and keeps what it can", () => {
    const refusal = (q: string) => {
      const out = parseLogQuery(q);
      return out.ok ? null : out.error;
    };
    for (const [q, says] of [
      ["/time(?=out)/", "look ahead or behind"],
      ["/time(?!out)/", "look ahead or behind"],
      ["/(?<=a)b/", "look ahead or behind"],
      ["msg:/(?<!a)b/", "look ahead or behind"],
      ["/(a)\\1/", "refer back to a group"],
      ["/(?<x>a)\\k<x>/", "refer back to a group"],
      ["/(?>ab)c/", "atomic groups"],
      ["/a*+/", "possessive repeats"],
      ["/a{2,}+/", "possessive repeats"],
    ] as const)
      expect(refusal(q), q).toContain(says);
    for (const q of [
      "/(?i)time ?out/",
      "/TIME ?OUT/i",
      "/[*+]+x/",
      "/a+?b/",
      "/\\++/",
      "/(?<name>a)b/",
      "/(?:ab)+/",
      "/\\d{3}/",
    ])
      expect(refusal(q), q).toBeNull();
  });

  it("takes the names every object has as attribute keys, not columns", () => {
    for (const key of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
    ]) {
      const t = terms(`${key}:x`);
      expect(t, key).toEqual([
        { kind: "field", key, match: "is", value: "x", not: false },
      ]);
      const where = logWhere(parsed(`${key}:x has:${key} ${key}:>1`));
      expect(where.sql, key).not.toMatch(/function|native code|\[object/);
      expect(where.sql).toBe(
        "(attributes[{lq0:String}] = {lq1:String}) AND (mapContains(attributes, {lq2:String})) AND (toFloat64OrNull(attributes[{lq3:String}]) > {lq4:Float64})",
      );
      expect(where.params).toMatchObject({ lq0: key, lq2: key, lq3: key });
    }
  });
});

describe("Sentry's forms in Logs", () => {
  it("negates key:value with !, and leaves !word a word", () => {
    expect(terms("!service:api !has:user.id !level:error !boom")).toEqual([
      { kind: "field", key: "service", match: "is", value: "api", not: true },
      { kind: "has", key: "user.id", not: true },
      { kind: "level", from: 17, to: 20, not: true },
      { kind: "text", value: "!boom", not: false },
    ]);
    expect(terms('!"quoted" !/x/ ! a')).toEqual([
      { kind: "text", value: '!"quoted"', not: false },
      { kind: "text", value: "!/x/", not: false },
      { kind: "text", value: "!", not: false },
      { kind: "text", value: "a", not: false },
    ]);
  });

  it("reads key:[a, b] as either, quotes and wildcards kept, and counts each value", () => {
    expect(terms('service:[api, "web app", pay*] !env:[prod]')).toEqual([
      {
        kind: "list",
        not: false,
        terms: [
          {
            kind: "field",
            key: "service",
            match: "is",
            value: "api",
            not: false,
          },
          {
            kind: "field",
            key: "service",
            match: "is",
            value: "web app",
            not: false,
          },
          {
            kind: "field",
            key: "service",
            match: "starts",
            value: "pay",
            not: false,
          },
        ],
      },
      { kind: "field", key: "env", match: "is", value: "prod", not: true },
    ]);
    expect(terms("level:[error, fatal]")).toEqual([
      {
        kind: "list",
        not: false,
        terms: [
          { kind: "level", from: 17, to: 20, not: false },
          { kind: "level", from: 21, to: 24, not: false },
        ],
      },
    ]);
    const many = `k:[${Array.from({ length: 30 }, (_, i) => `v${i}`).join(",")}] x`;
    expect(parseLogQuery(many)).toEqual({
      ok: false,
      error: "A search has at most 30 terms.",
    });
    expect(parseLogQuery("k:[]")).toEqual({
      ok: false,
      error: "k:[] names no values.",
    });
    expect(parseLogQuery("level:[>=loud]").ok).toBe(false);
    // Half written: read as a value, as before.
    expect(terms("k:[a, b")).toEqual([
      { kind: "field", key: "k", match: "is", value: "[a,", not: false },
      { kind: "text", value: "b", not: false },
    ]);
  });

  it("joins a list's values with OR, inside a NOT when negated", () => {
    expect(logWhere(parsed("!service:[api, web] x OR k:[a, b]"))).toEqual({
      sql: "NOT ((service = {lq0:String}) OR (service = {lq1:String})) AND ((lower(body) LIKE {lq2:String}) OR ((attributes[{lq3:String}] = {lq4:String}) OR (attributes[{lq5:String}] = {lq6:String})))",
      params: {
        lq0: "api",
        lq1: "web",
        lq2: "%x%",
        lq3: "k",
        lq4: "a",
        lq5: "k",
        lq6: "b",
      },
    });
  });

  it("quotes a value that would read as a list, and takes out a term negated with !", () => {
    expect(withTerm("", "msg", "[ERROR]")).toBe('msg:"[ERROR]"');
    expect(terms('msg:"[ERROR]"')[0]).toMatchObject({ value: "[ERROR]" });
    expect(withTerm("a !service:api", "service", "api", true)).toBe(
      "a -service:api",
    );
    expect(withoutTerm('"half written', "service", "api")).toBe(
      '"half written"',
    );
    expect(withoutTerm("/TIME/i x", "service", "api")).toBe("/TIME/i x");
  });
});

describe("logWhere", () => {
  it("binds every value and names columns and attributes", () => {
    const { sql, params } = logWhere(
      parsed(
        'Timeout -healthz service:api status:>=500 has:user.id level:error "50%_off"',
      ),
    );
    expect(sql).toBe(
      "(lower(body) LIKE {lq0:String}) AND NOT (lower(body) LIKE {lq1:String}) AND (service = {lq2:String}) AND (toFloat64OrNull(attributes[{lq3:String}]) >= {lq4:Float64}) AND (mapContains(attributes, {lq5:String})) AND (severity_number BETWEEN {lq6:UInt8} AND {lq7:UInt8}) AND (lower(body) LIKE {lq8:String})",
    );
    expect(params).toEqual({
      lq0: "%timeout%",
      lq1: "%healthz%",
      lq2: "api",
      lq3: "status",
      lq4: 500,
      lq5: "user.id",
      lq6: 17,
      lq7: 20,
      lq8: "%50\\%\\_off%",
    });
  });

  it("joins OR clauses, takes a prefix, and finds everything with no terms", () => {
    expect(logWhere(parsed("a OR b"), "r3_").sql).toBe(
      "((lower(body) LIKE {r3_0:String}) OR (lower(body) LIKE {r3_1:String}))",
    );
    expect(logWhere(parsed(""))).toEqual({ sql: "1", params: {} });
    expect(logWhere(parsed("level:<trace")).sql).toBe("(0)");
    expect(logWhere(parsed("pattern:123")).params).toEqual({ lq0: "123" });
  });
});

describe("withTerm", () => {
  it("adds a term, swaps it for its opposite, and quotes what needs it", () => {
    expect(withTerm("timeout", "service", "api")).toBe("timeout service:api");
    expect(withTerm("timeout service:api", "service", "api", true)).toBe(
      "timeout -service:api",
    );
    expect(withTerm("", "user.name", "Ada Lovelace")).toBe(
      'user.name:"Ada Lovelace"',
    );
    expect(withoutTerm('a -service:api "b c"', "service", "api")).toBe(
      'a "b c"',
    );
  });

  it("quotes a value that would read as a wildcard, a regex or a comparison", () => {
    for (const value of ["*", "*.js", "app*", "/api/", "/x/i", ">5", "<=0.5"]) {
      const term = withTerm("", "route", value);
      expect(term).toBe(`route:"${value}"`);
      const read = parseLogQuery(term);
      expect(read.ok && read.query.clauses[0][0], value).toEqual({
        kind: "field",
        key: "route",
        match: "is",
        value,
        not: false,
      });
    }
    // A path is written as it is.
    expect(withTerm("", "route", "/api/cart")).toBe("route:/api/cart");
  });
});
