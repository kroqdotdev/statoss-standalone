"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Cloudflare Turnstile, loaded in a frame from the app's own host (see
 * src/app/turnstile/route.ts). Invisible unless Cloudflare wants a click;
 * once shown it stays, so nothing under it moves when the check passes.
 *
 * Inside a plain form (the subscribe box) it writes the token into a hidden
 * field, loads only once someone starts filling the form in, and holds a
 * submit back until the token is there. A form driven by script (sign-up)
 * passes onToken instead and sends the token itself, and says why its
 * button waits with CheckWait.
 */
export function HumanCheck({
  frame,
  name,
  onToken,
  onShown,
  lazy = false,
}: {
  /** The frame's address; null renders nothing. */
  frame: string | null;
  /** The hidden field's name, for a plain form. */
  name?: string;
  onToken?: (token: string | null) => void;
  /** Whether Cloudflare shows its box and wants a click. */
  onShown?: (shown: boolean) => void;
  /** Wait for the first focus in the surrounding form before loading. */
  lazy?: boolean;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const [load, setLoad] = useState(!lazy);
  const [shown, setShown] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [slow, setSlow] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const tokenRef = useRef<string | null>(null);
  const pending = useRef<HTMLElement | null | undefined>(undefined);
  const onTokenRef = useRef(onToken);
  const onShownRef = useRef(onShown);
  useEffect(() => {
    onTokenRef.current = onToken;
    onShownRef.current = onShown;
  });

  // The first focus in the form, or an attempt to submit it, loads the frame.
  useEffect(() => {
    if (!frame || load) return;
    const form = holder.current?.closest("form");
    if (!form) return;
    const start = () => setLoad(true);
    form.addEventListener("focusin", start, { once: true });
    form.addEventListener("pointerdown", start, { once: true });
    return () => {
      form.removeEventListener("focusin", start);
      form.removeEventListener("pointerdown", start);
    };
  }, [frame, load]);

  // Listens from the start: an eagerly loaded frame may have its token
  // before the page is hydrated, so the page also asks for it.
  useEffect(() => {
    if (!frame) return;
    const origin = new URL(frame, window.location.href).origin;
    const listen = (e: MessageEvent) => {
      if (e.origin !== origin) return;
      const data = e.data as { source?: string; type?: string; token?: string };
      if (data?.source !== "statoss-turnstile") return;
      if (data.type === "show") {
        setShown(true);
        onShownRef.current?.(true);
      } else if (data.type === "hide") {
        // The box stays where it is, showing Cloudflare's "Success!": were
        // it to fold away, the button under it would jump up just as the
        // visitor reaches for it, and the click would land below it.
        onShownRef.current?.(false);
      } else if (data.type === "token" && data.token) {
        tokenRef.current = data.token;
        setToken(data.token);
        setSlow(false);
        onTokenRef.current?.(data.token);
      } else if (data.type === "expired" || data.type === "error") {
        tokenRef.current = null;
        setToken(null);
        onTokenRef.current?.(null);
        if (data.type === "error") {
          setShown(true);
          onShownRef.current?.(true);
        }
      }
    };
    window.addEventListener("message", listen);
    frameRef.current?.contentWindow?.postMessage(
      { source: "statoss-turnstile-page", type: "ask" },
      origin,
    );
    return () => window.removeEventListener("message", listen);
  }, [frame]);

  // A check that has not answered in ten seconds says why it may not.
  useEffect(() => {
    if (!frame || !load) return;
    const timer = setTimeout(() => {
      if (!tokenRef.current) setSlow(true);
    }, 10_000);
    return () => clearTimeout(timer);
  }, [frame, load, token]);

  // A plain form waits for the token, then goes on with the same button.
  useEffect(() => {
    if (!frame || !name) return;
    const form = holder.current?.closest("form");
    if (!form) return;
    const hold = (e: SubmitEvent) => {
      const submitter = e.submitter as HTMLElement | null;
      // "Add to Slack" sends no mail from here and needs no check.
      if (submitter?.hasAttribute("formnovalidate")) return;
      if (tokenRef.current) return;
      e.preventDefault();
      pending.current = submitter;
      setLoad(true);
      setWaiting(true);
    };
    form.addEventListener("submit", hold);
    return () => form.removeEventListener("submit", hold);
  }, [frame, name]);

  useEffect(() => {
    if (!token || pending.current === undefined) return;
    const form = holder.current?.closest("form");
    const submitter = pending.current;
    pending.current = undefined;
    setWaiting(false);
    form?.requestSubmit(
      submitter instanceof HTMLButtonElement ? submitter : undefined,
    );
  }, [token]);

  if (!frame) return null;
  return (
    <div ref={holder} className="w-full">
      {name && <input type="hidden" name={name} value={token ?? ""} />}
      {load && (
        <iframe
          ref={frameRef}
          src={frame}
          title="Check that a person is filling in this form"
          className="block border-0"
          style={{
            width: shown ? 300 : 1,
            height: shown ? 70 : 1,
            opacity: shown ? 1 : 0,
          }}
        />
      )}
      {slow && !token && !shown ? (
        <p role="status" className="text-muted text-[13px]">
          The browser check has not finished. If nothing appears, this browser
          may be blocking challenges.cloudflare.com.
        </p>
      ) : (
        waiting && (
          <p role="status" className="text-muted text-[13px]">
            One moment: checking this browser.
          </p>
        )
      )}
    </div>
  );
}

/** Why a form's button waits for the check: under the button while it has no token. */
export function CheckWait({ shown }: { shown: boolean }) {
  return (
    <p className="text-muted text-[13px]">
      {shown ? "Finish the check to continue." : "Checking this browser."}
    </p>
  );
}
