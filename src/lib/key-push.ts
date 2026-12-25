/**
 * The ask for the next key push (src/lib/errors-sync.ts), apart from the
 * sync itself so billing can ask without loading it.
 */

const wanted = globalThis as {
  __statossKeysWanted?: boolean;
  __statossKeysRun?: () => void;
};

/**
 * Asks for the keys to be pushed, after an app, a key or what a team may
 * send changed: at once when the scheduler has said how (onKeyPush), else
 * on its next errors run. On globalThis, since the server actions and the
 * scheduler can each load their own copy of this module.
 */
export function wantKeyPush(): void {
  wanted.__statossKeysWanted = true;
  const run = wanted.__statossKeysRun;
  // After the caller's own writes, which may still be in a transaction.
  if (run) setTimeout(run, 0);
}

/** Whether a push was asked for since the last call, clearing the ask. */
export function takeKeyPush(): boolean {
  const asked = wanted.__statossKeysWanted === true;
  wanted.__statossKeysWanted = false;
  return asked;
}

/**
 * The scheduler's errors run, started by each ask. It takes the ask
 * itself, and does nothing while a run is going or it is backing off; the
 * ask then waits for its next interval.
 */
export function onKeyPush(run: (() => void) | undefined): void {
  wanted.__statossKeysRun = run;
}
