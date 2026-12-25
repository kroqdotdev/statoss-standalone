import { requireTeam } from "@/lib/session";
import { serverLimits } from "@/lib/server-limits";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { and, asc, desc, eq } from "drizzle-orm";
import {
  AppSettingsForm,
  DeleteAppForm,
  ErrorsShareForm,
  KeyProtectionForm,
} from "@/components/app/AppForms";
import { CopyButton } from "@/components/app/CopyButton";
import { FormSection } from "@/components/app/FormSection";
import { PlatformMark } from "@/components/app/PlatformMark";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { artifactBundle, statusPage } from "@/db/schema";
import { appKeys, PLATFORMS, teamApp } from "@/lib/apps";
import {
  APP_SHARE_MAX,
  APP_SHARE_MIN,
  appErrorCap,
  KEY_RATE_MAX,
  KEY_RATE_MIN,
} from "@/lib/dsn-protection";
import { canManage } from "@/lib/teams";
import { sourceMapSteps } from "@/lib/source-map-steps";
import { visiblePage } from "@/lib/page-visibility";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "App settings" };

/** An app's settings: what it is, where its issues go, its source maps, removing it. */
export default async function AppSettingsPage(
  props: PageProps<"/app/apps/[appId]/settings">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a || !canManage(team)) notFound();
  // An app shows on a page of its own project; Project settings moves it
  // to another. One with no project yet (made by a release before
  // projects, not started since) is offered every page.
  const pages = db
    .select({ id: statusPage.id, name: statusPage.name })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.userId, team.id),
        visiblePage,
        a.projectId ? eq(statusPage.projectId, a.projectId) : undefined,
      ),
    )
    .orderBy(asc(statusPage.name))
    .all();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const bundles = db
    .select()
    .from(artifactBundle)
    .where(eq(artifactBundle.appId, a.id))
    .orderBy(desc(artifactBundle.createdAt))
    .limit(10)
    .all();
  const steps = sourceMapSteps(a.slug);
  const liveKeys = appKeys(db, a.id).filter((k) => k.revokedAt === null);
  const quota = serverLimits().errorsPerMonth;
  const cap = appErrorCap(quota, a.errorsShare);
  const shareHint =
    cap === null
      ? "No limit of its own: only the team's monthly errors hold."
      : `${cap.toLocaleString("en")} of the team's ${quota.toLocaleString("en")} a month. Past it the app's errors are refused until the month turns. It holds once the team has another app.`;
  return (
    <div className="max-w-[40rem]">
      <FormSection
        title="App"
        description="Its name, the prefix of its issue ids, the GitHub repository its code is in, the platform the setup snippet is written for, and the status page its alerts and incidents post to."
      >
        <AppSettingsForm
          app={a}
          platforms={PLATFORMS.map((p) => ({
            id: p.id,
            name: p.name,
            mark: <PlatformMark platform={p.id} />,
          }))}
          pages={pages}
        />
      </FormSection>

      <FormSection
        id="keys"
        title="Keys"
        description="Where each key works from and how many events a minute it may send. A key in a web page is public."
      >
        <ul className="border-rule divide-y divide-[var(--rule)] border-y">
          {liveKeys.map((k) => (
            <li key={k.key} className="py-5">
              <KeyProtectionForm
                appId={a.id}
                keyValue={k.key}
                label={k.label}
                websites={k.allowedOrigins}
                rate={k.ratePerMinute}
                rateMin={KEY_RATE_MIN}
                rateMax={KEY_RATE_MAX}
              />
            </li>
          ))}
        </ul>
        <p className="text-muted mt-4 text-[13.5px]">
          To keep the DSN off the page, send through a{" "}
          <Link href="/docs/send-errors#protect-a-browser-dsn" className="link">
            tunnel
          </Link>
          .
        </p>
      </FormSection>

      <FormSection
        title="Monthly errors"
        description="How much of the team's errors this app may use in a month."
      >
        <ErrorsShareForm
          appId={a.id}
          share={a.errorsShare}
          min={APP_SHARE_MIN}
          max={APP_SHARE_MAX}
          hint={shareHint}
        />
      </FormSection>

      <FormSection
        title="Source maps"
        description="Uploaded with sentry-cli. Frames are mapped by debug ID."
      >
        <pre className="bg-bg-sunken overflow-x-auto rounded-md p-3 font-mono text-[13px] leading-relaxed">
          {steps}
        </pre>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <CopyButton text={steps} />
          <Link href="/app/account/keys" className="link text-[13.5px]">
            API keys
          </Link>
        </div>
        {bundles.length > 0 && (
          <ul className="sheet sheet-list mt-5 text-[14px]">
            {bundles.map((b) => (
              <li
                key={b.id}
                className="flex flex-wrap gap-x-3 px-4 py-2 lg:px-5"
              >
                <LocalTime ts={b.createdAt} style="when" now={now} />
                <span>
                  {b.maps} {b.maps === 1 ? "map" : "maps"}
                </span>
                {b.release && (
                  <span className="text-muted font-mono text-[12.5px] break-all">
                    {b.release}
                  </span>
                )}
                <span className="text-muted">
                  {Math.max(1, Math.round(b.size / 1024)).toLocaleString("en")}{" "}
                  KB
                </span>
              </li>
            ))}
          </ul>
        )}
      </FormSection>

      <FormSection
        title="Remove"
        description="Its keys stop working at once, and its alert rules go."
        danger
      >
        <DeleteAppForm appId={a.id} name={a.name} />
      </FormSection>
    </div>
  );
}
