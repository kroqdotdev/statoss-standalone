import type { Metadata } from "next";
import Link from "next/link";
import { ResetPasswordForm } from "@/components/auth/ResetPasswordForm";

export const metadata: Metadata = {
  title: "Choose a new password",
  robots: { index: false, follow: false },
};

export default async function ResetPasswordPage(
  props: PageProps<"/reset-password">,
) {
  const { token, error } = await props.searchParams;
  if (typeof token !== "string" || error) {
    return (
      <>
        <h1 className="display-sm text-[2.4rem]">This link does not work</h1>
        <p className="text-muted mt-3 text-[15px] leading-relaxed">
          The reset link is missing, used already, or older than an hour.
        </p>
        <p className="mt-6 text-[14px]">
          <Link href="/forgot-password" className="link">
            Ask for a new link
          </Link>
        </p>
      </>
    );
  }
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">Choose a new password</h1>
      <ResetPasswordForm token={token} />
    </>
  );
}
