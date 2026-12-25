import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ClickHouse,
  ClickHouseError,
  errorCode,
  writtenRows,
} from "./clickhouse.ts";

/** What ClickHouse 26.3 answered the intake user, verbatim. */
const DENIED =
  "Code: 497. DB::Exception: intake: Not enough privileges. To execute this query, it's necessary to have the grant SELECT for at least one column on errors.events. (ACCESS_DENIED) (version 26.3.44.2 (official build))\n";

describe("errorCode", () => {
  it("keeps ClickHouse's code and name, and none of its text", () => {
    expect(errorCode(DENIED)).toBe(" code 497 ACCESS_DENIED");
    expect(
      errorCode(
        "Code: 27. DB::Exception: Cannot parse input: expected '\"' before: 'secret row data': (at row 1)\n: While executing ParallelParsingBlockInputFormat. (CANNOT_PARSE_INPUT_ASSERTION_FAILED) (version 26.3.44.2 (official build))",
      ),
    ).toBe(" code 27 CANNOT_PARSE_INPUT_ASSERTION_FAILED");
    expect(errorCode("Bad Gateway")).toBe("");
  });
});

describe("writtenRows", () => {
  it("reads X-ClickHouse-Summary", () => {
    expect(
      writtenRows('{"read_rows":"2","written_rows":"2","written_bytes":"272"}'),
    ).toBe(2);
    expect(writtenRows(null)).toBeNull();
    expect(writtenRows("not json")).toBeNull();
  });
});

describe("ClickHouse", () => {
  let server: Server;
  let url: string;
  const seen: { url: string; auth: string; body: string }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        seen.push({
          url: req.url ?? "",
          auth: req.headers.authorization ?? "",
          body,
        });
        if (body.includes("errors.events")) {
          res.writeHead(403);
          res.end(DENIED);
        } else if (body.includes("errors.secrets")) {
          res.writeHead(200);
          res.end('{"snapshot":"1"}\n{"email": ada@example.com, "card": 4111');
        } else if (req.url?.includes("INSERT")) {
          res.writeHead(200, {
            "X-ClickHouse-Summary": '{"written_rows":"1"}',
          });
          res.end();
        } else {
          res.writeHead(200);
          res.end('{"snapshot":"1791390000000","rows":2}\n');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(() => new Promise((r) => server.close(r)));

  it("selects as JSONEachRow, with parameters and basic auth", async () => {
    const ch = new ClickHouse({ url, user: "intake", password: "pw" });
    expect(await ch.select("SELECT {x:UInt64}", { x: "5" })).toEqual([
      { snapshot: "1791390000000", rows: 2 },
    ]);
    const last = seen.at(-1)!;
    expect(last.auth).toBe(
      `Basic ${Buffer.from("intake:pw").toString("base64")}`,
    );
    expect(last.url).toBe("/?param_x=5");
    expect(last.body).toBe("SELECT {x:UInt64}");
  });

  it("inserts lines, skipping rows ClickHouse cannot read", async () => {
    const ch = new ClickHouse({ url, user: "intake", password: "pw" });
    expect(await ch.insert("errors.outcomes", ['{"a":1}', '{"a":'])).toEqual({
      written: 1,
    });
    const last = new URL(seen.at(-1)!.url, url);
    expect(last.searchParams.get("query")).toBe(
      "INSERT INTO errors.outcomes FORMAT JSONEachRow",
    );
    expect(last.searchParams.get("input_format_allow_errors_num")).toBe("2");
    // Synchronous: intake batches itself, and live tail follows the write.
    expect(last.searchParams.get("async_insert")).toBe("0");
    expect(last.searchParams.get("insert_deduplication_token")).toBeNull();
    expect(seen.at(-1)!.body).toBe('{"a":1}\n{"a":');
  });

  it("names a batch with its deduplication token, for the views too", async () => {
    const ch = new ClickHouse({ url, user: "intake", password: "pw" });
    await ch.insert("errors.logs", ['{"a":1}'], "batch-1");
    const last = new URL(seen.at(-1)!.url, url);
    expect(last.searchParams.get("insert_deduplication_token")).toBe("batch-1");
    expect(
      last.searchParams.get(
        "deduplicate_blocks_in_dependent_materialized_views",
      ),
    ).toBe("1");
  });

  it("does not quote an answer it cannot parse", async () => {
    const ch = new ClickHouse({ url, user: "intake", password: "pw" });
    const e = await ch.select("SELECT * FROM errors.secrets").catch((x) => x);
    expect(e).toBeInstanceOf(ClickHouseError);
    expect(e.message).toBe("clickhouse answered something that is not JSON");
    expect(e.message).not.toMatch(/ada|4111/);
  });

  it("fails with the code and name only", async () => {
    const ch = new ClickHouse({ url, user: "intake", password: "pw" });
    const e = await ch
      .select("SELECT count() FROM errors.events")
      .catch((x) => x);
    expect(e).toBeInstanceOf(ClickHouseError);
    expect(e.message).toBe("clickhouse 403 code 497 ACCESS_DENIED");
    const down = new ClickHouse({
      url: "http://127.0.0.1:9",
      user: "u",
      password: "p",
    });
    await expect(down.select("SELECT 1")).rejects.toThrow(
      /^clickhouse unreachable/,
    );
  });
});
