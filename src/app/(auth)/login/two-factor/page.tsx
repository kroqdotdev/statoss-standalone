import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { TwoFactorForm } from "@/components/auth/TwoFactorForm";
import { getSession } from "@/lib/session";
import { localPath } from "@/lib/two-factor-path";

export const metadata: Metadata = {
  title: "Two-factor sign-in",
  robots: { index: false, follow: false },
};

export default async function TwoFactorPage(
  props: PageProps<"/login/two-factor">,
) {
  const [session, searchParams] = await Promise.all([
    getSession(),
    props.searchParams,
  ]);
  const asked = searchParams.next;
  const next = localPath(Array.isArray(asked) ? asked[0] : asked) ?? "/app";
  if (session) redirect(next);
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">Two-factor sign-in</h1>
      <TwoFactorForm next={next} />
    </>
  );
}
