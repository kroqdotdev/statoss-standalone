import { describe, expect, it } from "vitest";
import {
  OWN_CATEGORY,
  OWN_LEVEL,
  RULES_PER_QUERY,
  ruleBatches,
  schemaSql,
  type RuleFields,
} from "./schema-sql";

function rule(over: Partial<RuleFields>): RuleFields {
  return {
    position: 0,
    subject: "logger",
    tagKey: null,
    match: "is",
    value: "payments",
    level: null,
    category: null,
    ...over,
  };
}

describe("schemaSql", () => {
  it("reads the event's own tags alone when no app has rules", () => {
    expect(schemaSql(new Map())).toEqual({
      level: OWN_LEVEL,
      category: OWN_CATEGORY,
      params: {},
    });
    expect(schemaSql(new Map([[7, []]])).level).toBe(OWN_LEVEL);
  });

  it("puts each rule after the event's own tag, in order, with every value bound", () => {
    const s = schemaSql(
      new Map([
        [
          7,
          [
            rule({
              position: 1,
              subject: "tag",
              tagKey: "route",
              match: "starts",
              value: "/api",
              category: "api",
            }),
            rule({
              position: 0,
              value: "pay'ments",
              level: "payment-failed",
              category: "billing",
            }),
          ],
        ],
        [
          9,
          [
            rule({
              subject: "title",
              match: "contains",
              value: "timeout",
              level: "warning",
            }),
          ],
        ],
      ]),
    );
    expect(s.level).toBe(
      "multiIf(own_level != '', own_level, " +
        "app_num = {sra0:UInt32} AND tags['logger'] = {srv0:String}, {srl0:String}, " +
        "app_num = {sra2:UInt32} AND position(title, {srv2:String}) > 0, {srl2:String}, level)",
    );
    expect(s.category).toBe(
      "multiIf(own_category != '', own_category, " +
        "app_num = {sra0:UInt32} AND tags['logger'] = {srv0:String}, {src0:String}, " +
        "app_num = {sra0:UInt32} AND startsWith(tags[{srk1:String}], {srv1:String}), {src1:String}, '')",
    );
    expect(s.params).toEqual({
      sra0: 7,
      srv0: "pay'ments",
      srl0: "payment-failed",
      src0: "billing",
      srk1: "route",
      srv1: "/api",
      src1: "api",
      sra2: 9,
      srv2: "timeout",
      srl2: "warning",
    });
    // No value is ever written into the text.
    expect(s.level + s.category).not.toContain("pay'ments");
  });

  it("splits apps' rules into batches a query can carry", () => {
    const many = Array.from({ length: 50 }, () => rule({ category: "x" }));
    const byApp = new Map(
      Array.from({ length: 9 }, (_, i) => [i + 1, many] as const),
    );
    const batches = ruleBatches(byApp);
    expect(batches.map((b) => [...b.keys()])).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9],
    ]);
    for (const b of batches)
      expect(
        [...b.values()].reduce((n, r) => n + r.length, 0),
      ).toBeLessThanOrEqual(RULES_PER_QUERY);
  });
});
