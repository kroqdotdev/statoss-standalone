import { and } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { readExploreSearch } from "./explore-search";
import { parseIssueSearch, searchWhere, type IssueSearch } from "./issues";
import { logWhere, parseLogQuery } from "./log-query";
import explore from "./search-fixtures/explore.json";
import issues from "./search-fixtures/issues.json";
import logs from "./search-fixtures/logs.json";
import { BY_ID, BY_NUM } from "./search-fixtures/lookups";

/**
 * Golden tests for the one search language: every form
 * the readers' tests and the docs used, as each reader read it on main
 * before they shared one grammar (3fdf689), kept in
 * src/lib/search-fixtures/*.json. Each must read the same now, or differ
 * only on purpose.
 */

/** When the fixtures' Issues SQL was written. */
const T = Date.UTC(2026, 9, 10, 12);

/** Earlier Issues forms that now read differently: refused, where once let go. */
const ISSUES_CHANGED: Readonly<Record<string, string>> = {
  'level:error priority:high assigned:me is:unread "slow query" boom priority:urgent':
    "priority: takes high, medium or low.",
};

type Listed = Pick<IssueSearch, "text" | "tags">;

/** Words and fields as the list reads them: a key no app has is words. */
function asListed(p: Listed) {
  const known = (key: string) =>
    [...BY_ID.values()].some((l) => l.knowsField(key));
  return {
    text: [
      ...p.text,
      ...p.tags.filter((t) => !known(t.key)).map((t) => t.token),
    ].sort(),
    fields: p.tags.filter((t) => known(t.key)),
  };
}

function sqlOf(where: ReturnType<typeof searchWhere>) {
  if (where.length === 0) return null;
  const q = new SQLiteSyncDialect().sqlToQuery(and(...where)!);
  return { sql: q.sql, params: q.params };
}

describe("Issues reads every earlier form as before", () => {
  it.each(issues.map((g) => [g.q, g] as const))("%s", (_, g) => {
    const now = parseIssueSearch(g.q);
    const changed = ISSUES_CHANGED[g.q];
    if (changed) {
      expect(now.error).toBe(changed);
      return;
    }
    const old = g.parsed as Omit<IssueSearch, "clauses" | "error">;
    expect(now.error).toBeNull();
    expect(now.clauses).toEqual([]);
    expect([
      now.level,
      now.category,
      now.priority,
      now.assigned,
      now.is,
    ]).toEqual([old.level, old.category, old.priority, old.assigned, old.is]);
    expect(asListed(now)).toEqual(asListed(old));
    // The same lists, words as the list reads them, make the same SQL.
    const asRead = (p: IssueSearch): IssueSearch => {
      const { fields } = asListed(p);
      const words = p.tags
        .filter((t) => !fields.includes(t))
        .map((t) => t.token);
      return { ...p, text: [...p.text, ...words], tags: fields };
    };
    const before = { ...old, clauses: [], error: null };
    expect(sqlOf(searchWhere(asRead(now), "u1", T, BY_ID))).toEqual(
      sqlOf(searchWhere(asRead(before), "u1", T, BY_ID)),
    );
    // And the code that makes it reads the old lists as main did.
    expect(sqlOf(searchWhere(before, "u1", T, BY_ID))).toEqual(g.where);
  });
});

describe("Explore reads every earlier form as before", () => {
  it.each(explore.map((g) => [g.q, g] as const))("%s", (_, g) => {
    const read = readExploreSearch(g.q, BY_NUM);
    if (!read.ok) throw new Error(read.error);
    expect(read.levels).toEqual(g.read.levels);
    expect(read.categories).toEqual(g.read.categories);
    expect(
      read.fields.map((f) => ({ ...f, keysByApp: [...f.keysByApp] })),
    ).toEqual(g.read.fields);
    // The same words; each is now found on its own, not as one phrase.
    const words = read.clauses.flat().map((t) => {
      expect(t).toMatchObject({ kind: "text", not: false });
      return t.kind === "text" ? t.value : "";
    });
    expect(words.join(" ")).toBe(g.read.phrase);
  });
});

describe("Logs reads every earlier form as before", () => {
  it.each(logs.map((g) => [g.q.slice(0, 60), g] as const))("%s", (_, g) => {
    const parsed = parseLogQuery(g.q);
    expect(parsed.ok ? { ok: true, query: parsed.query } : parsed).toEqual(
      g.parsed,
    );
    if (parsed.ok) expect(logWhere(parsed.query)).toEqual(g.where);
  });
});
