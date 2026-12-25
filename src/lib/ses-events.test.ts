import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { delivery, subscriber } from "@/db/schema";
import { recordDelivery } from "./deliveries";
import { providerMessageId } from "./mail";
import {
  handleSnsPost,
  signedText,
  trustedCertUrl,
  trustedSubscribeUrl,
  type SnsMessage,
} from "./ses-events";
import { testDb } from "./test-db";

const TOPIC = "arn:aws:sns:eu-central-1:123456789012:statoss-ses-events";
const CERT =
  "https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-6aad65c2f9911b05cd53efda11f913f9.pem";
const NOW = Date.UTC(2026, 8, 25, 20);
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const PEM = publicKey.export({ type: "spki", format: "pem" }).toString();

/** An SNS message as SNS would sign it, with our key standing in for theirs. */
function signed(fields: Partial<SnsMessage>): SnsMessage {
  const msg = {
    Type: "Notification",
    MessageId: "sns-1",
    TopicArn: TOPIC,
    Message: "{}",
    Timestamp: new Date(NOW - 5_000).toISOString(),
    SignatureVersion: "2",
    SigningCertURL: CERT,
    Signature: "",
    ...fields,
  } as SnsMessage;
  const sign = createSign("RSA-SHA256");
  sign.update(signedText(msg));
  msg.Signature = sign.sign(privateKey, "base64");
  return msg;
}

