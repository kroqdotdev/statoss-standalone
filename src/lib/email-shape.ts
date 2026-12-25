/**
 * What the subscribe box takes as an address: something, an @, and a
 * domain with a dot. The browser's own check lets "you@example" through,
 * which the server would then refuse after the field was sent away.
 */
export const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The same rule as an input's pattern attribute, which is anchored by itself. */
export const EMAIL_PATTERN = "[^\\s@]+@[^\\s@]+\\.[^\\s@]+";

/** What a visitor is told when the address does not fit. */
export const EMAIL_HINT = "Enter a full address, like you@example.com.";
