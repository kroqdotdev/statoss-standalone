import { viewerInviteMessage, viewerLinkMessage } from "./emails/subscriber";
import { pageFrom, sendSubscriberMail } from "./mail";
import { subscriberBrand } from "./subscribers";

/*
 * The mail a private page sends its viewers: a sign-in link, and a note to
 * someone added to its list (src/lib/page-viewers.ts).
 */

/** The sign-in link, mailed from the page's name. */
export async function sendViewerLink(
  page: { id: string; name: string },
  base: string,
  email: string,
  token: string,
  next: string,
): Promise<void> {
  const root = base.replace(/\/$/, "");
  const link = `${root}/unlock?link=${encodeURIComponent(token)}${
    next ? `&next=${encodeURIComponent(next)}` : ""
  }`;
  await sendSubscriberMail({
    from: pageFrom(page.name),
    to: email,
    ...viewerLinkMessage(
      page,
      link,
      subscriberBrand({ id: page.id, name: page.name, url: root }),
    ),
  });
}

/** Tells someone added to the list where the page is. */
export async function sendViewerInvite(
  page: { id: string; name: string },
  url: string,
  email: string,
): Promise<void> {
  await sendSubscriberMail({
    from: pageFrom(page.name),
    to: email,
    ...viewerInviteMessage(
      page,
      url,
      subscriberBrand({ id: page.id, name: page.name, url }),
    ),
  });
}
