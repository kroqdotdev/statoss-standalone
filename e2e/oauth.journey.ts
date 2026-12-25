import { createHash, randomBytes } from "node:crypto";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import {
  expect,
  expectNoOverflow,
  mailedLink,
  open,
  OWNER,
  OWNER_STATE,
  settingField,
  settingForm,
  test,
} from "./journeys";

/**
 * Connecting an app with OAuth, as the seeded owner. A client registers,
 * the owner approves it on the consent page, the client trades the code for
 * tokens and calls the MCP, and Connected apps lists the grant until the
 * owner revokes it. Signed out, the consent page sends the person to sign
 * in and back, and, while sign-up is open, a new person to sign up, confirm
 * the address and back.
 */

test.use({ storageState: OWNER_STATE });

/** Where the client listens; the browser's visit there is answered by the journey. */
const CALLBACK = "http://127.0.0.1:47123/callback";
const AT_CALLBACK = /^http:\/\/127\.0\.0\.1:47123\/callback/;

async function registerClient(
  request: APIRequestContext,
  name: string,
): Promise<string> {
  const res = await request.post("/oauth/register", {
    data: {
      client_name: name,
      // A native client: any port on this computer.
      redirect_uris: ["http://127.0.0.1/callback"],
      application_type: "native",
    },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

function authorizePath(
  base: string,
  clientId: string,
  challenge: string,
  state: string,
): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope: "read write",
    resource: `${base}/api/v1/mcp`,
  });
  return `/oauth/authorize?${query}`;
}

/** A 2026-07-28 tools/list at the keyed MCP endpoint. */
function listTools(request: APIRequestContext, accessToken: string) {
  return request.post("/api/v1/mcp", {
    headers: {
      authorization: `Bearer ${accessToken}`,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
  });
}

async function answerCallback(page: Page): Promise<void> {
  await page.route(AT_CALLBACK, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<p>Back in the agent.</p>",
    }),
  );
}

test("an agent is approved, calls the MCP, and is revoked on Connected apps", async ({
  page,
  request,
}, info) => {
  const base = info.project.use.baseURL!;
  const name = `Journey agent ${info.project.name}`;
  const clientId = await registerClient(request, name);
  const { verifier, challenge } = pkce();
  const state = `st-${info.project.name}`;
  await answerCallback(page);

  await open(page, authorizePath(base, clientId, challenge, state));
  await expect(
    page.getByRole("heading", { name: `Connect ${name}` }),
  ).toBeVisible();
  await expect(page.getByText("127.0.0.1:47123")).toBeVisible();
  await expect(page.getByText(`Signed in as ${OWNER.email}.`)).toBeVisible();
  await page.getByLabel("Read and write").check();
  await page.getByRole("button", { name: "Allow" }).click();
  await page.waitForURL(AT_CALLBACK);
  const back = new URL(page.url());
  expect(back.searchParams.get("state")).toBe(state);
  expect(back.searchParams.get("iss")).toBe(new URL(base).origin);
  const code = back.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokens = await request.post("/oauth/token", {
    form: {
      grant_type: "authorization_code",
      client_id: clientId,
      code: code!,
      code_verifier: verifier,
      redirect_uri: CALLBACK,
    },
  });
  expect(tokens.status()).toBe(200);
  const { access_token: access, scope } = (await tokens.json()) as {
    access_token: string;
    scope: string;
  };
  expect(scope).toBe("read write");
  const listed = await listTools(request, access);
  expect(listed.status()).toBe(200);
  const names = (
    (await listed.json()) as { result: { tools: Array<{ name: string }> } }
  ).result.tools.map((t) => t.name);
  expect(names).toContain("list_pages");
  expect(names).toContain("create_monitor");

  await open(page, "/app/account/connected-apps");
  await expectNoOverflow(page, "Connected apps");
  const row = page.locator("li", { hasText: name });
  await expect(row).toContainText("read and write");
  await expect(row).toContainText("every app");
  await expect(row).toContainText("Used");
  // Revoking sits in the row's menu, behind the browser's own dialog.
  page.on("dialog", (d) => d.accept());
  await row.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Revoke" }).click();
  await expect(page.locator("li", { hasText: name })).toHaveCount(0);

  const after = await listTools(request, access);
  expect(after.status()).toBe(401);
  const refused = after.headers()["www-authenticate"];
  expect(refused).toContain('error="invalid_token"');
  const metadata = `resource_metadata="${new URL(base).origin}/.well-known/oauth-protected-resource/api/v1/mcp"`;
  expect(refused).toContain(metadata);
});

