import { getDrizzle } from "@/db";
import {
  alertAddressByToken,
  confirmAlertAddress,
  type AlertSource,
} from "@/lib/alert-address";
import { joinNames } from "@/lib/emails/account";
import { plainPage } from "@/lib/plain-page";

export const dynamic = "force-dynamic";

/** "Northwind", "Northwind and Acme", or the account when no page ticks the address yet. */
function whose({ pages, ownerEmail }: AlertSource): {
  name: string;
  alerts: string;
} {
  if (pages.length === 0)
    return {
      name: `the StatOSS account ${ownerEmail}`,
      alerts: "the down, slow and recovery alerts of the pages that pick it",
    };
  if (pages.length === 1)
    return {
      name: pages[0],
      alerts:
        "the page's down, slow and recovery alerts, and its monthly report if it has one",
    };
  return {
    name: joinNames(pages),
    alerts:
      "these pages' down, slow and recovery alerts, and their monthly reports if they have them",
  };
}

/**
 * The link in the email that asks whether an account's alerts may come to
 * an address. GET shows a button, since mail scanners follow links; the
 * button POSTs and the address starts getting the alerts.
 */
async function handle(request: Request): Promise<Response> {
  let token = new URL(request.url).searchParams.get("token") ?? "";
  const db = getDrizzle();
  const gone = {
    title: "This link is no longer valid",
    body: "The address may already be confirmed, or the owner removed it since.",
    token: null,
  };
  if (request.method !== "POST") {
    const found = alertAddressByToken(db, token);
    return found
      ? plainPage(
          {
            title: `Send alerts for ${whose(found).name} here?`,
            body: `${found.address} will get ${whose(found).alerts}.`,
            token,
            button: "Send alerts here",
          },
          200,
        )
      : plainPage(gone, 404);
  }
  const form = await request.formData().catch(() => null);
  if (!token) token = String(form?.get("token") ?? "");
  const done = confirmAlertAddress(db, token);
  return done
    ? plainPage(
        {
          title: "Confirmed",
          body: `Alerts for ${whose(done).name} now go to ${done.address}.`,
          token: null,
        },
        200,
      )
    : plainPage(gone, 404);
}

export const GET = handle;
export const POST = handle;
