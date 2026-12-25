# StatOSS prober

A prober is another place for your StatOSS server to check from. It is one
small Node script with no dependencies: it asks the server for checks, runs
them, and posts back what it saw. Nothing connects to it, so it works behind
a firewall or NAT.

Every prober that polls takes turns checking every monitor, and a failure one
of them sees is checked again by another prober in its region before it
counts. With probers in several regions, a page can say "down from North
America" while Europe gets through.

Each prober needs two things:

- `STATOSS_URL`: your server's address, such as `https://status.example.com`.
- `PROBER_SECRET`: the server's prober secret. The Probers screen in the
  dashboard shows it, with ready-to-copy commands holding both values.

And says who it is:

| Variable                 | What it does                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `PROBER_NAME`            | What its checks are filed under. On Fly.io it defaults to the region code, such as `ams`.                              |
| `PROBER_REGION`          | The region it is in: `Europe`, `North America`, or any name of your own, such as `Office`. Unset: the server's region. |
| `PROBER_LABEL`           | What visitors see it called, such as `Frankfurt, Germany`. Unset: its name, or on Fly.io the region's city.            |
| `PROBER_CONCURRENCY`     | How many checks it runs at once. 16 unless set.                                                                        |
| `ALLOW_PRIVATE_TARGETS`  | `1` allows checks of private addresses (10.x, 192.168.x, localhost), `0` refuses them. Unset: as the server says.      |
| `ALLOW_METADATA_TARGETS` | `1` allows checks of a cloud's metadata address (169.254.169.254). Refused unless set.                                 |

With `ALLOW_PRIVATE_TARGETS` unset, the prober follows its server, which
allows private addresses while its sign-up is by invite and refuses them
while it is open. Until the server has answered once, they are refused.

The region and label can be changed later on the Probers screen. The
server's `LOCATION_LABELS` and `LOCATION_REGIONS` win over what the prober
and the screen say.

## With Docker

```sh
docker run -d --name statoss-prober --restart unless-stopped \
  -e STATOSS_URL=https://status.example.com \
  -e PROBER_SECRET=your-secret \
  -e PROBER_NAME=office \
  -e PROBER_REGION=Office \
  ghcr.io/kroqdotdev/statoss-prober:latest
```

Or with Compose: [docker-compose.yml](docker-compose.yml) in this folder.

## On Fly.io

Fly.io runs small machines in many regions, and a prober fits in the
smallest one (shared-cpu-1x, 256 MB). Fly.io's
[pricing page](https://fly.io/docs/about/pricing/) has what one costs. A
machine there is filed under its region code, and the server knows each
code's region and city, so nothing else needs setting.

From the dashboard: set `FLY_API_TOKEN` on your server to a token made with
`fly tokens create org`, restart it, and the Probers screen can start a
prober in a Fly.io region and stop it again. It starts and stops machines
only when you click, and only touches machines it started itself.

By hand, with [flyctl](https://fly.io/docs/flyctl/):

```sh
fly apps create my-statoss-probers
fly machine run ghcr.io/kroqdotdev/statoss-prober:latest \
  --app my-statoss-probers --region ams \
  --vm-size shared-cpu-1x --vm-memory 256 --restart always \
  --env STATOSS_URL=https://status.example.com \
  --env PROBER_SECRET=your-secret
```

Or deploy [fly.toml](fly.toml) from this folder and add regions with
`fly scale count 1 --region <code>`.

## On any box

With Node 22 or newer:

```sh
git clone --depth 1 https://github.com/kroqdotdev/statoss-standalone
cd statoss-standalone/prober
STATOSS_URL=https://status.example.com PROBER_SECRET=your-secret \
  PROBER_NAME=office PROBER_REGION=Office node prober.mjs
```

To keep it running, [statoss-prober.service](statoss-prober.service) is a
systemd unit for it. Ping checks need the system's `ping` command; every
other check needs Node alone.

## Building the image

```sh
docker build -t statoss-prober prober
```
