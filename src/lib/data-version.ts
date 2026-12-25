/**
 * Counters that page data is cached against, so a render repeats the
 * database work only after something it shows has changed. The data version
 * moves with every tick's checks and every edit; the edit version only with
 * edits, which is what the long ranges, cached for minutes, are held to.
 * Both live on globalThis to survive dev hot reloads.
 */
const globals = globalThis as {
  __statusDataVersion?: number;
  __statusEditVersion?: number;
};

export function getDataVersion(): number {
  return globals.__statusDataVersion ?? 0;
}

export function getEditVersion(): number {
  return globals.__statusEditVersion ?? 0;
}

/** An edit (a monitor, a page, an incident): everything cached goes stale. */
export function bumpDataVersion(): void {
  globals.__statusDataVersion = getDataVersion() + 1;
  globals.__statusEditVersion = getEditVersion() + 1;
}

/**
 * New checks, or on a standby a fresh copy of the file: what is cached
 * per tick goes stale, the long ranges wait out their time.
 */
export function bumpCheckVersion(): void {
  globals.__statusDataVersion = getDataVersion() + 1;
}
