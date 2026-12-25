import { HumanCheck } from "@/components/HumanCheck";
import { EMAIL_PATTERN } from "@/lib/email-shape";
import { PRIVATE_BUTTON, PRIVATE_PROMPT } from "./viewer-copy";

/** What the sign-in screen says after one of the unlock route's redirects. */
export const VIEWER_NOTICES: Record<string, string> = {
  sent: "If that address may see this page, a link is on its way.",
  address: "Enter a full address, like you@example.com.",
  wait: "Too many tries. Wait a few minutes.",
  expired: "That link has expired or was used. Ask for a new one.",
  network: "This network does not open the page.",
  sso: "Single sign-on did not let you in.",
  check: "The browser check did not finish. Try again.",
  "no-mail": "This server sends no email, so no sign-in link can be sent.",
};

/**
 * What a visitor sees on a private page before signing in: an address for
 * a sign-in link, and, where the owner listed networks, a way in from one.
 * Both post to the page's own unlock handler.
 */
export function PrivatePage({
  name,
  logoUrl,
  action,
  next = "",
  notice,
  networks,
  humanCheck = null,
  mailOn = true,
}: {
  name: string;
  logoUrl: string | null;
  /** Where the forms post, e.g. "/s/acme/unlock". */
  action: string;
  /** The page under the status page the visitor asked for. */
  next?: string;
  /** Why the visitor is back here, from VIEWER_NOTICES, or null. */
  notice: string | null;
  /** Whether some networks open the page without signing in. */
  networks: boolean;
  /** The Turnstile frame, when the server checks that a person asks. */
  humanCheck?: string | null;
  /** Whether the server sends mail, which a sign-in link needs. */
  mailOn?: boolean;
}) {
  return (
    <main className="mx-auto w-full max-w-[26rem] px-5 py-16 sm:py-28">
      {logoUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={logoUrl}
          alt=""
          className="mb-6 h-10 max-w-[12rem] object-contain object-left"
        />
      )}
      <h1 className="page-title text-[1.6rem] leading-tight font-semibold tracking-[-0.02em]">
        {name} status
      </h1>
      <p className="text-muted mt-2 text-[15px] leading-relaxed">
        {PRIVATE_PROMPT}
      </p>
      {!mailOn && (
        <p role="status" className="mt-6 text-[14.5px] leading-relaxed">
          This server sends no email, so it cannot send a sign-in link. Ask the
          page&apos;s owner to set up mail
          {networks ? ", or open the page from a network it allows" : ""}.
        </p>
      )}
      {mailOn && (
        <form action={action} method="post" className="mt-6 space-y-3">
          {next && <input type="hidden" name="next" value={next} />}
          <label className="sr-only" htmlFor="viewer-email">
            Email
          </label>
          <input
            id="viewer-email"
            name="email"
            type="email"
            required
            pattern={EMAIL_PATTERN}
            autoComplete="email"
            autoFocus
            className="field"
            placeholder="you@example.com"
          />
          {notice && (
            <p role="status" className="text-muted text-[13.5px]">
              {notice}
            </p>
          )}
          <HumanCheck frame={humanCheck} name="turnstile" lazy />
          <button type="submit" className="btn-primary accent-bg w-full">
            {PRIVATE_BUTTON}
          </button>
        </form>
      )}
      {networks && (
        <form action={action} method="post" className="mt-4">
          {next && <input type="hidden" name="next" value={next} />}
          <input type="hidden" name="network" value="1" />
          <button type="submit" className="btn-secondary w-full">
            Open from this network
          </button>
        </form>
      )}
    </main>
  );
}
