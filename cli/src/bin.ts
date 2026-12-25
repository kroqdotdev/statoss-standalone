#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { run } from "./main.ts";

// Loading a statoss.config.ts or .js from a package.json without "type"
// makes Node warn about reparsing it; that is the project's own business.
process.removeAllListeners("warning");
process.on("warning", (w: Error & { code?: string }) => {
  if (w.code === "MODULE_TYPELESS_PACKAGE_JSON") return;
  if (w.name === "ExperimentalWarning" && /type stripping/i.test(w.message))
    return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

// Ctrl-C ends a command that runs until then (statoss logs tail), and a
// second one the process. Only such a command asks for the signal, so for
// the others Ctrl-C stops the process as it always does.
let interrupt: AbortController | undefined;
function interrupted(): AbortSignal {
  if (!interrupt) {
    const controller = new AbortController();
    process.on("SIGINT", () => {
      if (controller.signal.aborted) process.exit(130);
      controller.abort();
    });
    interrupt = controller;
  }
  return interrupt.signal;
}

run(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  ask,
  fetch: globalThis.fetch,
  color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
  get signal() {
    return interrupted();
  },
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(
      `statoss failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
