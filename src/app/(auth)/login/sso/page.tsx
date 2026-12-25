import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SsoSignInForm } from "@/components/auth/SsoSignInForm";
import { getSession } from "@/lib/session";

export const metadata: Metadata = {
  title: "Single sign-on",
  robots: { index: false, follow: false },
};

export default async function SsoSignInPage(props: PageProps<"/login/sso">) {
  const [session, searchParams] = await Promise.all([
    getSession(),
    props.searchParams,
  ]);
  if (session) redirect("/app");
  const error = Array.isArray(searchParams.error)
    ? searchParams.error[0]
    : searchParams.error;
  const notice =
    error === "required"
      ? "This address signs in with single sign-on."
      : error
        ? "That sign-in did not go through. Try again, or ask your IT admin."
        : null;
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">Single sign-on</h1>
      {notice && (
        <p
          role="status"
          className="bg-bg-sunken text-ink mt-4 rounded-lg px-3 py-2 text-[13.5px]"
        >
          {notice}
        </p>
      )}
      <SsoSignInForm />
      <p className="text-muted mt-8 text-[14px]">
        <Link href="/login" className="link">
          Log in another way
        </Link>
      </p>
    </>
  );
}
