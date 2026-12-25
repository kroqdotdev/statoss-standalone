/**
 * ClickHouse over its HTTP interface, with basic auth: SELECTs answered as
 * JSONEachRow, and INSERTs of JSONEachRow lines. Errors carry ClickHouse's
 * code and name only, never its text, which can quote the rows sent.
 */

export interface ClickHouseConfig {
  url: string;
  user: string;
  password: string;
}

export interface InsertResult {
  /** Rows ClickHouse wrote, from X-ClickHouse-Summary; null when unsaid. */
  written: number | null;
}

/** What intake needs of ClickHouse, so tests can stand in for it. */
export interface Store {
  select(sql: string, params?: Record<string, string>): Promise<Row[]>;
  /** `token` is the same on every try of one batch. */
  insert(table: string, lines: string[], token?: string): Promise<InsertResult>;
}

export type Row = Record<string, unknown>;

export class ClickHouseError extends Error {}

const SELECT_TIMEOUT_MS = 10_000;
const INSERT_TIMEOUT_MS = 30_000;

export class ClickHouse implements Store {
  private base: string;
  private auth: string;

  constructor(config: ClickHouseConfig) {
    this.base = config.url.replace(/\/+$/, "");
    this.auth = `Basic ${Buffer.from(`${config.user}:${config.password}`).toString("base64")}`;
  }

  async select(
    sql: string,
    params: Record<string, string> = {},
  ): Promise<Row[]> {
    const text = await this.text(sql, params);
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line) as Row;
        } catch {
          // JSON.parse's message quotes the text it failed on, which is
          // the answer: rows, maybe an error page with a user's data.
          throw new ClickHouseError(
            "clickhouse answered something that is not JSON",
          );
        }
      });
  }

  /** The answer as it comes, for formats such as RawBLOB. */
  async text(
    sql: string,
    params: Record<string, string> = {},
    timeout = SELECT_TIMEOUT_MS,
  ): Promise<string> {
    const url = new URL(`${this.base}/`);
    for (const [name, value] of Object.entries(params))
      url.searchParams.set(`param_${name}`, value);
    const res = await this.call(url, sql, timeout);
    try {
      return await res.text();
    } catch (e) {
      const why = e instanceof Error ? e.name : "error";
      throw new ClickHouseError(`clickhouse unreachable (${why})`);
    }
  }

  /**
   * Rows ClickHouse cannot parse are skipped rather than failing the
   * batch, so one bad row cannot hold up the rest; `written` tells how
   * many went in. Inserts are synchronous (ClickHouse makes them
   * asynchronous by default, 26.3 and 26.8 alike), since intake batches
   * them itself and live tail follows the time ClickHouse writes them. `token` names the batch, the same on
   * every try, so a table with a deduplication window (errors.logs) and
   * the views fed from it keep a batch once when an answer was lost.
   */
  async insert(
    table: string,
    lines: string[],
    token?: string,
  ): Promise<InsertResult> {
    const url = new URL(`${this.base}/`);
    url.searchParams.set("query", `INSERT INTO ${table} FORMAT JSONEachRow`);
    url.searchParams.set("input_format_allow_errors_num", String(lines.length));
    url.searchParams.set("input_format_allow_errors_ratio", "1");
    url.searchParams.set("async_insert", "0");
    if (token) {
      url.searchParams.set("insert_deduplication_token", token);
      url.searchParams.set(
        "deduplicate_blocks_in_dependent_materialized_views",
        "1",
      );
    }
    const res = await this.call(url, lines.join("\n"), INSERT_TIMEOUT_MS);
    await res.arrayBuffer();
    return { written: writtenRows(res.headers.get("x-clickhouse-summary")) };
  }

  private async call(
    url: URL,
    body: string,
    timeout: number,
  ): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { authorization: this.auth },
        body,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      const why = e instanceof Error ? e.name : "error";
      throw new ClickHouseError(`clickhouse unreachable (${why})`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ClickHouseError(`clickhouse ${res.status}${errorCode(text)}`);
    }
    return res;
  }
}

/** " code 27 CANNOT_PARSE_INPUT_ASSERTION_FAILED", from ClickHouse's text. */
export function errorCode(text: string): string {
  const code = /Code: (\d+)/.exec(text)?.[1];
  // The name is the last `(UPPER_CASE)` before the version, which itself
  // reads like "(version 26.3.44.2 (official build))".
  const names = [...text.matchAll(/\(([A-Z][A-Z0-9_]{2,})\)/g)];
  const name = names.at(-1)?.[1];
  return `${code ? ` code ${code}` : ""}${name ? ` ${name}` : ""}`;
}

export function writtenRows(summary: string | null): number | null {
  if (!summary) return null;
  try {
    const n = Number((JSON.parse(summary) as Row).written_rows);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
