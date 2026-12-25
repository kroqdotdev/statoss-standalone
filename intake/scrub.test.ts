import { describe, expect, it } from "vitest";
import {
  FILTERED,
  isSensitiveKey,
  luhn,
  scrubCards,
  scrubCardsDeep,
  scrubHeaders,
  scrubKeys,
  scrubQuery,
  scrubUrl,
} from "./scrub.ts";

describe("isSensitiveKey", () => {
  it.each([
    "password",
    "PASSWORD",
    "user_password",
    "passwd",
    "mysql_pwd",
    "secret",
    "client_secret",
    "token",
    "access_token",
    "refreshToken",
    "auth",
    "Authorization",
    "Proxy-Authorization",
    "cookie",
    "Set-Cookie",
    "cookies",
    "session",
    "sessionid",
    "php_session_id",
    "csrf",
    "X-CSRF-Token",
    "_xsrf",
    "api_key",
    "apikey",
    "x-api-key",
    "apiKey",
    "private_key",
    "privateKey",
    "credentials",
    "bearer",
    "card_number",
    "cardNumber",
    "card_num",
    "card_no",
    "creditcard",
    "credit_card",
    "cc_number",
  ])("filters under %s", (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    "user",
    "name",
    "email",
    "amount",
    "url",
    "query",
    "compass",
    "keyboard",
    "cardholder",
    "card_notes",
    "accident",
  ])("keeps %s", (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe("scrubKeys", () => {
  it("filters at any depth, whole values, and leaves the rest", () => {
    expect(
      scrubKeys({
        user: "ann",
        password: "hunter2",
        nested: { list: [{ api_key: "abc", ok: 1 }], session: { id: 4 } },
        token: null,
      }),
    ).toEqual({
      user: "ann",
      password: FILTERED,
      nested: { list: [{ api_key: FILTERED, ok: 1 }], session: FILTERED },
      token: FILTERED,
    });
  });

  it("filters query values in URLs anywhere", () => {
    expect(
      scrubKeys({ to: "https://a.example/cb?code=1&access_token=xyz#top" }),
    ).toEqual({
      to: `https://a.example/cb?code=1&access_token=${FILTERED}#top`,
    });
  });
});

describe("scrubQuery and scrubUrl", () => {
  it("filters the values under sensitive names only", () => {
    expect(scrubQuery("a=1&token=abc&b=&password")).toBe(
      `a=1&token=${FILTERED}&b=&password`,
    );
    expect(scrubQuery("api%5Fkey=1&x+session=2")).toBe(
      `api%5Fkey=${FILTERED}&x+session=${FILTERED}`,
    );
    expect(scrubQuery("bad%E0=1")).toBe("bad%E0=1");
  });

  it("leaves a URL without a query alone", () => {
    expect(scrubUrl("https://a.example/path#x")).toBe(
      "https://a.example/path#x",
    );
    expect(scrubUrl("/checkout?step=2&token=abc")).toBe(
      `/checkout?step=2&token=${FILTERED}`,
    );
  });
});

describe("scrubHeaders", () => {
  it("filters Authorization and Cookie however written, and sensitive names", () => {
    expect(
      scrubHeaders({
        authorization: "Bearer x",
        COOKIE: "a=b",
        "X-Api-Key": "k",
        "X-Forwarded-For": "1.2.3.4",
        Referer: "https://a.example/?session=s1&page=2",
        "User-Agent": "Mozilla/5.0",
      }),
    ).toEqual({
      authorization: FILTERED,
      COOKIE: FILTERED,
      "X-Api-Key": FILTERED,
      "X-Forwarded-For": "1.2.3.4",
      Referer: `https://a.example/?session=${FILTERED}&page=2`,
      "User-Agent": "Mozilla/5.0",
    });
  });
});

describe("card numbers", () => {
  it("checks the Luhn sum", () => {
    expect(luhn("4111111111111111")).toBe(true);
    expect(luhn("4242424242424242")).toBe(true);
    expect(luhn("378282246310005")).toBe(true);
    expect(luhn("4111111111111112")).toBe(false);
    expect(luhn("")).toBe(false);
  });

  it.each([
    ["card 4111 1111 1111 1111 declined", `card ${FILTERED} declined`],
    ["4111-1111-1111-1111", FILTERED],
    ["'4242424242424242'", `'${FILTERED}'`],
    ["amex 378282246310005.", `amex ${FILTERED}.`],
    ["mc=5555555555554444&x=1", `mc=${FILTERED}&x=1`],
    [
      "two 4111111111111111 and 5105105105105100",
      `two ${FILTERED} and ${FILTERED}`,
    ],
  ])("takes the card out of %j", (text, expected) => {
    expect(scrubCards(text)).toBe(expected);
  });

  it.each([
    "order 4111111111111112 failed",
    "timestamp 1791390363673",
    "id 9111111111111111",
    "short 4111 1111",
    "uuid 5f3a9b2c-1d2e-4f5a-8b9c-0d1e2f3a4b5c",
    "phone +45 12 34 56 78",
  ])("leaves %j alone", (text) => {
    expect(scrubCards(text)).toBe(text);
  });

  it("scrubs every string in a value, in place", () => {
    const value = {
      a: "4111111111111111",
      b: ["x", { c: "pay with 5555 5555 5555 4444" }],
      n: 4111111111111111,
    };
    scrubCardsDeep(value);
    expect(value).toEqual({
      a: FILTERED,
      b: ["x", { c: `pay with ${FILTERED}` }],
      n: 4111111111111111,
    });
  });
});
