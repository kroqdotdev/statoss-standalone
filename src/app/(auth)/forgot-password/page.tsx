import type { Metadata } from "next";
import Link from "next/link";
import { ForgotPasswordForm } from "@/components/auth/ForgotPasswordForm";
import { env } from "@/lib/env";
import { humanCheckFrame } from "@/lib/turnstile";

// The Turnstile setting is read when the page is asked for, not at build.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Reset your password",
  robots: { index: false, follow: false },
};

export default function ForgotPasswordPage() {
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">Reset your password</h1>
      {env.smtp === undefined ? (
        <p className="text-muted mt-3 text-[15px] leading-relaxed">
          This server sends no mail, so it cannot send a link to choose a new
          password. Its admin can set up mail with SMTP_HOST.
        </p>
      ) : (
        <>
          <p className="text-muted mt-3 text-[15px] leading-relaxed">
            Enter your email and we send a link to choose a new password.
          </p>
          <ForgotPasswordForm humanCheck={humanCheckFrame()} />
        </>
      )}
      <p className="text-muted mt-8 text-[14px]">
        <Link href="/login" className="link">
          Back to log in
        </Link>
      </p>
    </>
  );
}
