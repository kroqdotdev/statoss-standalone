import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { FormSection } from "@/components/app/FormSection";
import {
  ActiveSso,
  DomainStep,
  SsoLinkInvite,
  SsoSetupForm,
  TestStep,
} from "@/components/app/SsoForms";
import { openSetupLink } from "@/lib/sso-link";
import { LocalTime } from "@/components/LocalTime";
import { requireTeam } from "@/lib/session";
import {
  domainsOf,
  lastTest,
  providerIdFor,
  serviceProviderValues,
  teamProvider,
} from "@/lib/sso";
import { domainRecord, SSO_KINDS } from "@/lib/sso-setup";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Single sign-on" };

/**
 * The team's single sign-on, in the order it is set up: our values and
 * theirs, the domain, a test sign-in, then on. Once on: who set it up,
 * whether it is required, the certificate's date, and removing it.
 */
export default async function SsoPage() {
  const { team } = await requireTeam();
  if (!canManage(team)) notFound();
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const provider = teamProvider(db, team.id);
  const providerId = provider?.providerId ?? providerIdFor(team.id);
  const ours = serviceProviderValues(providerId);
  const link = openSetupLink(db, team.id, now);
  const invite = (
    <FormSection title="Your IT admin">
      <SsoLinkInvite
        open={link ? { sentTo: link.sentTo, expiresAt: link.expiresAt } : null}
      />
    </FormSection>
  );

  if (!provider)
    return (
      <>
        <FormSection title="Set up">
          <SsoSetupForm ours={ours} />
        </FormSection>
        {invite}
      </>
    );

  const domain = domainsOf(provider)[0];
  const kind = SSO_KINDS[provider.kind as keyof typeof SSO_KINDS];

  if (provider.status === "active")
    return (
      <ActiveSso
        domain={domain}
        kindName={kind?.name ?? provider.kind}
        saml={kind?.protocol === "saml"}
        required={provider.requireSso}
        activated={
          provider.activatedAt && (
            <>
              On since{" "}
              <LocalTime
                ts={provider.activatedAt.getTime()}
                style="when"
                now={now}
              />
              {provider.activatedBy && `, by ${provider.activatedBy}`}.
            </>
          )
        }
        certificate={
          provider.certExpiresAt && (
            <>
              The SAML certificate expires on{" "}
              <LocalTime
                ts={provider.certExpiresAt.getTime()}
                style="day"
                now={now}
              />
              .
            </>
          )
        }
      />
    );

  const record = provider.domainVerified
    ? null
    : await domainRecord(await headers(), provider);
  const test = lastTest(provider.providerId);
  return (
    <>
      <FormSection title="Identity provider">
        <p className="text-[14.5px]">
          {kind?.name ?? provider.kind}, for @{domain}.
        </p>
        <SsoSetupForm ours={ours} again />
      </FormSection>
      <FormSection title="Domain">
        {provider.domainVerified ? (
          <p className="text-[14.5px]">@{domain} is proven.</p>
        ) : record && "error" in record ? (
          <p className="text-fail text-[14px]">{record.error}</p>
        ) : (
          record && <DomainStep record={record} />
        )}
      </FormSection>
      {invite}
      {provider.domainVerified && (
        <FormSection title="Test and turn on">
          <TestStep
            providerId={provider.providerId}
            test={
              test && now - test.at < 30 * 60_000
                ? { email: test.email, name: test.name }
                : null
            }
          />
        </FormSection>
      )}
    </>
  );
}
