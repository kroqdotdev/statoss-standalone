/**
 * A mail server for the browser journeys, run by e2e/fake-slack.mjs, which
 * shows what arrived at /mail. It takes every message, without TLS or a
 * sign-in, and keeps who it is to, its subject and its plain text, so a
 * journey can follow the link in one.
 */
import { createServer } from "node:net";

/** Every message taken, oldest first: { to, subject, text }. */
export const mails = [];

/** A quoted-printable or base64 body, read. */
function decoded(body, encoding) {
  if (/base64/i.test(encoding))
    return Buffer.from(body.replace(/\s/g, ""), "base64").toString("utf8");
  if (!/quoted-printable/i.test(encoding)) return body;
  const bytes = body
    .replace(/=\r\n/g, "")
    .replace(/=([0-9A-F]{2})/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** A header's encoded words, read: =?UTF-8?Q?...?= and =?UTF-8?B?...?=. */
function headerText(value) {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?utf-8\?([qb])\?(.*?)\?=/gi, (_, kind, text) =>
      kind.toLowerCase() === "b"
        ? Buffer.from(text, "base64").toString("utf8")
        : decoded(text.replace(/_/g, " "), "quoted-printable"),
    );
}

/** A message or one of its parts: its headers by name, and its body. */
function part(raw) {
  const end = raw.indexOf("\r\n\r\n");
  const headers = new Map();
  for (const line of raw
    .slice(0, end)
    .replace(/\r\n[ \t]+/g, " ")
    .split("\r\n")) {
    const colon = line.indexOf(":");
    headers.set(
      line.slice(0, colon).toLowerCase(),
      line.slice(colon + 1).trim(),
    );
  }
  return { headers, body: raw.slice(end + 4) };
}

/** The plain text of a message, wherever in its parts it is. */
function plainText({ headers, body }) {
  const type = headers.get("content-type") ?? "text/plain";
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (boundary) {
    for (const piece of body.split(`--${boundary}`).slice(1, -1)) {
      const text = plainText(part(piece.replace(/^\r\n/, "")));
      if (text !== null) return text;
    }
    return null;
  }
  if (!/^text\/plain/i.test(type)) return null;
  return decoded(body, headers.get("content-transfer-encoding") ?? "");
}

function session(socket) {
  let buffer = "";
  let to = [];
  let inData = false;
  const say = (line) => socket.write(`${line}\r\n`);
  socket.setEncoding("latin1");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      if (inData) {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end < 0) return;
        const raw = buffer.slice(0, end + 2).replace(/^\.\./gm, ".");
        buffer = buffer.slice(end + 5);
        inData = false;
        const message = part(raw);
        mails.push({
          to,
          subject: headerText(message.headers.get("subject") ?? ""),
          text: plainText(message) ?? "",
        });
        to = [];
        say("250 taken");
        continue;
      }
      const end = buffer.indexOf("\r\n");
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === "RCPT") to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
      if (verb === "RSET") to = [];
      if (verb === "DATA") {
        inData = true;
        say("354 go on");
      } else if (verb === "QUIT") {
        say("221 bye");
        socket.end();
      } else say("250 ok");
    }
  });
  say("220 journeys");
}

export function startMail(port) {
  createServer(session).listen(port, () =>
    console.log(`[fake-mail] on localhost:${port}`),
  );
}
