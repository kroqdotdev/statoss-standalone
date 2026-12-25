import Link from "next/link";
import type { ReactNode } from "react";
import { CopyButton } from "@/components/app/CopyButton";
import { LocalTime } from "@/components/LocalTime";
import type { App } from "@/db/schema";
import type { SetupProgress } from "@/lib/app-dashboard";
import { pluralize } from "@/lib/format";
import { projectPath } from "@/lib/scope";
import { sourceMapSteps } from "@/lib/source-map-steps";

/** One step of the setup: done or still to do, what it is, one line about it. */
function Step({
  done,
  title,
  meta,
  end,
  children,
}: {
  done: boolean;
  title: string;
  meta: ReactNode;
  end?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="grid grid-cols-[1.375rem_minmax(0,1fr)] gap-x-3 gap-y-1 px-4 py-3.5 sm:grid-cols-[1.375rem_minmax(0,1fr)_auto] lg:px-5">
      {done ? (
        <span
          aria-label="Done"
          className="bg-up-tint text-up mt-0.5 grid size-[18px] place-items-center rounded-full"
        >
          <svg
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-[11px]"
          >
            <path d="m2 6.5 2.6 2.6L10 3.5" />
          </svg>
        </span>
      ) : (
        <span
          aria-label="To do"
          className="ring-rule-strong mt-0.5 size-[18px] rounded-full ring-[1.5px] ring-inset"
        />
      )}
      <div className="min-w-0">
        <p className="text-[14.5px] font-medium">{title}</p>
        <p className="text-muted mt-px text-[13.5px] leading-snug">{meta}</p>
      </div>
      {end && (
        <div className="col-start-2 flex items-center gap-1.5 sm:col-start-3">
          {end}
        </div>
      )}
      {children && (
        <div className="col-start-2 text-[13.5px] sm:col-end-4">{children}</div>
      )}
    </li>
  );
}

/**
 * An app's setup, step by step, on a sheet of its own under the caller's
 * heading: errors arriving, a release named, source maps uploaded. Beside
 * the snippet, which waits for the first error itself, the list starts at
 * the releases.
 */
export function SetupChecklist({
  app,
  progress,
  now,
  first = true,
}: {
  app: App;
  progress: SetupProgress;
  now: number;
  /** Whether the first error is a step here. */
  first?: boolean;
}) {
  const base = `/app/apps/${app.id}`;
  const { release, bundles, bundleCount } = progress;
  const steps = sourceMapSteps(app.slug);
  return (
    <ol className="sheet sheet-list mt-3">
      {first && (
        <Step
          done={app.firstEventAt !== null}
          title={app.firstEventAt !== null ? "Errors arrive" : "First error"}
          meta={
            app.firstEventAt !== null ? (
              <>
                First event{" "}
                <LocalTime ts={app.firstEventAt} style="when" now={now} />
                {app.lastEventAt !== null && (
                  <>
                    , last{" "}
                    <LocalTime ts={app.lastEventAt} style="when" now={now} />
                  </>
                )}
                .
              </>
            ) : (
              "Waiting for the first error."
            )
          }
          end={
            app.firstEventAt === null && (
              <>
                <Link href={`${base}/setup`} className="btn-secondary btn-sm">
                  Setup snippet
                </Link>
                <Link href={`${base}/sample`} className="btn-ghost btn-sm">
                  Sample error
                </Link>
              </>
            )
          }
        />
      )}
      <Step
        done={release !== undefined}
        title={release ? "Release seen" : "Releases"}
        meta={
          release ? (
            <>
              <code className="text-ink font-mono text-[12.5px] break-all">
                {release.version}
              </code>
              {release.firstSeen !== null && (
                <>
                  , first{" "}
                  <LocalTime ts={release.firstSeen} style="when" now={now} />
                </>
              )}
              , {pluralize(release.events, "event")}.
            </>
          ) : (
            "None named. Set the release in the SDK."
          )
        }
        end={
          release && (
            <Link
              href={
                app.projectId
                  ? `${projectPath(app.projectId, "releases")}?apps=${app.id}`
                  : `/app/releases?apps=${app.id}`
              }
              className="btn-ghost btn-sm"
            >
              Releases
            </Link>
          )
        }
      />
      <Step
        done={bundleCount > 0}
        title="Source maps"
        meta={
          bundleCount > 0 ? (
            <>
              {pluralize(bundleCount, "bundle")} uploaded, last{" "}
              <LocalTime ts={bundles[0].createdAt} style="when" now={now} />.
            </>
          ) : (
            "None uploaded. Frames show the built file."
          )
        }
        end={
          bundleCount === 0 && (
            <CopyButton text={steps} label="Copy the steps" />
          )
        }
      >
        {bundleCount === 0 && (
          <details className="mt-1">
            <summary className="link cursor-pointer">
              The steps, with sentry-cli
            </summary>
            <pre className="bg-bg-sunken mt-2 overflow-x-auto rounded-md p-3 font-mono text-[12.5px] leading-relaxed">
              {steps}
            </pre>
          </details>
        )}
        {bundles.length > 0 && (
          <ul className="border-rule mt-2 divide-y divide-[var(--rule)] border-y">
            {bundles.map((b) => (
              <li key={b.id} className="flex flex-wrap gap-x-3 py-2">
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
        <p className="mt-2">
          <Link href="/app/account/keys" className="link">
            API keys
          </Link>
        </p>
      </Step>
    </ol>
  );
}
