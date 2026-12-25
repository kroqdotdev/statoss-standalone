import Link from "next/link";
import { finishAlertStep } from "@/app/app/actions";
import { formatInterval, formatSpan } from "@/lib/format";
import { SetupSteps } from "./SetupSteps";

/**
 * The step after setup: three facts about whether an alert would reach
 * the owner, each a tick or a dot. It closes itself once a test alert has
 * got through, and the Done button closes it before that.
 */
export function AlertStep({
  pageId,
  now,
  lastCheckAt,
  intervalSeconds,
  alertsEnabled,
  alertsTo,
  testSentAt,
}: {
  pageId: string;
  now: number;
  /** When the newest check ran, or null while none has. */
  lastCheckAt: number | null;
  intervalSeconds: number;
  alertsEnabled: boolean;
  /** Where alerts go, or null while they go nowhere. */
  alertsTo: string | null;
  /** When a test alert got through, or null. */
  testSentAt: number | null;
}) {
  const settings = `/app/${pageId}/settings/alerts`;
  const facts: Array<{ done: boolean; text: React.ReactNode }> = [
    {
      done: lastCheckAt !== null,
      text:
        lastCheckAt !== null
          ? `Checks are running. The last one was ${formatSpan(now - lastCheckAt)} ago.`
          : `No check has run yet. Checks run ${formatInterval(intervalSeconds)}.`,
    },
    {
      done: alertsTo !== null,
      text:
        alertsTo !== null ? (
          `Alerts go to ${alertsTo}.`
        ) : alertsEnabled ? (
          <>
            Alerts go nowhere yet.{" "}
            <Link href={settings} className="link">
              Pick where
            </Link>
            .
          </>
        ) : (
          <>
            Alerts are off.{" "}
            <Link href={settings} className="link">
              Turn them on
            </Link>
            .
          </>
        ),
    },
    {
      done: testSentAt !== null,
      text:
        testSentAt !== null ? (
          `A test alert got through ${formatSpan(now - testSentAt)} ago.`
        ) : (
          <>
            <Link href={settings} className="link">
              Send a test alert
            </Link>{" "}
            and see it arrive.
          </>
        ),
    },
  ];
  return (
    <section className="panel mt-6 px-5 py-4">
      <SetupSteps current={4} />
      <ul className="mt-3 space-y-1.5 text-[14.5px]">
        {facts.map((f, i) => (
          <li key={i} className="flex items-baseline gap-2.5">
            <span
              aria-hidden="true"
              className={`inline-flex size-4 shrink-0 translate-y-[2px] items-center justify-center rounded-full border text-[10px] ${
                f.done ? "border-ink bg-ink text-bg" : "border-rule-strong"
              }`}
            >
              {f.done ? "✓" : ""}
            </span>
            <span className={f.done ? "" : "text-muted"}>{f.text}</span>
          </li>
        ))}
      </ul>
      <form action={finishAlertStep} className="mt-3">
        <input type="hidden" name="pageId" value={pageId} />
        <button type="submit" className="btn-ghost btn-sm">
          Close setup
        </button>
      </form>
    </section>
  );
}
