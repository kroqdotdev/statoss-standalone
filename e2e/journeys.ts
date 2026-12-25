import {
  expect,
  test as base,
  type Locator,
  type Page,
} from "@playwright/test";

/**
 * What every journey gets: a page that measures itself for sideways
 * overflow after each screen, and a way to sign in as the seeded owner.
 */

export const OWNER = {
  email: "owner@example.com",
  password: "journey-Passw0rd",
};

/** The person each project invites (seeded in e2e/seed.ts). */
export function teammate(project: string) {
  return {
    email: `teammate-${project}@example.com`,
    name: `Tess ${project}`,
    password: "teammate-Passw0rd",
  };
}

/** The journeys' database, read by a journey that needs what no screen shows. */
export const E2E_DIR = process.env.E2E_DIR ?? ".e2e";
export const JOURNEY_DB = `${E2E_DIR}/e2e.db`;

/** Elements that run past the viewport's right edge, ignoring intentional scrollers. */
export async function overflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const de = document.documentElement;
    const vw = de.clientWidth;
    const out: string[] = [];
    if (de.scrollWidth > vw + 1) out.push(`page ${vw}->${de.scrollWidth}`);
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right <= vw + 1 && r.left >= -1) continue;
      if (getComputedStyle(el).position === "fixed") continue;
      // Inside a scroller, or clipped by an ancestor that fits: not overflow.
      let p = el.parentElement;
      let contained = false;
      while (p && p !== document.body) {
        const o = getComputedStyle(p).overflowX;
        const pr = p.getBoundingClientRect();
        if (
          ((o === "auto" || o === "scroll") && p.scrollWidth > p.clientWidth) ||
          ((o === "hidden" || o === "clip") &&
            pr.right <= vw + 1 &&
            pr.left >= -1)
        ) {
          contained = true;
          break;
        }
        p = p.parentElement;
      }
      if (contained) continue;
      const cls =
        typeof el.className === "string"
          ? el.className.split(" ").slice(0, 3).join(".")
          : "";
      out.push(
        `${el.tagName.toLowerCase()}.${cls} [${Math.round(r.left)},${Math.round(r.right)}]`,
      );
      if (out.length >= 5) break;
    }
    return out;
  });
}

/** Opens a path and checks that nothing sticks out sideways. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.waitForLoadState("load");
  await expectNoOverflow(page, path);
}

export async function expectNoOverflow(
  page: Page,
  where: string,
): Promise<void> {
  const over = await overflow(page);
  expect(over, `sideways overflow on ${where}`).toEqual([]);
}

/**
 * On a phone Issues, Events and Logs keep the environment, the range, the
 * sort, the level and Views behind one "Filters" control: opens it, so a
 * journey can use them. On a wide screen they are on the page, and an open
 * control is left open.
 */
export async function showFilters(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 1280) >= 640) return;
  const more = page.locator("summary").filter({ hasText: /^Filters/ });
  await expect(more).toBeVisible();
  const open = await more.evaluate(
    (s) => (s.parentElement as HTMLDetailsElement).open,
  );
  if (!open) await more.click();
}

export async function signIn(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForURL(/\/app/);
}

/** A setting's form on the Server screen, by its key in src/lib/settings.ts. */
export function settingForm(page: Page, key: string): Locator {
  return page.locator("main form").filter({
    has: page.locator(`input[name="key"][value="${key}"]`),
    visible: true,
  });
}

/** What a setting's form asks for. */
export function settingField(form: Locator): Locator {
  return form.locator('[name="value"]');
}

/** The stand-in for Slack the app is pointed at (e2e/fake-slack.mjs). */
export const FAKE_SLACK = `http://localhost:${process.env.FAKE_SLACK_PORT ?? 3223}`;
/** The stand-in identity provider (e2e/fake-idp.mjs), at the same port the config starts it on. */
export const FAKE_IDP = `http://localhost:${process.env.FAKE_IDP_PORT ?? 3225}`;

/**
 * The link in the newest mail to an address whose subject matches, once it
 * is there: the first address in its text that holds `path`.
 */
export async function mailedLink(
  to: string,
  subject: RegExp,
  path: string,
): Promise<string> {
  let link = "";
  await expect
    .poll(async () => {
      const mails = (await (
        await fetch(`${FAKE_SLACK}/mail`)
      ).json()) as Array<{
        to: string[];
        subject: string;
        text: string;
      }>;
      const mail = mails.findLast(
        (m) => m.to.includes(to) && subject.test(m.subject),
      );
      link =
        mail?.text.match(/https?:\/\/\S+/g)?.find((l) => l.includes(path)) ??
        "";
      return link;
    }, `a mail to ${to} with ${path}`)
    .not.toBe("");
  return link;
}

/** Where the signed-in owner's cookies are kept between journeys. */
export const OWNER_STATE = `${E2E_DIR}/owner.json`;

export const test = base;
export { expect };
