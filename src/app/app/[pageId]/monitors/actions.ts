"use server";

import { checkNow } from "@/app/app/actions";

/**
 * The monitor menus' actions. A menu posts a form and shows no answer, so
 * each is the tab's own action without its message; the row it refreshes
 * says what the check found.
 */

/** Runs one check right away, from a row's menu. */
export async function checkNowFromMenu(formData: FormData): Promise<void> {
  await checkNow({}, formData);
}
