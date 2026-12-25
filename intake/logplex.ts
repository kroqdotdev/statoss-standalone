import { embedded } from "./drains.ts";
import {
  type Attr,
  type Draft,
  draft,
  parseLogTime,
  severityOfSyslog,
  severityOfWord,
} from "./loglines.ts";

/**
 * Heroku's HTTPS drains (devcenter.heroku.com/articles/log-drains): a
 * body of `application/logplex-1`, syslog messages (RFC 5424 without
 * structured data) framed by octet counting (RFC 6587): `<length> <msg>`.
 *
 *   83 <40>1 2012-11-30T06:45:29+00:00 host app web.3 - State changed from starting to up
 *
 * PRI's severity gives the level; PROCID (`web.3`, `router`) the service
 * (its process type) and `heroku.dyno`; APP-NAME (`app` for the app's own
 * lines, `heroku` for the router and the platform) `heroku.source`. The
 * platform writes logfmt (`at=info method=GET status=200`), which is read
 * into attributes, and an app writing JSON lines is read as /logs reads them.
 */

export class LogplexError extends Error {}

/** The frames' messages, the first `max` read; throws when the framing breaks. */
export function readLogplex(
  buf: Buffer,
  max: number,
): { total: number; lines: (Draft | null)[] } {
  const lines: (Draft | null)[] = [];
  let total = 0;
  let pos = 0;
  while (pos < buf.length) {
    // Whitespace between frames is let through.
    while (
      pos < buf.length &&
      (buf[pos] === 0x0a || buf[pos] === 0x0d || buf[pos] === 0x20)
    )
      pos++;
    if (pos >= buf.length) break;
    let n = 0;
    let digits = 0;
    while (
      pos < buf.length &&
      buf[pos] >= 0x30 &&
      buf[pos] <= 0x39 &&
      digits < 9
    ) {
      n = n * 10 + (buf[pos] - 0x30);
      pos++;
      digits++;
    }
    if (!digits || buf[pos] !== 0x20)
      throw new LogplexError("a frame does not start with its length");
    pos++;
    if (n === 0 || pos + n > buf.length)
      throw new LogplexError("a frame is longer than the body");
    total++;
    if (lines.length < max)
      lines.push(syslogLine(buf.toString("utf8", pos, pos + n)));
    pos += n;
  }
  return { total, lines };
}

/** `<PRI>1 TIMESTAMP HOSTNAME APP-NAME PROCID MSGID MSG`, or null when it is not that. */
export function syslogLine(text: string): Draft | null {
  const m =
    /^<(\d{1,3})>(\d{1,2}) (\S+) (\S+) (\S+) (\S+) (\S+) ?([\s\S]*)$/.exec(
      text,
    );
  if (!m) return null;
  const [, pri, , timestamp, , appName, procId, , rest] = m;
  const message = rest.replace(/\r?\n$/, "");
  const severity = severityOfSyslog(Number(pri) % 8);
  const d = draft("heroku", {
    time: timestamp === "-" ? null : parseLogTime(timestamp),
    severityNumber: severity,
    body: message,
  });
  const attributes: Attr[] = [];
  if (appName !== "-") attributes.push(["heroku.source", appName]);
  if (procId !== "-") {
    attributes.push(["heroku.dyno", procId]);
    d.service = procId.replace(/\.\d+$/, "");
  }
  if (appName === "heroku" || /^at=\w+ /.test(message)) {
    const pairs = logfmt(message);
    for (const [k, v] of pairs) attributes.push([k, v]);
    const at = pairs.find(([k]) => k === "at")?.[1];
    if (at) {
      const n = severityOfWord(at);
      if (n) {
        d.severityNumber = n;
        d.severityText = at;
      }
    }
  }
  d.attributes = attributes;
  embedded(d);
  return d;
}

/** `key=value key2="a value"` pairs, 64 at most; empty when the text is not logfmt. */
export function logfmt(text: string): [string, string][] {
  const out: [string, string][] = [];
  const re = /([A-Za-z_][\w.\-/]*)=("(?:[^"\\]|\\.)*"|\S*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && out.length < 64) {
    const raw = m[2];
    out.push([
      m[1],
      raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw,
    ]);
  }
  return out;
}

/** Frames one app may have in the memory, so it cannot push out another's. */
export const FRAMES_PER_APP = 10_000;

/** Logplex-Frame-Id values seen in the last ten minutes, per app, 100,000 at most. */
export class FrameIds {
  /** `${app}:${id}` and when it was taken, oldest first. */
  private seen = new Map<string, number>();
  /** Each app's keys, oldest first. */
  private apps = new Map<number, Set<string>>();
  private ttl: number;
  private max: number;
  private perApp: number;

  constructor(ttl = 10 * 60_000, max = 100_000, perApp = FRAMES_PER_APP) {
    this.ttl = ttl;
    this.max = max;
    this.perApp = perApp;
  }

  get size(): number {
    return this.seen.size;
  }

  /** True when this frame was taken in the last ten minutes. */
  has(app: number, id: string, now: number): boolean {
    this.prune(now);
    const at = this.seen.get(`${app}:${id}`);
    return at !== undefined && now - at < this.ttl;
  }

  add(app: number, id: string, now: number): void {
    const key = `${app}:${id}`;
    this.forget(key);
    this.seen.set(key, now);
    let keys = this.apps.get(app);
    if (!keys) this.apps.set(app, (keys = new Set()));
    keys.add(key);
    while (keys.size > this.perApp) this.forget(keys.values().next().value!);
    while (this.seen.size > this.max)
      this.forget(this.seen.keys().next().value!);
  }

  private forget(key: string): void {
    this.seen.delete(key);
    const app = Number(key.slice(0, key.indexOf(":")));
    const keys = this.apps.get(app);
    if (!keys) return;
    keys.delete(key);
    if (!keys.size) this.apps.delete(app);
  }

  /** Forgets what is older than ten minutes, oldest first. */
  private prune(now: number): void {
    for (const [key, at] of this.seen) {
      if (now - at < this.ttl) break;
      this.forget(key);
    }
  }
}
