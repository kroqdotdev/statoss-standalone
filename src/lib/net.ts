import { setPrivateDefault } from "../../prober/net.mjs";
import { setting } from "./settings";

/**
 * The address guard as the app uses it. With ALLOW_PRIVATE_TARGETS unset,
 * private addresses are allowed while sign-up is by invite, when everyone
 * with an account was let in by a team, and refused while it is open,
 * when a stranger could use a check or a webhook to look around the
 * server's own network. The setting is read at every check.
 */
setPrivateDefault(() => setting("signup") === "invite");

export * from "../../prober/net.mjs";
