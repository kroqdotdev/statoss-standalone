import { test as setup } from "@playwright/test";
import { OWNER_STATE, signIn } from "./journeys";

setup("the owner signs in", async ({ page }) => {
  await signIn(page);
  await page.context().storageState({ path: OWNER_STATE });
});
