import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/db";
import { saveMark } from "@/lib/config-file/marks";
import { incidentFromFile, pageFromFile } from "./config-file";

let db: ReturnType<typeof openDb>["db"];

beforeEach(() => {
  db = openDb(":memory:").db;
});

describe("pageFromFile", () => {
  it("is null for a page made in the dashboard", () => {
    expect(pageFromFile(db, { id: "p1", slug: "acme" })).toBeNull();
  });

  it("names the page's name, the columns the file gives, and the address it is known by", () => {
    saveMark(db, "page", "acme", "p1", { given: ["theme", "accent"] }, 1);
    expect(pageFromFile(db, { id: "p1", slug: "acme" })).toEqual([
      "name",
      "theme",
      "accent",
      "slug",
    ]);
    // Known by its hostname or name, the address stays the dashboard's.
    saveMark(db, "page", "status.acme.com", "p2", { given: [] }, 1);
    expect(pageFromFile(db, { id: "p2", slug: "acme-2" })).toEqual(["name"]);
  });

  it("lets go of a page that has left the file", () => {
    saveMark(db, "page", "acme", "p1", { given: ["theme"] }, 1, 2);
    expect(pageFromFile(db, { id: "p1", slug: "acme" })).toBeNull();
  });
});

describe("incidentFromFile", () => {
  it("tells an incident file's incident from config.yaml's maintenance", () => {
    saveMark(db, "incident", "acme/outage", "i1", {}, 1);
    saveMark(db, "maintenance", "acme/0", "i2", {}, 1);
    saveMark(db, "maintenance", "acme/1", "series-1", { series: true }, 1);
    expect(incidentFromFile(db, { id: "i1", seriesId: null })).toBe("incident");
    expect(incidentFromFile(db, { id: "i2", seriesId: null })).toBe(
      "maintenance",
    );
    // A window of a series the file made.
    expect(incidentFromFile(db, { id: "i3", seriesId: "series-1" })).toBe(
      "maintenance",
    );
    expect(incidentFromFile(db, { id: "i4", seriesId: null })).toBeNull();
  });
});
