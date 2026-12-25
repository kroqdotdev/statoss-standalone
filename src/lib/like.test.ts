import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { containing } from "./like";

describe("a LIKE pattern for typed text", () => {
  const db = new Database(":memory:");
  const names = [
    "100% uptime",
    "1000 users",
    "api_v2",
    "apiXv2",
    "back\\slash",
  ];
  const found = (text: string) =>
    names.filter(
      (name) =>
        db
          .prepare("SELECT ? LIKE ? ESCAPE '\\' AS hit")
          .pluck()
          .get(name, containing(text)) === 1,
    );

  it("finds text anywhere in the value", () => {
    expect(found("users")).toEqual(["1000 users"]);
    expect(found("API")).toEqual(["api_v2", "apiXv2"]);
  });

  it("takes % and _ as themselves", () => {
    expect(found("%")).toEqual(["100% uptime"]);
    expect(found("0%")).toEqual(["100% uptime"]);
    expect(found("_")).toEqual(["api_v2"]);
    expect(found("api_")).toEqual(["api_v2"]);
  });

  it("takes the escape character as itself", () => {
    expect(found("\\")).toEqual(["back\\slash"]);
    expect(found("\\s")).toEqual(["back\\slash"]);
  });
});
