import { afterEach, describe, expect, it } from "vitest";
import { env } from "./env";

describe("mail settings", () => {
  const keys = [
    "SMTP_HOST",
    "SMTP_USER",
    "SMTP_PASS",
    "SMTP_PER_SECOND",
    "SUBSCRIBER_SMTP_HOST",
    "SUBSCRIBER_SMTP_USER",
    "SUBSCRIBER_SMTP_PASS",
    "SUBSCRIBER_SMTP_PER_SECOND",
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of keys)
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
  });

  it("reads a rate per account, and no limit when unset or not a number", () => {
    Object.assign(process.env, {
      SMTP_HOST: "email-smtp.eu-central-1.amazonaws.com",
      SMTP_USER: "u",
      SMTP_PASS: "p",
      SMTP_PER_SECOND: "4",
      SUBSCRIBER_SMTP_HOST: "email-smtp.eu-central-1.amazonaws.com",
      SUBSCRIBER_SMTP_USER: "u",
      SUBSCRIBER_SMTP_PASS: "p",
      SUBSCRIBER_SMTP_PER_SECOND: "nine",
    });
    expect(env.smtp?.perSecond).toBe(4);
    expect(env.subscriberSmtp?.perSecond).toBeNull();
    delete process.env.SMTP_PER_SECOND;
    expect(env.smtp?.perSecond).toBeNull();
    process.env.SMTP_PER_SECOND = "0";
    expect(env.smtp?.perSecond).toBeNull();
  });
});