function fetchStub() {
  return vi.fn(async (url: string | URL | Request) =>
    String(url) === CERT
      ? new Response(PEM)
      : new Response("<ConfirmSubscriptionResponse/>"),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function post(
  db: ReturnType<typeof testDb>["db"],
  msg: unknown,
  f = fetchStub(),
) {
  return handleSnsPost(JSON.stringify(msg), {
    db,
    fetch: f,
    now: NOW,
    topics: [TOPIC],
  });
}

function seed() {
  const { db } = testDb();
  db.insert(subscriber)
    .values({
      id: "s1",
      pageId: "p1",
      kind: "email",
      email: "reader@example.com",
      token: "t1",
      confirmedAt: NOW - 86_400_000,
    })
    .run();
  const sent = (
    id: string,
    kind: "alert" | "subscriber",
    target: string,
    subscriberId: string | null = null,
  ) =>
    recordDelivery(
      db,
      {
        pageId: "p1",
        kind,
        channel: "email",
        target,
        subscriberId,
        event: kind === "alert" ? "down" : "incident-update",
        subject: "Main site is down",
        payload: null,
      },
      { ok: true, messageId: id },
      NOW - 60_000,
    );
  sent("0107019a-sub", "subscriber", "reader@example.com", "s1");
  sent("0107019a-alert", "alert", "owner@example.com");
  return db;
}

const row = (db: ReturnType<typeof seed>, messageId: string) =>
  db
    .select()
    .from(delivery)
    .all()
    .find((r) => r.messageId === messageId);

const notice = (event: object) => signed({ Message: JSON.stringify(event) });

describe("reports from Amazon SES", () => {
  it("reads SES's message id from its SMTP answer", () => {
    expect(
      providerMessageId(
        "250 Ok 010701919ab6e3a1-5c8d2a4b-7f1e-4c3d-9a2b-1e2f3a4b5c6d-000000",
      ),
    ).toBe("010701919ab6e3a1-5c8d2a4b-7f1e-4c3d-9a2b-1e2f3a4b5c6d-000000");
    expect(providerMessageId("250 2.0.0 Ok: queued as 4X9k2")).toBeNull();
    expect(providerMessageId(undefined)).toBeNull();
  });

  it("trusts only SNS's own hosts for certificates and confirmations", () => {
    expect(trustedCertUrl(CERT)).toBe(true);
    expect(
      trustedCertUrl("https://sns.eu-central-1.amazonaws.com.evil.io/x.pem"),
    ).toBe(false);
    expect(trustedCertUrl("http://sns.eu-central-1.amazonaws.com/x.pem")).toBe(
      false,
    );
    expect(
      trustedSubscribeUrl(
        "https://sns.eu-central-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=y",
      ),
    ).toBe(true);
    expect(
      trustedSubscribeUrl("https://example.com/?Action=ConfirmSubscription"),
    ).toBe(false);
  });

  it("refuses SHA-1 signatures, and asks AWS once for a certificate a burst of forgeries names", async () => {
    const db = seed();
    expect((await post(db, signed({ SignatureVersion: "1" }))).status).toBe(
      403,
    );
    expect(trustedCertUrl(`${CERT}?x=1`)).toBe(false);
    expect(
      trustedCertUrl(
        "https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-x.pem",
      ),
    ).toBe(false);
    const missing =
      "https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-00000000000000000000000000000000.pem";
    const f = vi.fn(
      async () => new Response("nope", { status: 404 }),
    ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const forged = { ...signed({}), SigningCertURL: missing };
    const answers = await Promise.all(
      [1, 2, 3, 4, 5].map(() => post(db, forged, f)),
    );
    expect(answers.map((a) => a.status)).toEqual([403, 403, 403, 403, 403]);
    await post(db, forged, f);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("confirms a signed subscription, and refuses what is unsigned, old or not ours", async () => {
    const db = seed();
    const f = fetchStub();
    const url =
      "https://sns.eu-central-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=y";
    const confirm = signed({
      Type: "SubscriptionConfirmation",
      SubscribeURL: url,
      Token: "y",
      Message: "You have chosen to subscribe",
    });
    expect((await post(db, confirm, f)).status).toBe(200);
    expect(f).toHaveBeenCalledWith(url, expect.anything());
    expect((await post(db, { ...confirm, Token: "z" })).status).toBe(403);
    expect(
      (await post(db, signed({ TopicArn: `${TOPIC}-other` }))).status,
    ).toBe(403);
    expect(
      (
        await post(
          db,
          signed({ Timestamp: new Date(NOW - 2 * 3_600_000).toISOString() }),
        )
      ).status,
    ).toBe(403);
    expect((await post(db, "not an object")).status).toBe(400);
  });

  it("marks mail delivered, and never takes back a bounce", async () => {
    const db = seed();
    const bounce = {
      eventType: "Bounce",
      mail: { messageId: "0107019a-alert", destination: ["owner@example.com"] },
      bounce: {
        bounceType: "Transient",
        bounceSubType: "MailboxFull",
        bouncedRecipients: [{ diagnosticCode: "smtp; 452 4.2.2 mailbox full" }],
      },
    };
    expect((await post(db, notice(bounce))).status).toBe(200);
    expect(row(db, "0107019a-alert")).toMatchObject({
      report: "bounced",
      reportDetail: "smtp; 452 4.2.2 mailbox full",
    });
    await post(
      db,
      notice({ eventType: "Delivery", mail: { messageId: "0107019a-alert" } }),
    );
    expect(row(db, "0107019a-alert")?.report).toBe("bounced");
    await post(
      db,
      notice({ eventType: "Delivery", mail: { messageId: "0107019a-sub" } }),
    );
    expect(row(db, "0107019a-sub")?.report).toBe("delivered");
  });

  it("drops a subscriber whose address bounced for good or who marked the mail as spam", async () => {
    const db = seed();
    await post(
      db,
      notice({
        eventType: "Bounce",
        mail: { messageId: "0107019a-sub" },
        bounce: {
          bounceType: "Permanent",
          bounceSubType: "General",
          bouncedRecipients: [
            { diagnosticCode: "smtp; 550 5.1.1 user unknown" },
          ],
        },
      }),
    );
    expect(row(db, "0107019a-sub")?.report).toBe("bounced");
    expect(db.select().from(subscriber).all()).toEqual([]);
    // A complaint about an owner's own alert is recorded, and nothing dropped.
    await post(
      db,
      notice({ eventType: "Complaint", mail: { messageId: "0107019a-alert" } }),
    );
    expect(row(db, "0107019a-alert")?.report).toBe("complained");
  });

  it("drops an unconfirmed sign-up whose confirmation bounced for good", async () => {
    const db = seed();
    db.insert(subscriber)
      .values({
        id: "s2",
        pageId: "p1",
        kind: "email",
        email: "typo@exmaple.com",
        token: "t2",
      })
      .run();
    const res = await post(
      db,
      notice({
        eventType: "Bounce",
        mail: {
          messageId: "0107019a-confirm",
          destination: ["typo@exmaple.com"],
        },
        bounce: { bounceType: "Permanent" },
      }),
    );
    expect(res.note).toContain("sign-up dropped");
    expect(
      db
        .select()
        .from(subscriber)
        .all()
        .map((s) => s.id),
    ).toEqual(["s1"]);
  });
});
