// A cap on how many things run at once. The prober runs every batch it is
// handed through one of these, so a burst of jobs (a shared dependency
// taking a hundred sites down in the same minute) opens a handful of
// connections at a time instead of all of them at once: fired together,
// every check's clock would count the others' TLS handshakes.

/**
 * Returns a function that runs `task` once a slot is free. Tasks start in
 * the order they were queued.
 * @param {number} max Slots. Less than one means no limit.
 * @returns {<T>(task: () => Promise<T>) => Promise<T>}
 */
export function limiter(max) {
  let active = 0;
  /** @type {Array<() => void>} */
  const waiting = [];
  const release = () => {
    active--;
    const next = waiting.shift();
    if (next) next();
  };
  return async (task) => {
    if (max >= 1) {
      if (active >= max) await new Promise((resolve) => waiting.push(resolve));
      active++;
    }
    try {
      return await task();
    } finally {
      if (max >= 1) release();
    }
  };
}
