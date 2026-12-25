// Run in a child process by http.test.ts: fails the way an app would.
import { flush, init } from "../../src/index.js";

const mode = process.env.CRASH_MODE;

init({
  dsn: process.env.STATOSS_DSN,
  release: "crash-test@1.0.0",
  integrations: { console: false, fetch: false },
  // "hang": sending never finishes, so nothing keeps the process alive.
  beforeSend: mode === "hang" ? () => new Promise(() => undefined) : undefined,
});

if (mode === "own-handler" || mode === "rejection-to-uncaught-listener") {
  process.on("uncaughtException", (error, origin) => {
    console.log(`app handled: ${error.message} (${origin})`);
    void flush().then(() => process.exit(0));
  });
}
if (mode === "rejection-own-listener") {
  process.on("unhandledRejection", (reason) => {
    console.log(`app handled: ${(reason as Error).message}`);
  });
}

if (mode?.startsWith("rejection")) {
  void Promise.reject(new Error("nobody awaited this"));
  setTimeout(() => console.log("still running"), 300);
} else {
  setTimeout(() => {
    throw new Error("crash in a timer");
  }, 5);
}
