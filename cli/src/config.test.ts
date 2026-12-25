import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findConfig, loadConfig } from "./config.ts";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "statoss-config-"));
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SCHEMA = {
  levels: { "payment-failed": { like: "error", label: "Payment failed" } },
  categories: { billing: { label: "Billing" } },
};

function write(name: string, text: string): string {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

describe("finding the config", () => {
  it("takes .ts, then .mjs, .js and .json, or the one named", () => {
    expect(findConfig(dir)).toBeNull();
    write("statoss.config.json", "{}");
    write("statoss.config.js", "export default {}");
    expect(findConfig(dir)).toBe(join(dir, "statoss.config.js"));
    write("statoss.config.mjs", "export default {}");
    expect(findConfig(dir)).toBe(join(dir, "statoss.config.mjs"));
    write("statoss.config.ts", "export default {}");
    expect(findConfig(dir)).toBe(join(dir, "statoss.config.ts"));
    write("other.json", "{}");
    expect(findConfig(dir, "other.json")).toBe(join(dir, "other.json"));
    expect(() => findConfig(dir, "missing.mjs")).toThrow(
      "There is no missing.mjs.",
    );
  });
});

describe("loading the config", () => {
  it("reads TypeScript", async () => {
    const file = write(
      "statoss.config.ts",
      `type Settings = { like: string; label?: string };
const levels: Record<string, Settings> = ${JSON.stringify(SCHEMA.levels)};
export default { app: "web", schema: { levels, categories: ${JSON.stringify(SCHEMA.categories)} } };
`,
    );
    expect(await loadConfig(file)).toEqual({
      file,
      app: "web",
      schema: SCHEMA,
    });
  });

  it("reads .mjs, .js and .json", async () => {
    const mjs = write(
      "statoss.config.mjs",
      `export default { app: "web", schema: ${JSON.stringify(SCHEMA)} };`,
    );
    expect(await loadConfig(mjs)).toEqual({
      file: mjs,
      app: "web",
      schema: SCHEMA,
    });
    const js = write(
      "statoss.config.js",
      `export default { app: "0b0f8c4e-6d1e-4d7a-9a51-2f4b8f1a7c11", schema: ${JSON.stringify(SCHEMA)} };`,
    );
    expect(await loadConfig(js)).toMatchObject({
      app: "0b0f8c4e-6d1e-4d7a-9a51-2f4b8f1a7c11",
      schema: SCHEMA,
    });
    const json = write(
      "statoss.config.json",
      JSON.stringify({ app: " web ", schema: SCHEMA }),
    );
    expect(await loadConfig(json)).toEqual({
      file: json,
      app: "web",
      schema: SCHEMA,
    });
  });

  it("takes named exports when there is no default", async () => {
    const file = write(
      "named.mjs",
      `export const app = "web"; export const schema = ${JSON.stringify(SCHEMA)};`,
    );
    expect(await loadConfig(file)).toEqual({
      file,
      app: "web",
      schema: SCHEMA,
    });
  });

  it("says what is wrong with a config", async () => {
    const bad = write("statoss.config.json", "{ app: web }");
    await expect(loadConfig(bad)).rejects.toThrow(
      /^statoss.config.json is not JSON/,
    );
    const list = write("list.json", "[]");
    await expect(loadConfig(list)).rejects.toThrow(
      'list.json must export an object: export default { app: "web", schema }.',
    );
    const app = write("app.json", '{ "app": 7 }');
    await expect(loadConfig(app)).rejects.toThrow(
      "app.json: app must be the app's slug or id.",
    );
    const schema = write("schema.json", '{ "app": "web", "schema": [] }');
    await expect(loadConfig(schema)).rejects.toThrow(
      "schema.json: schema must be an object of levels, categories, fields and rules.",
    );
    const broken = write("broken.mjs", "export default {");
    await expect(loadConfig(broken)).rejects.toThrow(
      /^Could not load broken.mjs: /,
    );
  });

  it("asks for a Node that strips types, or an .mjs", async () => {
    const file = write("statoss.config.ts", "export default {}");
    await expect(loadConfig(file, { typescript: false })).rejects.toThrow(
      `Node ${process.version} cannot read statoss.config.ts. Use Node 22.18 or later (not 23.0 to 23.5), or name it statoss.config.mjs.`,
    );
  });
});
