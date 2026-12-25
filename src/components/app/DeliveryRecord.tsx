import type { Delivery } from "@/db/schema";
import { LocalTime } from "@/components/LocalTime";
import { formatSpan } from "@/lib/format";

const CHANNEL: Record<string, string> = {
  email: "Email",
  slack: "Slack",
  discord: "Discord",
  teams: "Teams",
  webhook: "Webhook",
  pagerduty: "PagerDuty",
  opsgenie: "Opsgenie",
  ntfy: "ntfy",
  telegram: "Telegram",
  pushover: "Pushover",
};

/** Whether the row ended badly: refused, or bounced or marked as spam after it went. */
export function deliveryWentWrong(row: Delivery): boolean {
  return (
    row.status === "failed" ||
    row.report === "bounced" ||
    row.report === "complained"
  );
}

/**
 * "sent", "delivered", "bounced: 550 5.1.1 user unknown", "failed: host
 * answered 404", "trying again in 4 min". An email's state after it went
 * comes from the mail provider's report, when it has sent one.
 */
export function deliveryState(row: Delivery, now: number): string {
  if (row.status === "sent") {
    const tries = row.attempts > 1 ? ` on try ${row.attempts}` : "";
    const detail = row.reportDetail ? `: ${row.reportDetail}` : "";
    switch (row.report) {
      case "delivered":
        return `delivered${tries}`;
      case "delayed":
        return `sent${tries}, delivery delayed${detail}`;
      case "bounced":
        return `bounced${detail}`;
      case "complained":
        return "marked as spam";
      default:
        return `sent${tries}`;
    }
  }
  if (row.status === "queued")
    return `${row.answer ?? "not through"}, trying again ${
      row.nextAt !== null && row.nextAt > now
        ? `in ${formatSpan(row.nextAt - now)}`
        : "now"
    }`;
  return `failed: ${row.answer ?? "refused"}`;
}

/**
 * The delivery record for one page: what was sent where, and what the
 * other side said. Newest first, as a list on a sheet.
 */
export function DeliveryRecord({
  rows,
  now,
  empty,
  heading = true,
}: {
  rows: Delivery[];
  now: number;
  /** What to say when nothing has been sent yet. */
  empty: string;
  /** Off where the section around it already has the title. */
  heading?: boolean;
}) {
  return (
    <section>
      {heading && (
        <h2 className="display-sm text-[1.25rem]">Delivery record</h2>
      )}
      {rows.length === 0 ? (
        <p
          className={`sheet px-4 py-3 text-[14.5px] lg:px-5 ${heading ? "mt-3" : ""}`}
        >
          {empty}
        </p>
      ) : (
        <>
          <p className="text-muted mt-1 text-[14.5px]">
            The last {rows.length === 1 ? "send" : `${rows.length} sends`}. A
            send that did not get through is tried again, three times.
          </p>
          <ul className="sheet sheet-list mt-3 text-[13.5px]">
            {rows.map((row) => (
              <li
                key={row.id}
                className="grid gap-x-4 gap-y-0.5 px-4 py-2.5 sm:grid-cols-[7.5rem_minmax(0,1fr)] lg:px-5"
              >
                <span className="text-muted">
                  <LocalTime ts={row.createdAt} style="dateTime" now={now} />
                </span>
                <span className="min-w-0">
                  <span className="block truncate">
                    {row.subject}
                    <span className="text-muted">
                      {" "}
                      to {CHANNEL[row.channel] ?? row.channel}
                      {row.target ? `, ${row.target}` : ""}
                    </span>
                  </span>
                  <span
                    className={`block ${deliveryWentWrong(row) ? "text-fail" : "text-muted"}`}
                  >
                    {deliveryState(row, now)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
