/**
 * Why no email left: this server has no SMTP_HOST. It stays so until a
 * restart, so the email is not tried again.
 */
export class MailOffError extends Error {
  constructor() {
    super("SMTP is not configured: SMTP_HOST is not set");
    this.name = "MailOffError";
  }
}
