import { HumanCheck } from "@/components/HumanCheck";
import { SubscribeEmail } from "./SubscribeEmail";

/** A page's feeds, which every page has. */
export interface Feeds {
  rss: string;
  atom: string;
  /** Its maintenance as a calendar to subscribe to (webcal://). */
  calendar: string;
}

function FeedLinks({ feeds }: { feeds: Feeds }) {
  return (
    <>
      <a href={feeds.rss} className="link">
        RSS
      </a>{" "}
      or{" "}
      <a href={feeds.atom} className="link">
        Atom
      </a>
    </>
  );
}

/** The updates section when subscriptions are off: the feeds alone. */
export function FeedUpdates({ feeds }: { feeds: Feeds }) {
  return (
    <section
      id="updates"
      aria-label="Updates"
      className="border-rule mt-4 scroll-mt-6 border-t py-8"
    >
      <h2 className="page-heading text-[17px] leading-tight font-medium">
        Get updates
      </h2>
      <p className="mt-2 text-[14.5px] leading-relaxed">
        Incidents and maintenance as an <FeedLinks feeds={feeds} /> feed, and
        maintenance in{" "}
        <a href={feeds.calendar} className="link">
          your calendar
        </a>
        .
      </p>
    </section>
  );
}

/**
 * The subscribe box on a public page. A plain form: the route handler it
 * posts to sends the confirmation and redirects back here with a notice.
 * With more than one monitor the visitor can pick which ones to hear
 * about; none ticked means all of them.
 */
export function SubscribeForm({
  action,
  notice,
  monitors = [],
  slackAction = null,
  discordAction = null,
  channelAction = null,
  channelHelp = null,
  humanCheck = null,
  feeds = null,
  email = null,
  emailOn = true,
  as: Heading = "h2",
}: {
  /** Where the form posts, e.g. "/s/acme/subscribe". */
  action: string;
  /** A line shown after a redirect back; `form` keeps the form under it. */
  notice: { text: string; form: boolean } | null;
  /** The page's monitors, for the picker. */
  monitors?: Array<{ id: string; name: string; group: string | null }>;
  /** Where "Add to Slack" posts, or null when the server has no Slack app. */
  slackAction?: string | null;
  /** Where "Add to Discord" posts, or null when the server has no Discord app. */
  discordAction?: string | null;
  /** Where a Discord or Teams channel's URL posts, or null on a private page. */
  channelAction?: string | null;
  /** The docs on making a channel's URL, on the app's own host. */
  channelHelp?: string | null;
  /** The Turnstile frame, when the server checks that a person subscribes. */
  humanCheck?: string | null;
  /** The page's feeds, offered under the form. */
  feeds?: Feeds | null;
  /** A private page's signed-in viewer's address, filled in. */
  email?: string | null;
  /** Whether the server sends mail; without it there is no email box. */
  emailOn?: boolean;
  /** A page shown inside another is not one of its headings: "p". */
  as?: "h2" | "p";
}) {
  const chat = Boolean(slackAction || discordAction || channelAction);
  // No mail and no channel: the feeds are all there is to offer.
  if (!emailOn && !chat && !notice && feeds)
    return <FeedUpdates feeds={feeds} />;
  return (
    <section
      id="updates"
      aria-label="Updates"
      className="border-rule mt-4 scroll-mt-6 border-t py-8"
    >
      <Heading className="page-heading text-[17px] leading-tight font-medium">
        Get updates
      </Heading>
      {notice && (
        <p className="mt-2 text-[14.5px] leading-relaxed" role="status">
          {notice.text}
        </p>
      )}
      {(!notice || notice.form) && (emailOn || chat) && (
        <form action={action} method="post" className="mt-3 max-w-[30rem]">
          {emailOn ? (
            <>
              <div className="flex flex-wrap gap-2">
                <label className="sr-only" htmlFor="subscribe-email">
                  Email address
                </label>
                <SubscribeEmail
                  id="subscribe-email"
                  className="field min-w-0 basis-full sm:flex-1 sm:basis-0"
                  defaultValue={email ?? undefined}
                />
                <button type="submit" className="btn-primary accent-bg">
                  Subscribe
                </button>
                <HumanCheck frame={humanCheck} name="turnstile" lazy />
              </div>
              <p className="text-muted mt-2 text-[13px] leading-snug">
                Incidents, maintenance and outages by email. Unsubscribe any
                time.
              </p>
            </>
          ) : (
            <p className="text-muted text-[13px] leading-snug">
              Incidents, maintenance and outages in a chat channel.
            </p>
          )}
          {(slackAction || discordAction) && (
            <div
              className={`${emailOn ? "mt-5" : "mt-3"} flex flex-wrap gap-2`}
            >
              {slackAction && (
                // Skips the email field's validation: Slack asks for a channel instead.
                <button
                  type="submit"
                  formAction={slackAction}
                  formNoValidate
                  className="btn-secondary"
                >
                  Add to Slack
                </button>
              )}
              {discordAction && (
                // Skips the email field's validation: Discord asks for a channel instead.
                <button
                  type="submit"
                  formAction={discordAction}
                  formNoValidate
                  className="btn-secondary"
                >
                  Add to Discord
                </button>
              )}
            </div>
          )}
          {channelAction && (
            <details
              className={`text-[13.5px] ${slackAction || discordAction ? "mt-2" : "mt-4"}`}
            >
              <summary className="text-muted hover:text-ink flex cursor-pointer items-center select-none pointer-coarse:min-h-11">
                Discord or Teams
              </summary>
              <div className="mt-2 flex flex-wrap gap-2">
                <label className="sr-only" htmlFor="subscribe-channel">
                  Channel webhook URL
                </label>
                <input
                  id="subscribe-channel"
                  name="channelUrl"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://discord.com/api/webhooks/..."
                  className="field min-w-0 basis-full sm:flex-1 sm:basis-0"
                />
                {/* Skips the email field's validation: the channel stands in for it. */}
                <button
                  type="submit"
                  formAction={channelAction}
                  formNoValidate
                  className="btn-secondary"
                >
                  Add channel
                </button>
              </div>
              <p className="text-muted mt-1.5 text-[12.5px] leading-snug">
                A Discord channel webhook or a Teams workflow URL. The channel
                gets a link to confirm.
                {channelHelp && (
                  <>
                    {" "}
                    <a href={channelHelp} className="link">
                      How to make one
                    </a>
                  </>
                )}
              </p>
            </details>
          )}
          {monitors.length > 1 && (
            <details className="mt-2 text-[13.5px]">
              <summary className="text-muted hover:text-ink flex cursor-pointer items-center select-none pointer-coarse:min-h-11">
                Only some monitors
              </summary>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5">
                {monitors.map((c) => (
                  <label key={c.id} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      name="monitorIds"
                      value={c.id}
                      className="size-4 accent-[var(--brand)]"
                    />
                    {c.group ? `${c.group}: ${c.name}` : c.name}
                  </label>
                ))}
              </div>
              <p className="text-muted mt-1.5 text-[12.5px]">
                Nothing ticked means everything.
              </p>
            </details>
          )}
        </form>
      )}
      {feeds && (
        <p className="text-muted mt-5 text-[13px] leading-snug">
          Also as an <FeedLinks feeds={feeds} /> feed, and maintenance in{" "}
          <a href={feeds.calendar} className="link">
            your calendar
          </a>
          .
        </p>
      )}
    </section>
  );
}
