import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { WaitForFirstError } from "@/components/app/AppForms";
import { AppKeys } from "@/components/app/apps/AppKeys";
import { SetupChecklist } from "@/components/app/apps/SetupChecklist";
import { CopyButton } from "@/components/app/CopyButton";
import { PlatformMark } from "@/components/app/PlatformMark";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { setupProgress } from "@/lib/app-dashboard";
import { dsnFor, liveKey, platformOf, PLATFORMS, teamApp } from "@/lib/apps";
import { projectPath } from "@/lib/scope";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Set up the app" };

/** A test error in the platform's own words. */
const TEST_ERROR: Record<string, string> = {
  python: 'raise Exception("StatOSS test error")',
  go: 'sentry.CaptureException(errors.New("StatOSS test error"))',
  php: "throw new Exception('StatOSS test error');",
  ruby: 'raise "StatOSS test error"',
  rust: 'statoss::capture_error(&std::io::Error::other("StatOSS test error")).send();',
};

/**
 * An app's setup: the snippet and the wait for its first error, its keys,
 * and the steps after the first error (a release named, source maps).
 */
export default async function AppSetupPage(
  props: PageProps<"/app/apps/[appId]/setup">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a) notFound();
  const key = liveKey(db, a.id);
  const dsn = key ? dsnFor(a, key.key) : "";
  const platform = platformOf(a.platform) ?? PLATFORMS[0];
  const snippet = platform.snippet.replaceAll("DSN", dsn);
  const test =
    TEST_ERROR[platform.id] ?? 'throw new Error("StatOSS test error");';
  const received = a.firstEventAt !== null;
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  if (errorsOff())
    return (
      <div className="max-w-[44rem]">
        <h2 className="display-sm text-[1.25rem]">Set up {a.name}</h2>
        <ErrorsOff className="mt-6" />
      </div>
    );
  return (
    <div className="max-w-[44rem]">
      <h2 className="display-sm text-[1.25rem]">Set up {a.name}</h2>
      <p className="text-muted mt-1 text-[14px]">
        <PlatformMark platform={platform.id} className="mr-1.5" />
        {platform.name}, with {platform.sdk}.{" "}
        <Link href={`/app/apps/${a.id}/settings`} className="link">
          Change the platform
        </Link>
      </p>

      <ol className="mt-6 space-y-7">
        <li>
          <h3 className="text-[16px] font-medium">1. Install</h3>
          <div className="mt-2 flex items-center gap-2">
            <code className="bg-bg-sunken min-w-0 flex-1 truncate rounded px-3 py-2 font-mono text-[13.5px]">
              {platform.install}
            </code>
            <CopyButton text={platform.install} />
          </div>
        </li>
        <li>
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-[16px] font-medium">
              2. Start it with the DSN
            </h3>
            <CopyButton text={snippet} />
          </div>
          <pre className="bg-bg-sunken mt-2 overflow-x-auto rounded px-4 py-3 font-mono text-[13px] leading-relaxed">
            {snippet}
          </pre>
        </li>
        <li>
          <h3 className="text-[16px] font-medium">3. Send a test error</h3>
          <pre className="bg-bg-sunken mt-2 overflow-x-auto rounded px-4 py-3 font-mono text-[13px]">
            {test}
          </pre>
        </li>
      </ol>

      <section
        aria-live="polite"
        className={`sheet mt-8 px-4 py-4 lg:px-5 ${received ? "border-up bg-up-tint" : ""}`}
      >
        {received ? (
          <p className="text-[15px]">
            <span className="font-medium">Error received</span>{" "}
            <LocalTime ts={a.firstEventAt!} style="when" now={now} />.{" "}
            <Link
              href={
                a.projectId
                  ? `${projectPath(a.projectId, "issues")}?apps=${a.id}`
                  : `/app/issues?apps=${a.id}`
              }
              className="link"
            >
              Open Issues
            </Link>
          </p>
        ) : (
          <p className="flex items-center gap-3 text-[15px]">
            <span
              aria-hidden="true"
              className="bg-brand inline-block size-2.5 animate-pulse rounded-full"
            />
            <span>
              <span className="font-medium">Waiting for the first error.</span>{" "}
              <Link href={`/app/apps/${a.id}/sample`} className="link">
                View a sample error
              </Link>
            </span>
          </p>
        )}
      </section>

      <AppKeys app={a} manager={canManage(team)} className="mt-12" />

      <section aria-labelledby="after" className="mt-10">
        <h2 id="after" className="display-sm text-[1.25rem]">
          Releases and source maps
        </h2>
        <SetupChecklist
          app={a}
          progress={setupProgress(db, a)}
          now={now}
          first={false}
        />
      </section>
      <WaitForFirstError received={received} />
    </div>
  );
}
