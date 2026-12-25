import Link from "next/link";

/** Whether this server sends mail, and whether the viewer runs it. */
export interface MailState {
  on: boolean;
  /** The server's admin, who is shown where it is turned on. */
  admin: boolean;
}

/**
 * Said beside an email choice on a server without SMTP: no email is sent.
 * The admin is pointed at Server, everyone else at the person who runs it.
 */
export function MailOff({
  admin,
  className = "",
}: {
  admin: boolean;
  className?: string;
}) {
  return (
    <p className={`text-muted text-[13.5px] ${className}`}>
      Mail is off on this server, so no email is sent.{" "}
      {admin ? (
        <>
          Setting SMTP_HOST turns it on.{" "}
          <Link href="/app/server" className="link">
            Server
          </Link>
        </>
      ) : (
        "Ask the person who runs it to set it up."
      )}
    </p>
  );
}
