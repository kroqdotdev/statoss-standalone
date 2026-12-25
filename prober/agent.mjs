// Node's fetch is undici, and undici publishes its default Agent under a
// global symbol; building another of the same kind needs no dependency.

/**
 * A new undici Agent with these options, or null where Node's fetch does
 * not expose one; the caller then uses fetch's default connections.
 * @param {object} options
 * @returns {any}
 */
export function undiciAgent(options) {
  new Headers(); // loads Node's undici, which sets the global dispatcher
  const current =
    /** @type {Record<symbol, { constructor?: unknown } | undefined>} */ (
      /** @type {unknown} */ (globalThis)
    )[Symbol.for("undici.globalDispatcher.1")];
  const Agent = /** @type {any} */ (current?.constructor);
  if (typeof Agent !== "function" || Agent.name !== "Agent") return null;
  return new Agent(options);
}
