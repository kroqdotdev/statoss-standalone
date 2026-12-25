"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { encode } from "uqr";
import type { ActionState } from "@/app/app/actions";
import { twoFactor } from "@/lib/auth-client";
import { FormMessage } from "./FormMessage";
import { FormSection } from "./FormSection";

type Step =
  | { kind: "idle" }
  | { kind: "scan"; uri: string; codes: string[] }
  | { kind: "codes"; codes: string[] };

/** The base32 key in an otpauth:// URI, for apps that cannot scan. */
function keyOf(uri: string): string {
  const key = new URL(uri).searchParams.get("secret") ?? "";
  return key.replace(/(.{4})/g, "$1 ").trim();
}

/** The URI as a QR code, one path of dark modules with a quiet border. */
function QrCode({ uri }: { uri: string }) {
  const { data, size } = encode(uri, { border: 2 });
  const d = data
    .flatMap((row, y) =>
      row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")),
    )
    .join("");
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="QR code for the authenticator app"
      className="size-44 rounded-lg bg-white"
      shapeRendering="crispEdges"
    >
      <path d={d} fill="#000" />
    </svg>
  );
}

function BackupCodes({ codes }: { codes: string[] }) {
  return (
    <>
      <p className="text-muted text-[13.5px] leading-relaxed">
        Backup codes, each good once if the app is lost. Keep them in a password
        manager; they are not shown again.
      </p>
      <ul className="bg-bg-sunken mt-3 grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg px-4 py-3 font-mono text-[14px] sm:max-w-sm">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
    </>
  );
}

/**
 * Two-factor sign-in with an authenticator app. Set up by scanning a code
 * and typing the first number the app shows; turned off, or given new
 * backup codes, with the password (or, without one, the session alone).
 */
export function TwoFactorSection({
  enabled,
  hasPassword,
}: {
  enabled: boolean;
  hasPassword: boolean;
}) {
  const router = useRouter();
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [state, setState] = useState<ActionState>({});
  const [busy, setBusy] = useState(false);

  const password = (form: HTMLFormElement) =>
    hasPassword ? String(new FormData(form).get("password") ?? "") : undefined;

  const run = async <T,>(
    call: () => Promise<{ data: T | null; error: { message?: string } | null }>,
  ): Promise<T | null> => {
    setBusy(true);
    setState({});
    const { data, error } = await call();
    setBusy(false);
    if (error) {
      setState({ error: error.message ?? "That did not work. Try again." });
      return null;
    }
    return data;
  };

  const start = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const pw = password(e.currentTarget);
    const data = await run(() =>
      twoFactor.enable(pw === undefined ? {} : { password: pw }),
    );
    if (data && "totpURI" in data && data.totpURI)
      setStep({
        kind: "scan",
        uri: data.totpURI,
        codes: data.backupCodes ?? [],
      });
  };

  const confirm = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (step.kind !== "scan") return;
    const code = String(new FormData(e.currentTarget).get("code") ?? "");
    const data = await run(() => twoFactor.verifyTotp({ code }));
    if (data) setStep({ kind: "codes", codes: step.codes });
  };

  // One password field, two buttons: which one was pressed decides.
  const change = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const pw = password(e.currentTarget);
    const body = pw === undefined ? {} : { password: pw };
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    if (submitter?.getAttribute("value") === "off") {
      if (await run(() => twoFactor.disable(body))) router.refresh();
      return;
    }
    const data = await run(() => twoFactor.generateBackupCodes(body));
    if (data) setStep({ kind: "codes", codes: data.backupCodes });
  };

  const done = () => {
    setStep({ kind: "idle" });
    router.refresh();
  };

  const passwordField = hasPassword && (
    <label className="block sm:max-w-sm">
      <span className="label">Your password</span>
      <input
        name="password"
        type="password"
        required
        autoComplete="current-password"
        className="field"
      />
    </label>
  );

  return (
    <FormSection
      title="Two-factor sign-in"
      description="A code from an authenticator app after the password, and after Google or GitHub."
    >
      {step.kind === "scan" ? (
        <form onSubmit={confirm} className="space-y-4">
          <p className="text-[14.5px]">
            Scan this with an authenticator app, then type the code it shows.
          </p>
          <QrCode uri={step.uri} />
          <p className="text-muted text-[13px]">
            Or type this key:{" "}
            <span className="text-ink font-mono" data-testid="totp-key">
              {keyOf(step.uri)}
            </span>
          </p>
          <label className="block sm:max-w-[12rem]">
            <span className="label">Code</span>
            <input
              name="code"
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              className="field font-mono tracking-widest"
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={busy} className="btn-primary">
              Turn on
            </button>
            <FormMessage state={state} />
          </div>
        </form>
      ) : step.kind === "codes" ? (
        <div>
          <BackupCodes codes={step.codes} />
          <button type="button" onClick={done} className="btn-primary mt-4">
            Done
          </button>
        </div>
      ) : enabled ? (
        <div className="space-y-6">
          <p className="text-[14.5px]">On, with an authenticator app.</p>
          <form onSubmit={change} className="space-y-4">
            {passwordField}
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                value="codes"
                disabled={busy}
                className="btn-secondary"
              >
                New backup codes
              </button>
              <button
                type="submit"
                value="off"
                disabled={busy}
                className="btn-secondary"
              >
                Turn off
              </button>
              <FormMessage state={state} />
            </div>
          </form>
        </div>
      ) : (
        <form onSubmit={start} className="space-y-4">
          {passwordField}
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={busy} className="btn-primary">
              Set up
            </button>
            <FormMessage state={state} />
          </div>
        </form>
      )}
    </FormSection>
  );
}
