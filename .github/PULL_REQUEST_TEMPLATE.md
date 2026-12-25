## What this changes

<!-- One or two sentences. What was the problem, and what does this do about it? -->

## How I tested it

<!-- Commands you ran, or what you clicked. "pnpm test" is a fine answer for a pure code change. -->

## Checklist

- [ ] `pnpm format:check && pnpm audit --audit-level=high && pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass
- [ ] Tests cover the change, or the change is not testable
- [ ] A change of `src/db/schema.ts` comes with its migration in `drizzle/`
- [ ] The README, the docs and `.env.example` are updated if behaviour or settings changed
