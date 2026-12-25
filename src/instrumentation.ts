export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.READ_ONLY === "1") {
    // Something else rewrites the database under this process, so the page
    // cache must not trust its version, and the probers are read again.
    const { bumpCheckVersion } = await import("./lib/data-version");
    await readProbers();
    setInterval(() => {
      bumpCheckVersion();
      void readProbers();
    }, 10_000);
    console.log("[start] read-only: status pages only");
    return;
  }
  const { applyConfigAtStart } = await import("./lib/config-file");
  await applyConfigAtStart();
  const { makeBootSecrets } = await import("./lib/boot-secrets");
  makeBootSecrets();
  await readProbers();
  // The browser journeys read what their seed wrote; checks would move it.
  if (process.env.SCHEDULER_DISABLED === "1") {
    console.log("[scheduler] disabled by SCHEDULER_DISABLED");
    return;
  }
  const { startScheduler } = await import("./lib/scheduler");
  startScheduler();
}

/** The probers' names and regions, which pages show from the first visit on. */
async function readProbers() {
  // Said again here: only then does the build leave SQLite out of the edge bundle.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { getDrizzle } = await import("./db");
    const { loadProbers } = await import("./lib/prober-registry");
    loadProbers(getDrizzle());
  } catch (err) {
    console.error("[start] could not read the probers", err);
  }
}
