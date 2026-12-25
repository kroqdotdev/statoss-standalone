import type { Metadata } from "next";
import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { account } from "@/db/schema";
import { PasswordSection } from "@/components/app/AccountForms";
import { TwoFactorSection } from "@/components/app/TwoFactorSection";
import { requireSession } from "@/lib/session";
import { hasTwoFactor } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Security" };

export default async function SecurityPage() {
  const session = await requireSession();
  const hasPassword = getDrizzle()
    .select({ providerId: account.providerId })
    .from(account)
    .where(eq(account.userId, session.user.id))
    .all()
    .some((row) => row.providerId === "credential");

  return (
    <>
      <PasswordSection hasPassword={hasPassword} />
      <TwoFactorSection
        enabled={hasTwoFactor(getDrizzle(), session.user.id)}
        hasPassword={hasPassword}
      />
    </>
  );
}
