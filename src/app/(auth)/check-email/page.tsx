import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ResendVerification } from "@/components/auth/ResendVerification";
import { env } from "@/lib/env";
import { oauthReturn } from "@/lib/oauth-return";
import { humanCheckFrame } from "@/lib/turnstile";

export const metadata: Metadata = {
  title: "Check your email",
  robots: { index: false, follow: false },
};

export default async function CheckEmailPage(props: PageProps<"/check-email">) {
  const { email, oauth: carried } = await props.searchParams;
  const address = typeof email === "string" ? email : null;
  // An app's consent page the person was on their way to, for a fresh link.
  const oauth = oauthReturn(carried);
  // Without a mail server nothing was sent, and nothing needs confirming.
  if (env.smtp === undefined) redirect("/login");
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">Check your email</h1>
      <p className="text-muted mt-3 text-[15px] leading-relaxed">
        {address ? (
          <>
            We sent a confirmation link to{" "}
            <span className="text-ink">{address}</span>. Open it to finish
            creating your account.
          </>
        ) : (
          "We sent you a confirmation link. Open it to finish creating your account."
        )}
      </p>
      <p className="text-muted mt-3 text-[14px] leading-relaxed">
        The link works for one hour. Look in spam if it does not arrive within a
        few minutes; Outlook and Hotmail often put it there.
      </p>
      {address && (
        <ResendVerification
          email={address}
          humanCheck={humanCheckFrame()}
          oauth={oauth}
        />
      )}
    </>
  );
}
