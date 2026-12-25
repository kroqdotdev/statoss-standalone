import type { Metadata } from "next";
import type { ReactNode } from "react";
import { getDrizzle } from "@/db";
import { SettingsSection } from "@/components/app/SettingsSection";
import { DomainStep, SsoSetupForm, TestStep } from "@/components/app/SsoForms";
import { Wordmark } from "@/components/Wordmark";
import {
  domainsOf,
  lastTest,
  providerIdFor,
  serviceProviderValues,
  teamProvider,
} from "@/lib/sso";
import { asMaker, linkByToken, wasSpent } from "@/lib/sso-link";
import { domainRecord, SSO_KINDS } from "@/lib/sso-setup";
import {
  activateSsoByLink,
  checkSsoDomainByLink,
  saveSsoByLink,
} from "./actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Set up single sign-on",
  robots: { index: false, follow: false },
};

function Frame({
  title,
  lead,
  children,
}: {
  title: string;
  lead?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <main className="mx-auto w-full max-w-[52rem] flex-1 px-5 py-8 sm:px-10 sm:py-10">
      <Wordmark />
      <h1 className="mt-10 text-[26px] leading-tight font-medium">{title}</h1>
      {lead && (
        <p className="text-muted mt-3 max-w-[38rem] text-[15px] leading-relaxed">
          {lead}
        </p>
      )}
      <div className="mt-8">{children}</div>
    </main>
  );
}

/**
 * The setup link (src/lib/sso-link.ts): a team's single sign-on set up by
 * someone with no StatOSS account, in the dashboard's three steps.
 */
export default async function SsoSetupLinkPage(
  props: PageProps<"/sso/setup/[token]">,
) {
  const { token } = await props.params;
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const open = linkByToken(db, token, now);
  if (!open)
    return wasSpent(db, token) ? (
      <Frame
        title="Single sign-on is on"
        lead="People from your domain can sign in to StatOSS through your identity provider. The team's owner and admins were told. You can close this page."
      />
    ) : (
      <Frame
        title="This link no longer works"
        lead="It was used, withdrawn, or is more than 7 days old. Ask the person who sent it for a new one."
      />
    );

  const who = open.maker.name || open.maker.email;
  // A team starts out named after its owner; then its name adds nothing.
  const team = open.teamName !== open.maker.name ? ` ${open.teamName}` : "";
  const lead = (
    <>
      {who} ({open.maker.email}) asked you to connect your identity provider to
      their StatOSS team{team}. People from your email domain will then sign in
      through it.
    </>
  );
  const title = "Set up single sign-on";
  const provider = teamProvider(db, open.teamId);
  const providerId = provider?.providerId ?? providerIdFor(open.teamId);
  const ours = serviceProviderValues(providerId);
  const save = saveSsoByLink.bind(null, token);

  if (!provider)
    return (
      <Frame title={title} lead={lead}>
        <SettingsSection title="Set up">
          <SsoSetupForm ours={ours} save={save} />
        </SettingsSection>
      </Frame>
    );

  if (provider.status === "active")
    return (
      <Frame
        title="Single sign-on is on"
        lead={`It was turned on for @${domainsOf(provider)[0]} from the dashboard. You can close this page.`}
      />
    );

  const domain = domainsOf(provider)[0];
  const kind = SSO_KINDS[provider.kind as keyof typeof SSO_KINDS];
  const record = provider.domainVerified
    ? null
    : await asMaker(open, (headers) => domainRecord(headers, provider));
  const test = lastTest(provider.providerId);
  return (
    <Frame title={title} lead={lead}>
      <SettingsSection title="Identity provider">
        <p className="text-[14.5px]">
          {kind?.name ?? provider.kind}, for @{domain}.
        </p>
        <SsoSetupForm ours={ours} again save={save} />
      </SettingsSection>
      <SettingsSection title="Domain">
        {provider.domainVerified ? (
          <p className="text-[14.5px]">@{domain} is proven.</p>
        ) : record && "error" in record ? (
          <p className="text-fail text-[14px]">{record.error}</p>
        ) : (
          record && (
            <DomainStep
              record={record}
              check={checkSsoDomainByLink.bind(null, token)}
            />
          )
        )}
      </SettingsSection>
      {provider.domainVerified && (
        <SettingsSection title="Test and turn on">
          <TestStep
            providerId={provider.providerId}
            test={
              test && now - test.at < 30 * 60_000
                ? { email: test.email, name: test.name }
                : null
            }
            activate={activateSsoByLink.bind(null, token)}
            returnTo={`/sso/setup/${token}`}
          />
        </SettingsSection>
      )}
    </Frame>
  );
}
