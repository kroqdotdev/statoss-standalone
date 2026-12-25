# Error tracking and logs

`COMPOSE_PROFILES=errors` with a `CLICKHOUSE_PASSWORD` in `.env` starts ClickHouse and the intake on the same server as StatOSS; see the README at the root of the repository. This page is for other setups.

## A ClickHouse of your own, or on another server

Set these in `.env`:

```
CLICKHOUSE_URL=http://10.0.0.5:8123
CLICKHOUSE_USER=statoss
CLICKHOUSE_PASSWORD=...
```

Then start the app and the intake without the bundled ClickHouse:

```sh
docker compose --profile errors up -d --no-deps intake statoss
```

The intake makes the database `errors` and its tables at every start, so the user has to be allowed to create them. StatOSS and the intake need ClickHouse 26.3 or newer. Keep port 8123 closed to the internet.

## An intake that may only write

The intake is the part that takes requests from outside. It can sign in as a user of its own that cannot read events or logs. Start it once as the user that makes the tables, then create this user in ClickHouse and give the intake `CLICKHOUSE_USER=intake`, its password and `MAKE_TABLES=0` (in a `docker-compose.override.yml`):

```sql
CREATE USER intake IDENTIFIED BY 'a password of its own';
GRANT INSERT ON errors.events TO intake;
GRANT INSERT ON errors.feedback TO intake;
GRANT INSERT ON errors.check_ins TO intake;
GRANT INSERT ON errors.outcomes TO intake;
GRANT INSERT ON errors.logs TO intake;
GRANT SELECT ON errors.app_keys TO intake;
GRANT SELECT ON errors.app_keys_snapshots TO intake;
GRANT SELECT ON errors.outcomes TO intake;
GRANT SELECT ON errors.source_files TO intake;
```

With `MAKE_TABLES=0`, run a new release's `intake/schema.sql` yourself after an upgrade. Every statement in it can run again.

## Backups

Issues, apps and keys are in StatOSS's own SQLite database. ClickHouse holds the events and the log lines. The compose file lets ClickHouse write backups to its own volume:

```
docker compose exec clickhouse clickhouse-client -q "BACKUP DATABASE errors TO File('errors-2027-01-01')"
docker compose cp clickhouse:/var/lib/clickhouse/backups/errors-2027-01-01 .
```

`RESTORE DATABASE errors FROM File('...')` brings one back. ClickHouse can also write backups to S3; see its documentation.
