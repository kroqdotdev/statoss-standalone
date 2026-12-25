import type { Metadata } from "next";
import { getDrizzle } from "@/db";
import { DeleteAccountForm } from "@/components/app/DeleteAccountForm";
import { FormSection } from "@/components/app/FormSection";
import { requireSession } from "@/lib/session";
import { seatsUsed } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Your data" };

export default async function DataPage() {
  const session = await requireSession();
  const others = seatsUsed(getDrizzle(), session.user.id) - 1;

  return (
    <>
      <FormSection
        title="Download"
        description="Everything the account holds, as one JSON file: pages and their settings, monitors, every stored check and the hourly and daily totals, incidents, templates, subscribers and deploy markers, including any request headers you typed, and the email addresses alerts go to. The other alert destinations, webhook secrets, API key hashes and the page password are left out."
      >
        <a href="/app/account/export" download className="btn-secondary">
          Download everything
        </a>
      </FormSection>
      <FormSection
        title="Delete this account"
        danger
        description={
          <>
            Removes the account, its sign-in methods, every status page with
            its monitors and history, and frees the page addresses. There is
            no undo.
            {others > 0 &&
              ` The ${others === 1 ? "other person" : `${others} others`} on your team lose${others === 1 ? "s" : ""} it too.`}
            
          </>
        }
      >
        <DeleteAccountForm email={session.user.email} />
      </FormSection>
    </>
  );
}
