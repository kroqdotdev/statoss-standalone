import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CopyButton } from "@/components/app/CopyButton";
import { LogRecipes } from "@/components/docs/LogRecipes";
import { getDrizzle } from "@/db";
import { dsnFor, ingestHost, liveKey, teamApp } from "@/lib/apps";
import { logRecipes } from "@/lib/log-recipes";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Send logs" };

/** An app's Logs tab: each way logs come in, with the app's key filled in. */
export default async function AppLogsPage(
  props: PageProps<"/app/apps/[appId]/logs">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a) notFound();
  if (errorsOff())
    return (
      <div className="max-w-[44rem]">
        <h2 className="display-sm text-[1.25rem] break-words">
          Send logs from {a.name}
        </h2>
        <ErrorsOff className="mt-6" />
      </div>
    );
  const key = liveKey(db, a.id);
  return (
    <div className="max-w-[44rem]">
      <h2 className="display-sm text-[1.25rem] break-words">
        Send logs from {a.name}
      </h2>
      {key ? (
        <>
          <p className="text-muted mt-1 text-[14px]">
            Each takes the key {key.label}, as{" "}
            <code className="font-mono text-[13px]">Authorization: Bearer</code>
            , <code className="font-mono text-[13px]">X-Statoss-Key</code> or
            the HTTP Basic password.{" "}
            <Link href="/docs/send-logs" className="link">
              Docs
            </Link>
          </p>
          <div className="mt-4 flex items-center gap-2">
            <code className="bg-bg-sunken min-w-0 flex-1 truncate rounded px-3 py-2 font-mono text-[13.5px]">
              {key.key}
            </code>
            <CopyButton text={key.key} name="Copy the key" />
          </div>
          <div className="mt-10">
            <LogRecipes
              recipes={logRecipes({
                key: key.key,
                dsn: dsnFor(a, key.key),
                host: ingestHost(),
              })}
            />
          </div>
        </>
      ) : (
        <p className="text-muted mt-4 text-[14.5px]">
          The app has no live key.{" "}
          <Link href={`/app/apps/${a.id}`} className="link">
            Add one on Overview
          </Link>
          .
        </p>
      )}
    </div>
  );
}
