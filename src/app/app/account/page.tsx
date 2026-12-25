import type { Metadata } from "next";
import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { account } from "@/db/schema";
import { ProfileForm } from "@/components/app/AccountForms";
import { FormSection } from "@/components/app/FormSection";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Profile" };

const PROVIDER_NAMES: Record<string, string> = {
  credential: "email and password",
  google: "Google",
  github: "GitHub",
};

export default async function ProfilePage() {
  // The person's own account, whichever team they work in.
  const session = await requireSession();
  const providers = getDrizzle()
    .select({ providerId: account.providerId })
    .from(account)
    .where(eq(account.userId, session.user.id))
    .all()
    .map((row) => row.providerId);
  const methods = providers.map((id) => PROVIDER_NAMES[id] ?? id);

  return (
    <FormSection
      title="You"
      description={
        <>
          {session.user.email}
          {methods.length > 0 && <>. Signs in with {methods.join(" and ")}.</>}
        </>
      }
    >
      <ProfileForm name={session.user.name} />
    </FormSection>
  );
}
