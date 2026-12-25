/**
 * What a visitor sees on a password-protected page before unlocking it.
 * The form posts to the page's own unlock handler, which sets a cookie
 * and sends them back.
 */
export function LockedPage({
  name,
  logoUrl,
  action,
  wrong,
  next = "",
}: {
  name: string;
  logoUrl: string | null;
  /** Where the form posts, e.g. "/s/acme/unlock". */
  action: string;
  /** Why the last try was refused, or null. */
  wrong: "wrong" | "wait" | null;
  /** The page under the status page the visitor asked for, to land on once in. */
  next?: string;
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
        This page is private. Enter the password to see it.
      </p>
      <form action={action} method="post" className="mt-6 space-y-3">
        {next && <input type="hidden" name="next" value={next} />}
        <label className="sr-only" htmlFor="page-password">
          Password
        </label>
        <input
          id="page-password"
          name="password"
          type="password"
          required
          autoComplete="current-password"
          autoFocus
          className="field"
          placeholder="Password"
        />
        {wrong && (
          <p role="alert" className="text-fail text-[13.5px]">
            {wrong === "wait"
              ? "Too many tries. Wait a minute."
              : "That password is not right."}
          </p>
        )}
        <button type="submit" className="btn-primary accent-bg w-full">
          Open the page
        </button>
      </form>
    </main>
  );
}
