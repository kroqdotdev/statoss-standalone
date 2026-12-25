# Changelog

## 0.5.0 (14 Nov 2026)

- Two more colours a level can take: `ink`, which the server now gives
  info by default, and `ash`, which it gives debug and trace.

## 0.4.0 (11 Oct 2026)

- Logs: `init({ logs: true })` sends the lines of `logger` as Sentry's log
  items. `logger.trace`, `debug`, `info`, `warn`, `error` and `fatal` take a
  message and attributes; `logger.fmt` sends a template and its values.
- `logger.log(level, message, attributes)` takes the app's own levels, typed
  by the schema on the logger `init` returns. An own level is sent at its
  range's level with its severity and the attribute `statoss.level`.
- `beforeSendLog` changes or drops a line.
- Lines go out 100 at a time or 5 seconds after the first, on `flush` and
  `close`, and in Node, Bun and Deno when the process runs out of work.
- Envelopes of log lines take at most 10 of the 30 places in the send
  queue, so errors still go during a flood of lines.
- A body past 64 KiB is cut there, with its size in bytes before the cut as
  `statoss.truncated`, and an attribute's value at 8 KiB, in UTF-8 bytes,
  as StatOSS's intake cuts and records them.
- Every line carries a `trace_id` of 32 hex digits, one per client for its
  life, since Sentry's Relay drops a line without one.

## 0.3.0 (8 Oct 2026)

- Levels, categories and fields in a typed schema: `defineSchema`, and
  capture functions from `init` that take only the schema's names.
- A level name is at most 32 characters, as the server keeps it (it was 64);
  a longer name is sent as plain `error`.

## 0.2.0 (8 Oct 2026)

- Debug IDs: events name the debug IDs of the files their frames ran in,
  for source maps uploaded with sentry-cli or `@statoss/cli`.

## 0.1.1 (7 Oct 2026)

- The first release published from GitHub Actions with trusted publishing.

## 0.1.0 (7 Oct 2026)

- Error tracking for browsers, Node, Bun, Deno, Cloudflare Workers and
  Vercel Edge, in Sentry's protocol.
