import type Database from "better-sqlite3";
import type { Db } from "@/db";
import { applyConfig } from "../config-file";
import { checkConfig } from "../config-file/schema";
import { expandEnv, readYaml } from "../config-file/source";
import type { ImportResult } from "./convert.mts";

/**
 * Writes what the Uptime Kuma importer made into the database, as pages of
 * the dashboard. It goes through the same configuration the importer
 * prints, so both ways give the same pages.
 */
export async function applyKuma(
  open: { db: Db; sqlite: Database.Database },
  result: Pick<ImportResult, "yaml" | "secrets">,
  warn: (message: string) => void,
  now = Date.now(),
): Promise<{ pages: string[]; monitors: number }> {
  const env = Object.fromEntries(result.secrets.map((s) => [s.name, s.value]));
  const { config } = checkConfig(
    readYaml(expandEnv(result.yaml, env), "the import"),
  );
  const { pages } = await applyConfig(open, config, { once: true, now, warn });
  if (result.secrets.length > 0)
    warn(
      "the secrets went into the database too; the dashboard shows the address each heartbeat calls",
    );
  const smtp = config.alerts?.smtp;
  if (smtp)
    warn(
      `Kuma sent mail through ${smtp.host}. The mail server is not kept in the database: set SMTP_HOST=${smtp.host}, SMTP_PORT=${smtp.port}, SMTP_USER, SMTP_PASS and MAIL_FROM for the server.`,
    );
  return {
    pages: pages.map((p) => p.page.name),
    monitors: pages.reduce((sum, p) => sum + p.monitorIds.size, 0),
  };
}
