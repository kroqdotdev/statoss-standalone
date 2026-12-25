# Changelog

## 0.3.0 (18 Nov 2026)

- `statoss issues list [query]` prints the issues a tab, sort and search
  find, with `--tab all` for every status; `statoss issues get <issue>`
  prints one with its latest stack trace and activity.
- `statoss issues resolve`, `reopen`, `archive` and `update` change any
  number of issues, 100 to a request; `statoss issues comment` comments.
  They need a write key and StatOSS with `PATCH /api/v1/issues`.

## 0.2.1 (12 Oct 2026)

- `statoss sourcemaps upload` counts a file whose map has no mappings as a
  file without a map, not as left out. Turbopack points its small loader
  chunks at one such map, so every Next.js 16 build with Turbopack exited 1.

## 0.2.0 (11 Oct 2026)

- `statoss logs tail [query]` prints the newest lines, then new ones every
  2 seconds until Ctrl-C, the level coloured on a terminal.
- `statoss logs search <query>` prints the lines a search finds, newest
  first, with `--since`, `--limit` and `--json`.
- Both take `--app` and `--env`, and a read key.
- `--since` is refused past 31 days, as the server refuses a longer search.
- `engines` is `^22.18.0 || >=23.6.0`: Node 23.0 to 23.5 do not strip types.

## 0.1.1 (8 Oct 2026)

- The first release published from GitHub Actions with trusted publishing.

## 0.1.0 (8 Oct 2026)

- `statoss schema`, `statoss sourcemaps upload` and `statoss releases`.
