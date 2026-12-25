"use client";

import { EMAIL_HINT, EMAIL_PATTERN } from "@/lib/email-shape";

/**
 * The subscribe box's address field. An address the server would refuse is
 * stopped here with the field kept as typed and the reason next to it,
 * instead of coming back from the server as an empty field.
 */
export function SubscribeEmail({
  id,
  className,
  defaultValue,
}: {
  id: string;
  className: string;
  /** A private page's signed-in viewer's own address. */
  defaultValue?: string;
}) {
  return (
    <input
      id={id}
      name="email"
      type="email"
      required
      pattern={EMAIL_PATTERN}
      autoComplete="email"
      defaultValue={defaultValue}
      placeholder="you@example.com"
      className={className}
      onInvalid={(e) => e.currentTarget.setCustomValidity(EMAIL_HINT)}
      onInput={(e) => e.currentTarget.setCustomValidity("")}
    />
  );
}
