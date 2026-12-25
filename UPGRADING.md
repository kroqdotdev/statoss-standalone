# Upgrading from 0.x to 1.0

StatOSS 0.5 and older was set up by `config.yaml` alone. Version 1.0 keeps pages, monitors and everything else in its database, and adds a dashboard with accounts. A 0.x installation upgrades in place, and `config.yaml` goes on working.

The image tag `latest` followed `main` in 0.x. It now follows releases, so a server on `latest` moves to 1.0 with its next pull. To stay on 0.x for now, use `ghcr.io/kroqdotdev/statoss-standalone:0.5`.

## Before you start

Stop the container and copy the data folder (`./data`, or the `statoss-data` volume). Nothing in the upgrade writes to the old database, but a copy costs nothing.

Then take the new `docker-compose.yml`. The 0.x one passes only `SMTP_PASS` from `.env` to the container, so `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `APP_URL` and a `${NAME}` in `config.yaml` that the old file did not list would never reach it. The new one passes on all of `.env` and keeps everything in `./data`, as before:

```sh
curl -O https://raw.githubusercontent.com/kroqdotdev/statoss-standalone/main/docker-compose.yml
```

With `docker run`, give each variable with `-e`, or the whole file with `--env-file .env`.

## The first start

Pull the new image and start it as before, with the same `/data` mounted:

```sh
docker compose pull
docker compose up -d
docker compose logs -f statoss
```

On the first start the server:

- makes a new database, `/data/statoss.db`. The old one, `/data/status.db`, is read and left as it was. Another file can be named with `LEGACY_DB_PATH`. If your compose file sets `DB_PATH` to the old file, the new database goes next to it and the log says so.
- applies `config.yaml` (`/data/config.yaml` in the image, or `CONFIG_PATH`), and the incident files in `incidents/` next to it. It goes on watching both and applies a change without a restart. A file with a mistake is reported in the log with its line and changes nothing.
- brings over, once, the history of the old database for every page and monitor `config.yaml` still names: every check, the hourly totals, the state each monitor was in, outages, component states and deploy markers. The log says how many. Checks are kept for 90 days, as in 0.x, unless `RETENTION_DAYS` or another setting says otherwise.
- keeps heartbeat tokens, page passwords and embed keys. Jobs go on pinging `https://<host>/heartbeat/<token>`, and each page goes on answering on its `host`, with `status.json`, the badges, the feeds, `/deploys` with `DEPLOY_TOKEN`, and the rest next to it.
- makes its secrets and keeps them in `/data/secrets.json`. Keep a copy of that file with your backups: without it the passwords and tokens in the database cannot be read.

What `config.yaml` makes stays in step with the file. A page taken out of the file is closed to visitors and its monitors archived; nothing is deleted. Pages made in the dashboard are left alone.

## Signing in for the first time

The pages of the file belong to an account. Give it an address and a password in one of these ways, before or after the first start:

- In `config.yaml`:

  ```yaml
  admin:
    email: you@example.com
    password: ${ADMIN_PASSWORD}
  ```

  `passwordHash`, printed by `admin hash-password`, keeps the password itself out of the file.

- Or with `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the environment. The password needs at least 10 characters.

Without either, the server makes the account by itself, as the first address in `ADMIN_EMAILS` or `admin@statoss.invalid`, with no password, and the log shows the command that gives it one:

```sh
docker compose exec statoss admin reset-password admin@statoss.invalid
docker compose exec statoss admin change-email admin@statoss.invalid you@example.com
```

That account is the server's administrator. Sign in at `/app`.

While `config.yaml` has a mistake, or `ADMIN_EMAIL` is set but its account could not be made, nobody can make the first account in the browser. The log says what to fix.

## Setting APP_URL

`APP_URL` is where people reach the dashboard. Links in emails and alerts start with it, and sign-in works only there. Give it a name of its own, such as `https://statoss.example.com`, pointed at the same server and passed on by your reverse proxy like the pages' names. Until it is set, the dashboard answers on `localhost`, the server's IP address and any name that is not a page's.

Without `APP_URL`, the server learns its address from the next sign-in of that first account in a browser, and keeps it under Server. Until then it sends no password reset or verification email, since the link would have to trust the request's Host header; the log says so. Give the account its password with `admin:` or the admin command above, not with a reset email.

```sh
APP_URL=https://statoss.example.com
```

## What is different

- **BASE_PATH is gone.** The app is served at the root of a name. A page that lived under a path needs a name of its own, or `/s/<address>` on the dashboard's name.
- **Incident updates and maintenance notices go to a page's subscribers**, by email, Slack, Discord, Teams or webhook, instead of to the alert destinations. Visitors subscribe on the page. `alerts.updates` is no longer read, and the log says so when it is `true`.
- **Vendor changes** go to a page's email and chat destinations. `alerts.vendors: false` is no longer read.
- **A component's `description`** is not shown.
- **A page's `url`** is not used unless it is on the page's own host: links go to the page's host, or to `APP_URL` for a page without one.
- **The mail server** in `alerts.smtp` is still used, with `SMTP_PASS` from the environment. Without one, no email is sent, and the log says so when alerts go to an email address.
- **`checkIntervalSeconds` and `retentionDays`** at the top of the file are read as settings. New settings go under `settings:`; `.env.example` lists them all.
- **The database file** is `/data/statoss.db`, not `/data/status.db`.

The log names every key of the file that this version does not use. [config.example.yaml](config.example.yaml) shows every key 1.0 reads.

## status.json

`status.json` has a new shape. A script that reads it needs these changes:

| 0.x                                          | 1.0                                                                                            |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `site`: `name`, `url`, `status`, `updatedAt` | `page`, with the same four and `lastCheckedAt` and `stale` for the page as a whole             |
| `budget`                                     | not there                                                                                      |
| `components`                                 | in `monitors`, with `type: "component"`; one that follows a vendor has `vendor: { name, url }` |
| `monitors[].stale`                           | `monitors[].late`                                                                              |
| `monitors[].expiresAt`                       | not there                                                                                      |
| `deploys`                                    | not there                                                                                      |
| `incidents[].monitors`: names                | a list of `{ id, name, impact }`                                                               |
| `incidents[].states`                         | not there: each entry of `monitors` has its `impact`                                           |
| `incidents[].updates[]`                      | each with an `id` as well                                                                      |

New on each monitor: `id`, `stated` (what an open incident or maintenance says about it), and `downFrom` (the regions it is down from, while it is up in others). `checkpoints` is still there, the same list as `monitors`.

## Going back

1. Stop the container.
2. Set the image to `ghcr.io/kroqdotdev/statoss-standalone:0.5.1`.
3. Put `config.yaml` back as 0.x read it, if you changed it: 0.x reads pages under `sites:` only, and passes over keys it does not know.
4. Start it.

0.x reads `/data/status.db`, which 1.0 never wrote to. It has the history up to the upgrade; the checks made since are only in `statoss.db`, which 0.x does not read. Leave `statoss.db` and `secrets.json` where they are to try 1.0 again later; the history is not brought over a second time.
