<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Working on StatOSS

- pnpm only. Node 22 or newer; the intake (`intake/`) runs on Node 24.
- One SQLite file. The schema is in `src/db/schema.ts`; after changing it run `pnpm db:generate` and commit the new file in `drizzle/`. Migrations run on boot.
- Never rebuild a table in a migration (create a copy, move the rows, drop and rename). Drizzle runs migrations in one transaction, where `PRAGMA foreign_keys=OFF` is ignored, so dropping the old table cascade-deletes every row that references it.
- Check data (`check_result`, the rollups, `monitor_state`) is read and written with raw prepared statements in `src/lib/checks.ts` and `src/lib/queries.ts`. Everything else goes through Drizzle.
- Errors and logs are in ClickHouse, and off without `CLICKHOUSE_URL`. The tables are in `intake/schema.sql`, which the intake runs at every start, so every statement there must be safe to run again.
- `auth` in `src/lib/auth.ts` is built lazily so that `next build` does not open the database.
- A setting of the server goes in `src/lib/settings.ts`, a secret in `src/lib/env.ts`. Both are listed in `.env.example`.
- The app has to start with no environment at all, and nothing may call a service nobody configured.
- User-facing text is short and plain, without em dashes.

# Before finishing

`pnpm format:check && pnpm audit --audit-level=high && pnpm lint && pnpm typecheck && pnpm test && pnpm build`. CI runs the same, the live ClickHouse tests and the browser journeys (`pnpm e2e`).

# Branches and releases

- Work on a branch and open a pull request against `main`. `main` is protected.
- A release is a version tag on `main`, `v1.2.3`, the same as `version` in `package.json`, with its changes under that version in `CHANGELOG.md`. The tag builds and pushes the images (`.github/workflows/image.yml`). Ask the owner before tagging.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
