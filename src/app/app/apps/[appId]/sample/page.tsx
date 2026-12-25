import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { teamApp } from "@/lib/apps";
import { shortId } from "@/lib/issues";
import { sampleEvent } from "@/lib/sample-event";
import { EventView } from "@/components/app/issues/EventView";
import { sampleLevel } from "@/components/app/issues/levels";
import { LevelMark } from "@/components/app/LevelMark";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Sample error" };

/** What an issue will look like, before the app has sent one. */
export default async function SampleErrorPage(
  props: PageProps<"/app/apps/[appId]/sample">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const a = teamApp(getDrizzle(), team.id, appId);
  if (!a) notFound();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const event = sampleEvent(now);
  return (
    <div className="max-w-[56rem]">
      <p className="border-slow bg-slow-tint rounded-md border px-4 py-2 text-[14px]">
        A sample, not a real event.{" "}
        <Link href={`/app/apps/${a.id}/setup`} className="link">
          Back to setup
        </Link>
      </p>
      <div className="mt-6 flex items-start gap-3">
        <LevelMark
          {...sampleLevel(event.level)}
          label={event.level.charAt(0).toUpperCase() + event.level.slice(1)}
          className="mt-3 size-3.5"
        />
        <div className="min-w-0">
          <h2 className="text-[1.55rem] leading-tight font-medium break-words">
            {event.title}
          </h2>
          <p className="text-muted mt-1 flex flex-wrap gap-x-2 text-[13.5px]">
            <span className="font-mono">{shortId(a.slug, 1)}</span>
            <span>{a.name}</span>
            <span>{event.culprit}</span>
          </p>
        </div>
      </div>
      <div className="mt-6">
        <EventView event={event} now={now} />
      </div>
    </div>
  );
}
