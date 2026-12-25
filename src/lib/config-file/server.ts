import { overridePlace, registerRegion } from "../regions";
import { pageDestinationsIn, type FileConfig } from "./schema";

/**
 * What the file says about the server itself, which the rest of the app
 * reads from the environment: the mail server and what the check locations
 * are called. A variable that is set wins over the file.
 */

const globals = globalThis as {
  /** The variables the file filled in, which it may change again. */
  __statossFromFile?: Set<string>;
  __statossMailer?: unknown;
};

/** Sets a variable the environment left empty, or empties it again. Gives whether it changed. */
function fill(name: string, value: string | undefined): boolean {
  const ours = (globals.__statossFromFile ??= new Set());
  if (process.env[name] && !ours.has(name)) return false;
  if ((process.env[name] || undefined) === value) return false;
  if (value === undefined) {
    delete process.env[name];
    ours.delete(name);
  } else {
    process.env[name] = value;
    ours.add(name);
  }
  return true;
}

export function applyServer(
  config: FileConfig,
  warn: (message: string) => void,
): void {
  applySmtp(config, warn);
  const { home, ...others } = config.probers;
  fill("HOME_LABEL", home?.label);
  fill("HOME_REGION", home?.region);
  for (const [name, { label, region }] of Object.entries(others)) {
    const key = region === undefined ? null : registerRegion(region);
    overridePlace(name, {
      ...(label !== undefined ? { label } : {}),
      ...(key !== null ? { region: key } : {}),
    });
  }
}

function applySmtp(config: FileConfig, warn: (message: string) => void): void {
  const ours = globals.__statossFromFile?.has("SMTP_HOST") === true;
  const smtp = config.alerts?.smtp;
  if (!process.env.SMTP_HOST || ours) {
    const changed = [
      fill("SMTP_HOST", smtp?.host),
      fill("SMTP_PORT", smtp ? String(smtp.port) : undefined),
      fill("SMTP_USER", smtp?.user),
      fill("MAIL_FROM", smtp?.from),
    ].some(Boolean);
    // The next mail opens a connection to the server the file names now.
    if (changed) globals.__statossMailer = undefined;
    if (smtp && !process.env.SMTP_PASS)
      warn(
        "alerts.smtp needs the password in the environment variable SMTP_PASS",
      );
  }
  const mails = config.pages.some((page) =>
    pageDestinationsIn(config, page).some((d) => "email" in d),
  );
  if (mails && !process.env.SMTP_HOST)
    warn(
      "alerts go to an email address, but no mail server is set: add alerts.smtp or SMTP_HOST",
    );
}
