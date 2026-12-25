import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { PROJECT_URL } from "@/components/site/SiteFrame";

export const metadata: Metadata = {
  title: "Backup and upgrade",
  description:
    "What a StatOSS server keeps, backing up its SQLite database while it runs, restoring it, and moving to a new version.",
  alternates: { canonical: "/docs/backup" },
};

export default function BackupDoc() {
  return (
    <Doc
      title="Backup and upgrade"
      lede="Everything the server knows is in one directory. Copy it safely and it can be brought back anywhere."
      toc={[
        { id: "what", label: "What to keep" },
        { id: "backup", label: "Backing up" },
        { id: "restore", label: "Restoring" },
        { id: "upgrade", label: "Upgrading" },
        { id: "older", label: "From a YAML-configured StatOSS" },
      ]}
    >
      <section>
        <h2 id="what">What to keep</h2>
        <p>
          In the image, everything is under <code>/data</code>, a volume or a
          directory of the host:
        </p>
        <ul>
          <li>
            <code>statoss.db</code>, the SQLite database: teams, pages,
            monitors, check results, incidents, on-call, issues and the settings
            made in the dashboard. With it, its <code>-wal</code> file while the
            server runs.
          </li>
          <li>
            <code>secrets.json</code>, the secrets the server made on its first
            start. The key in it seals what teams store, such as monitor headers
            and alert destinations: without it a backup of the database cannot
            be read. Keep a copy apart from the backups, or set{" "}
            <code>SECRETS_KEY</code> and the others in the environment.
          </li>
          <li>
            <code>config.yaml</code>, when there is one, and your{" "}
            <code>.env</code>.
          </li>
        </ul>
        <p>
          Errors and logs are in ClickHouse, which is backed up on its own; see{" "}
          <Link href="/docs/clickhouse" className="link">
            ClickHouse
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 id="backup">Backing up</h2>
        <p>
          Copying the database file while the server writes to it can give a
          copy that does not open. SQLite makes a whole copy while it runs. With
          the data directory on the host and sqlite3 installed there:
        </p>
        <pre>
          <code>{`sqlite3 data/statoss.db ".backup 'backup.db'"`}</code>
        </pre>
        <p>Or inside the container, which has no sqlite3 of its own:</p>
        <pre>
          <code>{`docker compose exec statoss node -e "require('better-sqlite3')('/data/statoss.db').backup('/data/backup.db').then(() => console.log('done'))"`}</code>
        </pre>
        <p>
          Or stop the container, copy the directory and start it again. Either
          way, take the copy off the machine: to another server, object storage
          or a backup service. Litestream can stream the database to S3 as it
          changes, for a copy that is seconds old.
        </p>
      </section>

      <section>
        <h2 id="restore">Restoring</h2>
        <ol>
          <li>Stop the container.</li>
          <li>
            Put the copy at <code>/data/statoss.db</code>, remove any{" "}
            <code>statoss.db-wal</code> and <code>statoss.db-shm</code> beside
            it, and put back <code>secrets.json</code>.
          </li>
          <li>Start the container. Checks go on from where the copy was.</li>
        </ol>
      </section>

      <section>
        <h2 id="upgrade">Upgrading</h2>
        <p>Take a backup, then pull the new image and start it again:</p>
        <pre>
          <code>{`docker compose pull
docker compose up -d`}</code>
        </pre>
        <p>
          The database is brought up to date on the first start; the log says
          so. A migration never removes data, but a newer database is not read
          by an older version: to go back, restore the backup taken before. The
          release notes on GitHub say what changed. Probers run the same version
          as the server, or one release apart; upgrade them after it.
        </p>
      </section>

      <section>
        <h2 id="older">From a YAML-configured StatOSS</h2>
        <p>
          A StatOSS of 0.5 or older, set up by config.yaml alone, upgrades in
          place. On the first start the server makes a new database,{" "}
          <code>statoss.db</code>, reads the old <code>status.db</code> and
          leaves it as it was. It applies config.yaml and keeps watching it, and
          brings over the history, heartbeat tokens, page passwords and
          addresses of the pages the file names. Each page answers on its host
          as before, and so do <code>/status.json</code>,{" "}
          <code>/badge.svg</code>, <code>/heartbeat/&lt;token&gt;</code> and{" "}
          <code>/deploys</code>.
        </p>
        <p>
          The pages belong to an account, which runs the server. Give it an
          address and a password with <code>admin:</code> in config.yaml, or
          with <code>ADMIN_EMAIL</code> and <code>ADMIN_PASSWORD</code>. Without
          either, the server makes the account by itself with no password, and
          the log shows the command that gives it one:
        </p>
        <pre>
          <code>{`docker compose exec statoss admin reset-password admin@statoss.invalid
docker compose exec statoss admin change-email admin@statoss.invalid you@example.com`}</code>
        </pre>
        <p>
          The address is the first one in <code>ADMIN_EMAILS</code> when that is
          set. Then sign in at <code>/app</code>.{" "}
          <a href={`${PROJECT_URL}/blob/main/UPGRADING.md`} className="link">
            UPGRADING.md
          </a>{" "}
          has the details.
        </p>
      </section>
    </Doc>
  );
}
