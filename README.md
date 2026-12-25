# StatOSS

[![CI](https://github.com/kroqdotdev/statoss-standalone/actions/workflows/ci.yml/badge.svg)](https://github.com/kroqdotdev/statoss-standalone/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

Uptime monitoring, status pages, on-call, and error tracking and logs, in one container with a SQLite file. It checks your URLs, ports, DNS records, certificates, domains and scheduled jobs, from this server and from probers you run in other places, and serves a public status page for each product. It is MIT licensed, and you run it yourself.

![A status page](.github/screenshot.png)

![The dashboard](.github/dashboard.png)

## Quick start

With Docker:

```sh
docker run -d --name statoss --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v statoss-data:/data \
  ghcr.io/kroqdotdev/statoss-standalone:latest
```

Or with Docker Compose 2.24 or newer, using the compose file of this repository:

```sh
mkdir statoss && cd statoss
curl -O https://raw.githubusercontent.com/kroqdotdev/statoss-standalone/main/docker-compose.yml
docker compose up -d
```

Open <http://localhost:3000> and make the first account. That account is the administrator of the server. Nothing else has to be set: the database and the server's secrets are made in `/data` on the first start (`./data` with Compose), and the server learns its address from that first sign-up. Set `APP_URL` when people reach it by another name; until the address is known, no password reset or verification email is sent.

The image is `ghcr.io/kroqdotdev/statoss-standalone` for linux/amd64 and linux/arm64. `latest` is the newest release, and each release is also tagged by version, such as `1.0.0`, `1.0` and `1`. The container runs as user ID 1000 and listens on port 3000.

## Have a coding agent set it up

Paste this into Claude Code, Codex, Cursor or another coding agent. It checks your machine, asks what it needs to know, and sets up StatOSS with a first status page.

```text
Set up StatOSS for me, the open source, self-hosted uptime monitor with status pages, by following https://statoss.com/install.md.

Read the whole page word for word, to its last line "End of the guide.", with curl if your fetch tool summarizes or cuts it. Stop and tell me if it does not load or that line is missing. Before you change anything, ask me what you need to know and cannot find out yourself.
```

## What is in it

- **Monitors.** HTTP (any method, headers, body, expected status, a keyword that must be there or must not), TCP, DNS, ping, certificate expiry, domain expiry, heartbeats for scheduled jobs, and components with a state you set. A slow threshold makes slow a state of its own.
- **Status pages.** Any number per team, at `/s/<address>`, on `<address>.<ROOT_DOMAIN>` or on a domain of their own. Response-time bars with a mark for every failed check, the reason for each failure, incidents with updates and post-mortems, maintenance that can repeat, an error budget, vendors' status, and the region a monitor is down from. A page can be closed with a password, to a network, or to a list of people who sign in.
- **Next to every page.** `status.json`, badges, RSS and Atom feeds, a maintenance calendar, an embeddable widget, `llms.txt` and an MCP endpoint.
- **Subscribers.** Visitors get incident updates and maintenance notices by email, Slack, Discord, Microsoft Teams or webhook.
- **Alerts.** Email, Slack, Discord, PagerDuty, Opsgenie, ntfy, Telegram, Pushover, Microsoft Teams and signed webhooks, per page.
- **On-call.** Schedules, escalation policies, and alert sources that take PagerDuty's and Opsgenie's formats from other tools.
- **Errors and logs.** Sentry's SDKs, `@statoss/sdk`, OpenTelemetry and log drains send to StatOSS, with ClickHouse behind it. Off until you turn it on.
- **Accounts and teams.** Email and password, two-factor codes, Google, GitHub and single sign-on, with roles and invitations.
- **For programs.** A REST API, an MCP server, a command line tool (`cli/`) and SDKs for JavaScript (`sdk/`), Python (`sdk-python/`) and Rust (`sdk-rust/`).
- **Probers.** Checks from other networks and regions, by a small script you run anywhere. See [Running your own probers](#running-your-own-probers).

The docs are part of the app, at `/docs` on your server.

## Compared with Uptime Kuma and Gatus

Uptime Kuma and Gatus were checked on 25 December 2026, at Uptime Kuma 2.5.13 and Gatus 5.38.0. Both move fast, so read their docs too.

|               | StatOSS                                                                                                                                                         | Uptime Kuma                                                                                  | Gatus                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Configuration | A dashboard with accounts and teams, an API, or a YAML file                                                                                                     | A web interface with one admin account                                                       | One YAML file                                                                                |
| Monitor types | HTTP, TCP, DNS, ping, certificate, domain, heartbeat                                                                                                            | About 30, among them Docker, databases, MQTT, gRPC and a real browser                        | HTTP, TCP, UDP, SCTP, ping, DNS, SSH, TLS, WebSocket, gRPC, domain expiry and pushed results |
| Check from    | This server and any number of probers in other places                                                                                                           | The server                                                                                   | The server                                                                                   |
| Status page   | Response-time bars with a mark for every failed check, failures with their reason, incidents with post-mortems, repeating maintenance, an error budget, vendors | Heartbeat bars and 24-hour uptime per monitor, incidents and their history, maintenance, RSS | Results and uptime per endpoint, badges, announcements                                       |
| Alerts        | Email, Slack, Discord, PagerDuty, Opsgenie, ntfy, Telegram, Pushover, Microsoft Teams and signed webhooks, and on-call schedules                                | More than 100 providers                                                                      | More than 40 providers                                                                       |
| Storage       | One SQLite file, and ClickHouse for errors and logs                                                                                                             | SQLite, or MariaDB on version 2                                                              | Memory, SQLite or PostgreSQL                                                                 |
| Licence       | MIT                                                                                                                                                             | MIT                                                                                          | Apache 2.0                                                                                   |

Pick Uptime Kuma for one of its monitor types or its many notification services. Pick Gatus for SSH, UDP or WebSocket checks, conditions on JSON fields, or a single file and nothing else. Pick StatOSS when the public page is the point, when checks should come from more than one place, or when you want status pages, on-call and error tracking in one place. [Importing from Uptime Kuma](#importing-from-uptime-kuma) is one command.

## Customizing

A server setting comes from the first of these that has one:

1. **The environment.** `.env.example` lists every variable StatOSS reads, with what it does. With Compose, put them in `.env` next to `docker-compose.yml` and run `docker compose up -d`.
2. **`config.yaml`**, under `settings:`. The file is read from `/data/config.yaml` in the image (`CONFIG_PATH` moves it), and applied again whenever it changes.
3. **The dashboard**, on the Server screen (`/app/server`), which the administrator sees. It shows where each value comes from, and changes those the environment and the file leave open.
4. The default.

Secrets, such as the SMTP password and OAuth keys, are read from the environment only.

`config.yaml` can also describe pages, monitors, alert destinations, maintenance and the admin account, and a folder of incident files next to it (`incidents/`, or `INCIDENTS_DIR`) can hold incidents written as Markdown or YAML. What the file makes stays in step with the file; anything else is made in the dashboard. [config.example.yaml](config.example.yaml) has every key with a comment, and [incidents.example/](incidents.example) has incident files to copy. See `/docs/settings` on your server.

Each status page has its logo, favicon, accent colour, theme, footer links and custom CSS under the page's settings in the dashboard, or in `config.yaml` (`customCss`, `footerLinks`). The setting `POWERED_BY=false` removes the StatOSS link from every page.

## Running your own probers

A prober is another place your monitors are checked from. It is one small Node script with no dependencies: it asks your server for checks over HTTPS, runs them, and posts back what it saw. It only connects outwards and opens no port, so it works behind a firewall or NAT.

Every prober takes turns checking every monitor in its region, and a failure one prober sees is checked again by another in the same region before it counts. With probers in several regions, a page can say a monitor is down from one region while the others get through. A region is any name: `Europe`, `North America`, or one of your own, such as `Office`.

A prober needs two values, which the Probers screen in the dashboard shows with commands ready to copy:

- `STATOSS_URL`, your server's address, such as `https://status.example.com`.
- `PROBER_SECRET`, the server's prober secret.

`PROBER_NAME`, `PROBER_REGION` and `PROBER_LABEL` say what it is called, its region, and what visitors see. [prober/README.md](prober/README.md) lists every variable.

With Docker:

```sh
docker run -d --name statoss-prober --restart unless-stopped \
  -e STATOSS_URL=https://status.example.com \
  -e PROBER_SECRET=your-secret \
  -e PROBER_NAME=office \
  -e PROBER_REGION=Office \
  ghcr.io/kroqdotdev/statoss-prober:latest
```

Or with Compose: put the values in a `.env` next to [prober/docker-compose.yml](prober/docker-compose.yml) and run `docker compose up -d`.

With Node 22 or newer, on any box:

```sh
git clone --depth 1 https://github.com/kroqdotdev/statoss-standalone
cd statoss-standalone/prober
STATOSS_URL=https://status.example.com PROBER_SECRET=your-secret \
  PROBER_NAME=office PROBER_REGION=Office node prober.mjs
```

[prober/statoss-prober.service](prober/statoss-prober.service) runs it under systemd.

### On Fly.io

Fly.io is the easy way to get checks from many places. It runs small machines in regions on several continents, and a prober fits in the smallest one, shared-cpu-1x with 256 MB. A machine there is named after its region code, such as `ams` or `iad`, and the server knows each code's region and city, so nothing else needs setting.

From the dashboard:

1. Make a token with `fly tokens create org`.
2. Set `FLY_API_TOKEN` to it on your server and restart it. `FLY_ORG` (`personal` unless set) and `FLY_PROBER_APP` choose the organization and app the machines run in; the app is made when it is not there.
3. On the Probers screen, pick a region and start a prober. Stopping it there destroys its machine. The server only touches machines it started.

By hand, with [flyctl](https://fly.io/docs/flyctl/):

```sh
fly apps create my-statoss-probers
fly machine run ghcr.io/kroqdotdev/statoss-prober:latest \
  --app my-statoss-probers --region ams \
  --vm-size shared-cpu-1x --vm-memory 256 --restart always \
  --env STATOSS_URL=https://status.example.com \
  --env PROBER_SECRET=your-secret
```

Run the second command again with another `--region` for each place. App names are shared by everyone on Fly.io, so pick one of your own. Or deploy [prober/fly.toml](prober/fly.toml) and add places with `fly scale count 1 --region <code>`.

Cost: Fly.io's [pricing page](https://fly.io/docs/about/pricing/) lists a started shared-cpu-1x machine with 256 MB at $2.19 a month, billed by the second, with prices that vary by region, and outbound data from $0.02 per GB. Read it before you start machines; those figures are as of 25 December 2026.

## Errors and logs

Error tracking and logs need ClickHouse. With Compose, set these in `.env` and run `docker compose up -d`:

```sh
COMPOSE_PROFILES=errors
CLICKHOUSE_PASSWORD=a-long-password
```

That starts ClickHouse and the intake, which takes events from SDKs and writes them to ClickHouse. Apps send to the server's own address, which passes them on. For a ClickHouse of your own, or an intake that may only write, see [deploy/errors/README.md](deploy/errors/README.md). Without `CLICKHOUSE_URL`, the error and log screens say how to turn them on.

## HTTPS and custom domains

The `proxy` profile runs Caddy in front of StatOSS, with certificates from Let's Encrypt. Point a DNS name at the server and set in `.env`:

```sh
COMPOSE_PROFILES=proxy
APP_URL=https://status.example.com
ACME_EMAIL=you@example.com
```

`COMPOSE_PROFILES=errors,proxy` runs both. Caddy gets a certificate for `APP_URL` at the start, and one for any other name the first time it is visited, once StatOSS has said that a status page has that name: a page's own domain, or `<address>.<ROOT_DOMAIN>` with `ROOT_DOMAIN` set and `*.<ROOT_DOMAIN>` pointed at the server. A page's domain is set under the page's settings in the dashboard and is live once saved. See `/docs/domains` on your server.

Behind another proxy, pass the `Host` header on, and leave Caddy out. The visitor's address in `X-Forwarded-For` is believed when `APP_URL` starts with `https://`, or with `TRUST_PROXY=1`; pages open to a network and the audit log depend on it. Keep port 3000 closed to the network then (`STATOSS_LISTEN` is `127.0.0.1:3000`), or visitors can go around the proxy and write that header themselves.

## Mail

Without a mail server StatOSS sends no email: addresses are not confirmed, an invitation is a link to copy, and an address in `ADMIN_EMAILS` gets its account only with `admin create`. To send mail, set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM`. Port 465 uses TLS from the start, other ports STARTTLS. `.env.example` has the rest, such as a second account for mail to subscribers.

## Upgrading from 0.x

A 0.5 or older installation upgrades in place: the pages, monitors and history of its `config.yaml` and database come over on the first start, and the old database is left as it was. Read [UPGRADING.md](UPGRADING.md) first.

## Importing from Uptime Kuma

`import-kuma` reads the SQLite database of Uptime Kuma 1.23 or 2.x, or a Kuma 1 JSON backup. With `--apply` it makes the pages and monitors in the database. Stop StatOSS, mount Kuma's data folder read-only into a container of its image, and start StatOSS again:

```sh
docker compose stop statoss
docker compose run --rm -v uptime-kuma:/kuma:ro statoss import-kuma --apply /kuma
docker compose start statoss
```

Kuma keeps `kuma.db` in its data folder, `/app/data` in its container, often on a volume called `uptime-kuma`; for a folder on the host, use `-v /path/to/kuma/data:/kuma:ro`.

Without `--apply` it prints a `config.yaml` instead, and `--env` prints the secrets that file refers to, for `.env`. It says on the terminal what came across and what did not. The dashboard imports from UptimeRobot, Better Stack, Statuspage and CSV files; see `/docs/import` on your server.

## Backup

Everything is in the data folder: `statoss.db`, `secrets.json`, and `config.yaml` when there is one. Keep a copy of `secrets.json`: without it the passwords and tokens in the database cannot be read. To back up the database while it runs:

```sh
docker compose exec statoss node -e "require('better-sqlite3')('/data/statoss.db').backup('/data/backup.db').then(() => console.log('done'))"
```

Or `sqlite3 data/statoss.db ".backup 'backup.db'"` on the host. ClickHouse is backed up on its own. See `/docs/backup` on your server.

To upgrade: take a backup, then `docker compose pull` and `docker compose up -d`. The database is brought up to date on the first start.

## Admin commands

For when the dashboard is out of reach, the image has `admin`:

```sh
docker compose exec statoss admin list
```

| Command                                | What it does                            |
| -------------------------------------- | --------------------------------------- |
| `admin list`                           | the accounts, and which are admins      |
| `admin create <email>`                 | make an account, and print its password |
| `admin reset-password <email>`         | set a new password, and print it        |
| `admin make-admin <email>`             | make an account an admin of this server |
| `admin invite <email> [admin\|member]` | print a link that joins the first team  |
| `admin change-email <email> <new>`     | give an account another address         |
| `admin hash-password`                  | print a hash for `admin.passwordHash`   |

`--stdin` reads the password from standard input, and `--two-factor-off` with `reset-password` turns off the authenticator app too. From a clone it is `pnpm admin`.

## Development

With Node 22 or newer and pnpm:

```sh
pnpm install
pnpm dev
```

Open <http://localhost:3000>. The database is made in `./data`, and settings go in `.env.local`.

| Command             | What it does                              |
| ------------------- | ----------------------------------------- |
| `pnpm test`         | the unit tests                            |
| `pnpm lint`         | ESLint                                    |
| `pnpm format:check` | fails if a file is not formatted          |
| `pnpm typecheck`    | the types                                 |
| `pnpm build`        | the production server                     |
| `pnpm e2e`          | the browser journeys, after `pnpm build`  |
| `pnpm db:generate`  | a migration, after a change to the schema |

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to set up the project and send a change. Please follow the [code of conduct](CODE_OF_CONDUCT.md). To report a security problem, follow [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