/** Clicks Log in until sign-in's rate limit lets the press through. */
async function pressPastRateLimit(
  page: Page,
  button: Locator,
  arrived: RegExp,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await button.click();
    const refused = page
      .locator("[role=alert]", { hasText: "Too many requests" })
      .waitFor({ timeout: 15_000 })
      .then(() => true);
    const through = page
      .waitForURL(arrived, { timeout: 15_000 })
      .then(() => false);
    if (!(await Promise.race([refused, through]))) return;
    await page.waitForTimeout(10_500);
  }
  throw new Error("still refused after four tries");
}

test("signed out, the consent page signs the person in and comes back; a no goes back to the agent", async ({
  browser,
  request,
}, info) => {
  test.setTimeout(120_000);
  const base = info.project.use.baseURL!;
  const name = `Signed-out agent ${info.project.name}`;
  const clientId = await registerClient(request, name);
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  await answerCallback(page);

  await page.goto(
    authorizePath(base, clientId, pkce().challenge, "st-signed-out"),
  );
  await page.waitForURL(/\/login\?oauth=/);
  await expectNoOverflow(page, "sign in for an app");
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await pressPastRateLimit(
    page,
    page.getByRole("button", { name: "Log in" }),
    /\/oauth\/authorize\?/,
  );
  await expect(
    page.getByRole("heading", { name: `Connect ${name}` }),
  ).toBeVisible();
  await expectNoOverflow(page, "the consent page after signing in");

  await page.getByRole("button", { name: "Deny" }).click();
  await page.waitForURL(AT_CALLBACK);
  const back = new URL(page.url());
  expect(back.searchParams.get("error")).toBe("access_denied");
  expect(back.searchParams.get("state")).toBe("st-signed-out");
  expect(back.searchParams.has("code")).toBe(false);
  await context.close();
});

/** Says on Server who may sign up, or puts the default back. */
async function signUpFor(page: Page, who: "open" | null): Promise<void> {
  await open(page, "/app/server");
  const form = settingForm(page, "signup");
  if (who === null) {
    await form.getByRole("button", { name: "Reset to default" }).click();
    await expect(settingField(form)).toHaveValue("invite");
    return;
  }
  await settingField(form).selectOption(who);
  await form.getByRole("button", { name: "Save" }).click();
  await expect(
    form.getByRole("button", { name: "Reset to default" }),
  ).toBeVisible();
}

test("with sign-up open, a new person starts at an agent's consent page, signs up, confirms the address and lands on it", async ({
  page: owner,
  browser,
  request,
}, info) => {
  const base = info.project.use.baseURL!;
  const name = `New-person agent ${info.project.name}`;
  const email = `agent-signup-${info.project.name}@example.com`;
  const clientId = await registerClient(request, name);
  await signUpFor(owner, "open");
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  try {
    const page = await context.newPage();
    await answerCallback(page);

    await page.goto(
      authorizePath(base, clientId, pkce().challenge, "st-new-person"),
    );
    await page.waitForURL(/\/login\?oauth=/);
    // Sign-up from the login page keeps the request.
    await page.getByRole("link", { name: "Create an account" }).click();
    await page.waitForURL(/\/signup\?oauth=/);
    await expectNoOverflow(page, "sign up for an app");
    expect(
      await page.getByRole("link", { name: "Log in" }).getAttribute("href"),
    ).toMatch(/^\/login\?oauth=/);

    await page.getByLabel("Name").fill("New Person");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("new-person-Passw0rd");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.waitForURL(/\/check-email\?email=.*&oauth=/);
    await expect(
      page.getByText("We sent a confirmation link to"),
    ).toBeVisible();

    // Nobody is signed in until the address is confirmed.
    await page.goto("/app");
    await page.waitForURL(/\/login/);
    await page.goto(
      await mailedLink(email, /^Confirm your email/, "/verify-email"),
    );
    await page.waitForURL(/\/oauth\/authorize\?/);
    const query = new URL(page.url()).searchParams;
    expect(query.get("client_id")).toBe(clientId);
    expect(query.get("state")).toBe("st-new-person");
    await expect(
      page.getByRole("heading", { name: `Connect ${name}` }),
    ).toBeVisible();
    await expect(page.getByText(`Signed in as ${email}.`)).toBeVisible();
    // The new person's own team is there to pick.
    await expect(page.getByText("New Person").first()).toBeVisible();
    await expectNoOverflow(page, "the consent page after signing up");

    await page.getByRole("button", { name: "Allow" }).click();
    await page.waitForURL(AT_CALLBACK);
    const back = new URL(page.url());
    expect(back.searchParams.get("state")).toBe("st-new-person");
    expect(back.searchParams.get("code")).toBeTruthy();
  } finally {
    await context.close();
    await signUpFor(owner, null);
  }
});
