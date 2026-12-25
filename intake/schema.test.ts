import { describe, expect, it } from "vitest";
import { makeTables, readSchema, statementsOf } from "./schema.ts";

describe("the schema", () => {
  it("is cut into whole statements, each safe to run again", () => {
    const statements = readSchema();
    expect(statements.length).toBeGreaterThan(8);
    for (const s of statements)
      expect(s).toMatch(
        /^(CREATE (DATABASE|TABLE|MATERIALIZED VIEW) IF NOT EXISTS|ALTER TABLE \S+\s+(ADD (COLUMN|INDEX) IF NOT EXISTS|MODIFY SETTING)) /,
      );
  });

  it("stores an app's own level and category apart from the tags", () => {
    const events = readSchema().find((s) => s.includes("errors.events"));
    for (const name of ["level", "category"])
      expect(events).toContain(
        `own_${name} LowCardinality(String) MATERIALIZED tags['statoss.${name}']`,
      );
  });

  it("leaves out comments, and a semicolon in one cuts nothing", () => {
    expect(statementsOf("-- a; b\nSELECT 1; -- c\nSELECT 2;\n")).toEqual([
      "SELECT 1",
      "SELECT 2",
    ]);
  });

  it("is run in its order, and stops at the first that fails", async () => {
    const ran: string[] = [];
    const store = {
      text: async (sql: string) => {
        if (sql === "b") throw new Error("no");
        ran.push(sql);
        return "";
      },
    };
    await expect(makeTables(store, ["a", "b", "c"])).rejects.toThrow("no");
    expect(ran).toEqual(["a"]);
  });
});
