import { AddKeyForm, KeyRow } from "@/components/app/AppForms";
import { SheetSection } from "@/components/app/Sheet";
import { getDrizzle } from "@/db";
import type { App } from "@/db/schema";
import { appKeys, dsnFor } from "@/lib/apps";
import { protectionSummary } from "@/lib/dsn-protection";

/**
 * An app's keys on a sheet: each a DSN with where it works and how much
 * it may send, revoked ones struck out, and under the sheet, for owners
 * and admins, a new one.
 */
export function AppKeys({
  app,
  manager,
  className = "",
}: {
  app: App;
  /** Owners and admins add and revoke; the others read and copy. */
  manager: boolean;
  className?: string;
}) {
  const keys = appKeys(getDrizzle(), app.id);
  return (
    <div className={className}>
      <SheetSection
        title="Keys"
        note="Each key is a DSN. A revoked key's events are refused."
      >
        <ul className="sheet-list">
          {keys.map((k) => (
            <KeyRow
              key={k.key}
              appId={app.id}
              keyValue={k.key}
              dsn={dsnFor(app, k.key)}
              label={k.label}
              revoked={k.revokedAt !== null}
              manager={manager}
              protection={protectionSummary(k.allowedOrigins, k.ratePerMinute)}
            />
          ))}
        </ul>
      </SheetSection>
      {manager && (
        <div className="mt-4">
          <AddKeyForm appId={app.id} />
        </div>
      )}
    </div>
  );
}
