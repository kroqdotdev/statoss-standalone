import { describe, expect, it } from "vitest";
import type { ChClient, ChParams } from "./clickhouse";
import { TAG_SAMPLE, tagSummaries } from "./issue-events";

describe("tagSummaries", () => {
  function fake(rows: unknown[] = []) {
    const asked: { sql: string; params: ChParams }[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params: ChParams = {}) {
        asked.push({ sql, params });
        return rows as R[];
      },
      async insert() {},
    };
    return { ch, asked };
  }

  it("reads the tags of the issue's newest 50,000 events only, found through the primary key", async () => {
    const { ch, asked } = fake();
    await tagSummaries(ch, 7, ["5", "6"], 1000);
    expect(TAG_SAMPLE).toBe(50_000);
    expect(asked).toHaveLength(1);
    // The inner statement reads no tags: the (hash, time) pairs of the
    // newest events, and the tags are read only where those are.
    const sql = asked[0].sql;
    expect(sql).toContain("(group_hash, ts) IN (");
    expect(sql).toMatch(
      /SELECT group_hash, ts FROM errors\.events\s+WHERE[\s\S]*ORDER BY ts DESC\s+LIMIT \{sample:UInt32\}/,
    );
    expect(asked[0].params).toMatchObject({
      app: 7,
      from: 1000,
      sample: 50_000,
    });
    expect(asked[0].params.hashes).toEqual([BigInt(5), BigInt(6)]);
  });

  it("asks for nothing without hashes, and orders the tags worth showing first", async () => {
    const { ch, asked } = fake([
      { key: "zeta", value: "a", n: "3", total: "3" },
      { key: "browser", value: "Chrome", n: "2", total: "3" },
      { key: "browser", value: "Firefox", n: "1", total: "3" },
      { key: "level", value: "error", n: "3", total: "3" },
    ]);
    expect(await tagSummaries(ch, 7, [], 0)).toEqual([]);
    expect(asked).toEqual([]);
    const tags = await tagSummaries(ch, 7, ["5"], 0);
    expect(tags.map((t) => t.key)).toEqual(["level", "browser", "zeta"]);
    expect(tags[1]).toEqual({
      key: "browser",
      total: 3,
      values: [
        { value: "Chrome", count: 2 },
        { value: "Firefox", count: 1 },
      ],
    });
  });
});
