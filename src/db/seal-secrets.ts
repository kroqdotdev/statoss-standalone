import type Database from "better-sqlite3";
import { SEALED_PREFIX, seal, sealedWithCurrent, unseal } from "@/lib/secrets";

/**
 * The columns that hold customers' secrets, sealed at rest (schema.ts).
 * Every sealedText column belongs here, or a new key would leave it sealed
 * with the old one; src/db/seal-secrets.test.ts reads the schema to check.
 */
export const SEALED: { table: string; column: string; where?: string }[] = [
  { table: "status_page", column: "embed_key" },
  { table: "monitor", column: "headers" },
  { table: "monitor", column: "body" },
  { table: "alert_destination", column: "target" },
  { table: "alert_destination", column: "secret" },
  { table: "subscriber", column: "secret" },
  {
    table: "subscriber",
    column: "email",
    where: "kind IN ('webhook', 'slack', 'discord', 'teams')",
  },
  { table: "sso_provider", column: "oidc_config" },
  { table: "sso_provider", column: "saml_config" },
  { table: "alert_source", column: "key" },
  { table: "contact_method", column: "target" },
  { table: "contact_method", column: "secret" },
  { table: "slack_workspace", column: "bot_token" },
];

const CHECK = "statoss";

function tableExists(sqlite: Database.Database, name: string): boolean {
  return Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name),
  );
}

/**
 * Opens the check value, or throws when SECRETS_KEY is not the key this
 * database was sealed with. Undefined before anything was sealed.
 */
function readCheck(sqlite: Database.Database): string | undefined {
  if (!tableExists(sqlite, "secrets_check")) return undefined;
  const row = sqlite
    .prepare("SELECT value FROM secrets_check WHERE id = 1")
    .get() as { value: string } | undefined;
  if (!row) return undefined;
  let opened: string | undefined;
  try {
    opened = unseal(row.value);
  } catch {
    // Handled below, with the message that says what to do.
  }
  if (opened !== CHECK)
    throw new Error(
      "SECRETS_KEY does not open this database's secrets. Set the key it was sealed with, or add that key to SECRETS_KEY_OLD.",
    );
  return row.value;
}

/** For a READ_ONLY server: throws when the key is not this database's. */
export function checkSecretsKey(sqlite: Database.Database): void {
  readCheck(sqlite);
}

/**
 * Checks the key, then seals what is not sealed under it. The first run
 * seals every value, since none was sealed yet, even one that only looks
 * sealed; after a new SECRETS_KEY every value is opened and sealed again,
 * so the old key can go; otherwise it seals what a direct write left
 * plain. Runs on the writer at every start. Returns how many it sealed.
 */
export function sealStoredSecrets(sqlite: Database.Database): number {
  let sealed = 0;
  sqlite.transaction(() => {
    const check = readCheck(sqlite);
    const rotating = check !== undefined && !sealedWithCurrent(check);
    for (const { table, column, where } of SEALED) {
      const conditions = [`${column} IS NOT NULL`];
      if (check && !rotating)
        conditions.push(`${column} NOT LIKE '${SEALED_PREFIX}%'`);
      if (where) conditions.push(where);
      const rows = sqlite
        .prepare(
          `SELECT rowid AS id, ${column} AS value FROM ${table} WHERE ${conditions.join(" AND ")}`,
        )
        .all() as { id: number; value: string }[];
      const update = sqlite.prepare(
        `UPDATE ${table} SET ${column} = ? WHERE rowid = ?`,
      );
      for (const row of rows) {
        update.run(seal(rotating ? unseal(row.value) : row.value), row.id);
        sealed++;
      }
    }
    if (!check || rotating)
      sqlite
        .prepare(
          "INSERT INTO secrets_check (id, value) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET value = excluded.value",
        )
        .run(seal(CHECK));
  })();
  return sealed;
}
