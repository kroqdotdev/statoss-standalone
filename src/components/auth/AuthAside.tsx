import { MiniStrip } from "@/components/app/MiniStrip";
import { formatDuration, formatPercent } from "@/lib/format";
import { setting } from "@/lib/settings";
import { monitorView } from "@/lib/status-data";
import { homePage } from "@/lib/status-page-host";

/** A day of checks at the default interval: enough to draw a strip from. */
const ENOUGH_CHECKS = 180;

/**
 * The dark half of the sign-in screens: the first monitor of this server's
 * front page as it looks right now, once it has a day of checks. Without
 * one, the server's name and what it is for.
 */
export function AuthAside() {
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const front = homePage();
  const first = front?.monitors[0];
  const view = first ? monitorView(first, "24h", now) : null;
  const shown = view && view.summary.total >= ENOUGH_CHECKS ? view : null;
  const status = !shown
    ? null
    : shown.status === "unknown" || shown.since === null
      ? "Waiting for the first check"
      : `${shown.status === "up" ? "Up" : "Down"} for ${formatDuration(now - shown.since)}`;

  return (
    <aside className="theme-deep hidden lg:flex lg:flex-col lg:justify-center lg:px-12 lg:py-10">
      <div className="max-w-[26rem]">
        {shown && front ? (
          <>
            <div className="flex items-baseline justify-between text-[13.5px]">
              <span className="font-medium">{shown.name}</span>
              <span className="text-muted">
                {status}
                <span className="text-ink ml-3">
                  {formatPercent(shown.summary.up, shown.summary.total)}
                </span>
              </span>
            </div>
            <MiniStrip buckets={shown.buckets} className="mt-3 h-[88px]" />
            <div className="bg-rule-strong h-px w-full" />
            <p className="text-muted mt-2 text-[12.5px]">
              {front.name}, the last 24 hours
            </p>
          </>
        ) : (
          <p className="font-display text-[1.6rem] leading-tight font-semibold">
            {setting("appName")}
          </p>
        )}
        <p className="text-muted mt-10 text-[15px] leading-relaxed">
          Every failed check gets its own mark on a status page, with the time
          and the reason.
        </p>
      </div>
    </aside>
  );
}
