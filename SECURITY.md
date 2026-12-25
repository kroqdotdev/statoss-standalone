# Security policy

## Supported versions

Only the newest release receives security fixes.

## Report a vulnerability

Do not open a public issue for a security problem.

Use GitHub's private vulnerability reporting on this repository: open the **Security** tab and choose **Report a vulnerability**. Describe what you found, how to reproduce it, and what an attacker could do with it.

You will get a first reply within 7 days. When a fix is ready, it goes out in a release and is noted in the changelog. You are credited in the changelog unless you ask not to be.

## What to look at

- A status page is public unless it is given a password, a network or single sign-on. It shows monitor names, response times and the reason for each failed check. It never shows the checked addresses, settings or raw error messages.
- The server picks a page by the `Host` header and answers 404 for names no page has.
- One team must never see another team's data. `src/app/team-isolation.test.ts` holds the routes to it.
- While sign-up is by invitation, checks and alert webhooks may reach private addresses, so your own network can be monitored. Anyone with an account can use that to look around in it: set `ALLOW_PRIVATE_TARGETS=0` if you do not trust everyone who has one. While sign-up is open, private addresses are refused unless `ALLOW_PRIVATE_TARGETS=1`. The addresses where a cloud serves a machine's credentials are refused unless `ALLOW_METADATA_TARGETS=1`.
- Passwords, tokens and headers people store are sealed with `SECRETS_KEY`, which is in `secrets.json` next to the database unless it is set. Whoever can read the `data` folder can read everything.
- `/api/prober/` takes only requests with `PROBER_SECRET`. A prober sees the addresses and headers of the monitors it checks.
- The intake takes events from anyone who has an app's key. Keys used in browsers are public, and can be limited to websites and to a number of events a minute.
