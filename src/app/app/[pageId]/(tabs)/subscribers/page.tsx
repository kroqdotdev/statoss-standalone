import { serverLimits } from "@/lib/server-limits";
import type { Metadata } from "next";
import { desc, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { subscriber, type Subscriber } from "@/db/schema";
import { removeSubscriberAction } from "@/app/app/[pageId]/subscribers/actions";
import { AddPanel } from "@/components/app/AddPanel";
import { ConfirmButton } from "@/components/app/ConfirmButton";
import { CopyButton } from "@/components/app/CopyButton";
import { EmptyState } from "@/components/app/EmptyState";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { WebhookSubscriberForm } from "@/components/app/WebhookSubscriberForm";
import { SubscriberImportForm } from "@/components/app/SubscriberImportForm";
import { canManage } from "@/lib/teams";
import { ownedPage, pageMonitors } from "@/lib/dashboard-data";
import { LocalTime } from "@/components/LocalTime";
import { DeliveryRecord } from "@/components/app/DeliveryRecord";
import { latestByDestination, listDeliveries } from "@/lib/deliveries";
import { subscriberMonitorIds } from "@/lib/subscribers";

export const dynamic = "force-dynamic";

const CHANNEL_LABELS: Record<string, string> = {
  slack: "Slack",
  discord: "Discord",
  teams: "Microsoft Teams",
};

export const metadata: Metadata = { title: "Subscribers" };

/** One subscriber, whatever its kind: who, one line about it, Remove, and its menu. A row of a list on a sheet. */
function SubscriberRow({
  row,
  title,
  meta,
  mono = false,
  question,
  children,
}: {
  row: Subscriber;
  title: string;
  meta: React.ReactNode;
  /** A webhook's address, in the code face. */
  mono?: boolean;
  question: string;
  children?: React.ReactNode;
}) {
  const items: MenuItem[] = [
    {
      label: "Remove",
      action: removeSubscriberAction,
      fields: { subscriberId: row.id },
      confirm: question,
      danger: true,
    },
  ];
  return (
    <ContextRow
      as="li"
      items={items}
      label={title}
      className="sheet-row flex items-start gap-4 px-4 py-3 text-[14.5px] lg:px-5"
    >
      {/* The address truncates before the row breaks. */}
      <div className="min-w-0 flex-1 basis-[14rem]">
        <span
          className={`block truncate ${mono ? "font-mono text-[13.5px]" : ""}`}
          title={title}
        >
          {title}
        </span>
        {meta}
        {children}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <form action={removeSubscriberAction}>
          <input type="hidden" name="subscriberId" value={row.id} />
          <ConfirmButton question={question}>Remove</ConfirmButton>
        </form>
        <RowMenuButton />
      </div>
    </ContextRow>
  );
}

export default async function Subscribers(
  props: PageProps<"/app/[pageId]/subscribers">,
) {
  const { pageId } = await props.params;
  const { team, page } = await ownedPage(pageId);
  const limits = serverLimits();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const rows = getDrizzle()
    .select()
    .from(subscriber)
    .where(eq(subscriber.pageId, page.id))
    .orderBy(desc(subscriber.createdAt))
    .all();
  const monitors = pageMonitors(page.id).map((m) => ({
    id: m.id,
    name: m.name,
  }));
  const nameOf = new Map(monitors.map((m) => [m.id, m.name]));
  const emails = rows.filter((r) => r.kind === "email");
  const webhooks = rows.filter((r) => r.kind === "webhook");
  const channels = rows.filter(
    (r) => r.kind === "slack" || r.kind === "discord" || r.kind === "teams",
  );
  const confirmed = emails.filter((r) => r.confirmedAt !== null).length;
  // Webhooks and channels the team adds are confirmed from the start;
  // every confirmed one counts toward the page's limit.
  const allowanceUsed = rows.filter((r) => r.confirmedAt !== null).length;
  const record = listDeliveries(getDrizzle(), page.id, "subscriber");
  // A subscriber whose newest send failed says so on its row.
  const lastFailed = new Map(
    [...latestByDestination(record, (r) => r.subscriberId)].filter(
      ([, r]) => r.status === "failed",
    ),
  );
  const failure = (id: string) => {
    const r = lastFailed.get(id);
    return r ? `Last send failed: ${r.answer ?? "refused"}` : null;
  };
  const chosen = (r: { monitorIds: string | null }) => {
    const ids = subscriberMonitorIds(r);
    if (ids === null) return "";
    return ids
      .map((id) => nameOf.get(id))
      .filter((n): n is string => n !== undefined)
      .join(", ");
  };
  const lines = (r: Subscriber) => (
    <>
      {chosen(r) && (
        <span className="text-muted block text-[12.5px]">Only {chosen(r)}</span>
      )}
      {failure(r.id) && (
        <span className="text-fail block text-[12.5px]">{failure(r.id)}</span>
      )}
    </>
  );

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="min-w-0 space-y-8">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <p className="text-[14.5px] tabular-nums">
            {allowanceUsed.toLocaleString("en-US")}{" "}
            <span className="text-muted">
              of {limits.subscribersPerPage.toLocaleString("en-US")} confirmed
              subscribers this page can have
            </span>
          </p>
          {rows.length > 0 && (
            <a
              href={`/app/${page.id}/subscribers/export`}
              download
              className="btn-secondary btn-sm"
            >
              Export
            </a>
          )}
        </div>

        <section>
          <h2 className="display-sm text-[1.25rem]">Email</h2>
          {emails.length === 0 ? (
            <EmptyState className="mt-3">
              No subscribers yet. The box is at the foot of the page.
            </EmptyState>
          ) : (
            <>
              <p className="text-muted mt-1 text-[13.5px]">
                {confirmed} confirmed
                {emails.length > confirmed
                  ? `, ${emails.length - confirmed} unconfirmed`
                  : ""}
                .
              </p>
              <ul className="sheet sheet-list mt-3">
                {emails.map((r) => (
                  <SubscriberRow
                    key={r.id}
                    row={r}
                    title={r.email}
                    question={`Remove ${r.email}?`}
                    meta={
                      <span className="text-muted block text-[12.5px]">
                        {r.confirmedAt !== null ? (
                          <>
                            confirmed{" "}
                            <LocalTime
                              ts={r.confirmedAt}
                              style="dateTime"
                              now={now}
                            />
                          </>
                        ) : (
                          "not confirmed"
                        )}
                      </span>
                    }
                  >
                    {lines(r)}
                  </SubscriberRow>
                ))}
              </ul>
            </>
          )}
        </section>
        {channels.length > 0 && (
          <section>
            <h2 className="display-sm text-[1.25rem]">Channels</h2>
            <ul className="sheet sheet-list mt-3">
              {channels.map((r) => (
                <SubscriberRow
                  key={r.id}
                  row={r}
                  title={r.label ?? `A ${CHANNEL_LABELS[r.kind]} channel`}
                  question="Remove this channel?"
                  meta={
                    <span className="text-muted block text-[12.5px]">
                      {CHANNEL_LABELS[r.kind]}
                      {r.confirmedAt === null &&
                        ", waiting for the link in the channel"}
                    </span>
                  }
                >
                  {lines(r)}
                </SubscriberRow>
              ))}
            </ul>
          </section>
        )}
        <section>
          <h2 className="display-sm text-[1.25rem]">Webhooks</h2>
          {webhooks.length === 0 ? (
            <p className="sheet mt-3 px-4 py-3 text-[14.5px] lg:px-5">
              None yet. A webhook gets every incident update as signed JSON.
            </p>
          ) : (
            <ul className="sheet sheet-list mt-3">
              {webhooks.map((r) => (
                <SubscriberRow
                  key={r.id}
                  row={r}
                  title={r.email}
                  mono
                  question="Remove this webhook?"
                  meta={lines(r)}
                >
                  {r.secret && (
                    <span className="mt-1 flex min-w-0 items-center gap-2 text-[12.5px]">
                      <span className="text-muted shrink-0">
                        Signing secret
                      </span>
                      <code className="bg-bg-sunken min-w-0 truncate rounded px-2 py-1">
                        {r.secret}
                      </code>
                      <CopyButton
                        text={r.secret}
                        className="btn-ghost btn-sm shrink-0"
                      />
                    </span>
                  )}
                </SubscriberRow>
              ))}
            </ul>
          )}
        </section>
        <DeliveryRecord
          rows={record}
          now={now}
          empty="Nothing has been sent to subscribers yet."
        />
      </div>
      <aside>
        <div className="lg:sticky lg:top-24">
          <AddPanel
            label="What to add"
            tabs={[
              {
                key: "import",
                label: "Email import",
                content: (
                  <SubscriberImportForm
                    pageId={page.id}
                    manage={canManage(team)}
                  />
                ),
              },
              {
                key: "webhook",
                label: "Webhook",
                content: (
                  <WebhookSubscriberForm pageId={page.id} monitors={monitors} />
                ),
              },
            ]}
          />
        </div>
      </aside>
    </div>
  );
}
