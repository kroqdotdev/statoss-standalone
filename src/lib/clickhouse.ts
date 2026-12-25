import { env } from "./env";

/**
 * A small client for ClickHouse's HTTP interface, on the errors box over
 * WireGuard. Values never go into the SQL text:
 * the SQL names them as {name:Type} and they travel as param_name. 64-bit
 * numbers come back as strings, so hashes survive JSON; times are asked
 * for as milliseconds (toUnixTimestamp64Milli) and come back as strings too.
 */

export type ChValue =
  string | number | bigint | boolean | readonly (string | number | bigint)[];

export type ChParams = Record<string, ChValue>;

/** What one call may change about how ClickHouse runs a statement. */
export interface ChQueryOptions {
  /**
   * ClickHouse settings for this statement, over READ_SETTINGS: a grouped
   * query that may spill to disk, a probe that may run longer.
   */
  settings?: Record<string, string | number>;
  /** How long to wait for the answer; QUERY_TIMEOUT_MS unless given. */
  timeoutMs?: number;
}

export interface ChClient {
  query<T>(
    sql: string,
    params?: ChParams,
    options?: ChQueryOptions,
  ): Promise<T[]>;
  insert(table: string, rows: readonly object[]): Promise<void>;
}

export class ClickHouseError extends Error {
  /**
   * The HTTP status ClickHouse answered with, when it answered: 400 for a
   * query it refuses (a regular expression RE2 cannot compile, a syntax
   * error), 408 for a timeout, 5xx for its own trouble.
   */
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

/**
 * How long a request waits for ClickHouse. The server stops a read before
 * that (READ_SECONDS), so the client's abort is the second line.
 */
export const QUERY_TIMEOUT_MS = 10_000;

/** Seconds any one read may run on the server before ClickHouse stops it. */
export const READ_SECONDS = 8;

/** Bytes of memory any one read may take before ClickHouse stops it. */
export const READ_MEMORY = 1_000_000_000;

/**
 * What every read (a SELECT, WITH, SHOW or DESCRIBE) is sent with, as URL
 * settings. Aborting the request alone leaves the statement running on the
 * errors box: the server stops it at the time and memory above, and when
 * the client goes away (cancel_http_readonly_queries_on_client_close).
 * readonly = 2 refuses a write but lets a statement's own SETTINGS clause
 * and the per-call settings change the others. Writes (insert(), DDL)
 * get none of these.
 */
export const READ_SETTINGS: Readonly<Record<string, string | number>> = {
  max_execution_time: READ_SECONDS,
  max_memory_usage: READ_MEMORY,
  readonly: 2,
  cancel_http_readonly_queries_on_client_close: 1,
};

/** Bytes a GROUP BY may hold in memory before ClickHouse spills it to disk. */
export const EXTERNAL_GROUP_BY_BYTES = 500_000_000;

/**
 * For a read that groups by a field, a release, an issue or an attribute,
 * where the number of groups is whatever the data holds: past this the
 * groups go to disk, and the read's memory limit is not the first to stop it.
 */
export const GROUPED: ChQueryOptions = {
  settings: { max_bytes_before_external_group_by: EXTERNAL_GROUP_BY_BYTES },
};

const READ_STATEMENT =
  /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(?:SELECT|WITH|SHOW|DESCRIBE|DESC|EXISTS|EXPLAIN)\b/i;

/** Whether a statement only reads, so READ_SETTINGS apply to it. */
export function isRead(sql: string): boolean {
  return READ_STATEMENT.test(sql);
}

function quote(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/**
 * A parameter as ClickHouse's HTTP interface reads it: arrays as quoted
 * literals, and plain values as escaped text, where a backslash, tab or
 * line break would otherwise change what the value says.
 */
export function encodeParam(value: ChValue): string {
  if (Array.isArray(value))
    return `[${value
      .map((v) => (typeof v === "string" ? quote(v) : String(v)))
      .join(",")}]`;
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "string")
    return value
      .replace(/\\/g, "\\\\")
      .replace(/\t/g, "\\t")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r");
  return String(value);
}

function client(url: string, user: string, password: string): ChClient {
  const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  const post = async (
    search: URLSearchParams,
    body: string,
    timeoutMs = QUERY_TIMEOUT_MS,
  ): Promise<string> => {
    const res = await fetch(`${url}/?${search}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "text/plain" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok)
      throw new ClickHouseError(
        `ClickHouse answered ${res.status}: ${text.slice(0, 300)}`,
        res.status,
      );
    return text;
  };
  return {
    async query<T>(
      sql: string,
      params: ChParams = {},
      options: ChQueryOptions = {},
    ): Promise<T[]> {
      const search = new URLSearchParams({
        default_format: "JSONEachRow",
        output_format_json_quote_64bit_integers: "1",
      });
      for (const [k, v] of Object.entries({
        ...(isRead(sql) ? READ_SETTINGS : {}),
        ...options.settings,
      }))
        search.set(k, String(v));
      for (const [k, v] of Object.entries(params))
        search.set(`param_${k}`, encodeParam(v));
      const text = await post(search, sql, options.timeoutMs);
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as T);
    },
    async insert(table: string, rows: readonly object[]): Promise<void> {
      if (rows.length === 0) return;
      if (!/^[a-z_]+\.[a-z_]+$/.test(table))
        throw new ClickHouseError(`not a table name: ${table}`);
      const search = new URLSearchParams({
        query: `INSERT INTO ${table} FORMAT JSONEachRow`,
      });
      await post(search, rows.map((r) => JSON.stringify(r)).join("\n"));
    },
  };
}

let override: ChClient | null | undefined;

/** The errors box's ClickHouse, or null when this box has none set up. */
export function clickhouse(): ChClient | null {
  if (override !== undefined) return override;
  const url = env.clickhouseUrl;
  if (!url) return null;
  return client(url, env.clickhouseUser, env.clickhousePassword);
}

/** For tests: a stand-in, or null for none; undefined goes back to env. */
export function setClickHouseForTests(c: ChClient | null | undefined): void {
  override = c;
}
