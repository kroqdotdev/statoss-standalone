// Type-checked by schema-types.test.ts, never run. Every line compiles
// except the line after each @ts-expect-error, which must fail.
import {
  captureException,
  captureMessage,
  defineSchema,
  init,
  logger,
  type AppLogger,
  type CategoryOf,
  type CheckSchema,
  type FieldOf,
  type Handle,
  type InitOptions,
  type LevelOf,
  type Log,
  type SchemaSpec,
} from "../../src/index.js";

const dsn = "https://0123456789abcdef0123456789abcdef@ingest.example.com/42";
const error = new Error("Card declined");
const untypedLogger: AppLogger = logger;
const lineSeen: Log = {
  level: "info",
  message: "Paid",
  attributes: { orderId: 7 },
  severityNumber: 9,
  timestamp: 1759900000,
};

export const schema = defineSchema({
  levels: {
    "payment-failed": { like: "error", label: "Payment failed" },
    "slow-query": "warning",
    "cache.miss": { like: "trace", severity: 2, color: "grey" },
    error: { label: "Error", color: "red" },
  },
  categories: {
    billing: { label: "Billing", color: "plum", owner: "ana@example.com" },
    auth: {},
    search: { hidden: true },
  },
  fields: {
    route: { label: "Route", filterable: true },
    duration_ms: { type: "number", unit: "ms", label: "Duration" },
  },
  rules: [
    { subject: "logger", value: "payments", category: "billing" },
    {
      subject: "tag",
      tagKey: "route",
      match: "starts",
      value: "/pay",
      level: "payment-failed",
    },
  ],
});

// The handle takes the schema's names.

const statoss = init({ dsn, schema });
statoss.captureException(error, {
  level: "payment-failed",
  category: "billing",
  fields: { route: "/pay" },
});
statoss.captureException(error, { level: "fatal", tags: { order: 7 } });
statoss.captureMessage("Search took 2.4 s", {
  level: "slow-query",
  category: "search",
  fields: { duration_ms: 2400, route: "/search" },
});
statoss.captureMessage("Cache missed", "cache.miss");
statoss.captureEvent({ message: "Synced" }, { category: "auth" });

// @ts-expect-error: not a level of the schema
statoss.captureException(error, { level: "payment-faild" });
// @ts-expect-error: not a level of the schema
statoss.captureMessage("Slow", "slow-qeury");
// @ts-expect-error: not a category of the schema
statoss.captureException(error, { category: "biling" });
// @ts-expect-error: not a field of the schema
statoss.captureException(error, { fields: { rout: "/pay" } });
// @ts-expect-error: a field's value is a string, number or boolean
statoss.captureException(error, { fields: { route: ["/pay"] } });

// The handle's logger takes the schema's levels, and the six.

const logged = init({ dsn, schema, logs: true });
logged.logger.log("payment-failed", "Card declined", { orderId: 7 });
logged.logger.log("cache.miss", logged.logger.fmt`Missed ${"user:7"}`);
logged.logger.log("warn", "Slow");
logged.logger.log("warning", "Slow");
logged.logger.log("trace", "Entered");
logged.logger.info("Paid", { amount: 12.5, card: true });
logged.logger.fatal(logged.logger.fmt`Lost ${3} writes`);
// @ts-expect-error: not a level of the schema
logged.logger.log("payment-faild", "Card declined");
// @ts-expect-error: not a level
logged.logger.log("verbose", "Entered");
// @ts-expect-error: the message is text or logger.fmt's
logged.logger.info(42);
// @ts-expect-error: logs is true or false
init({ dsn, logs: "yes" });
// Without a schema, any name passes, as at run time.
logger.log("anything", "x");
untypedLogger.log("anything", "x", { any: [1, 2] });
const sent: Log | null = { ...lineSeen, attributes: {} };
init({ dsn, logs: true, beforeSendLog: (line) => (sent ? line : null) });
// @ts-expect-error: beforeSendLog hands back a line or null
init({ dsn, logs: true, beforeSendLog: () => "drop" });

// Names as types.

export const level: LevelOf<typeof schema> = "slow-query";
export const sentry: LevelOf<typeof schema> = "info";
export const category: CategoryOf<typeof schema> = "auth";
export const field: FieldOf<typeof schema> = "duration_ms";
// @ts-expect-error: not a level of the schema
export const notLevel: LevelOf<typeof schema> = "slow";
// @ts-expect-error: not a category of the schema
export const notCategory: CategoryOf<typeof schema> = "payments";

// Lists of names, and a schema given to init without defineSchema.

const listed = init({
  dsn,
  schema: { categories: ["billing", "auth"], fields: ["route"] },
});
listed.captureException(error, { category: "auth", fields: { route: "/" } });
// @ts-expect-error: this schema has no levels of its own
listed.captureException(error, { level: "payment-failed" });

// Without a schema: init as in 0.2.0, and an untyped handle.

init({ dsn, levels: { "payment-failed": "error" } });
init();
const untyped: Handle = init({ dsn });
untyped.captureException(error, {
  level: "anything",
  category: "any",
  fields: { any: 1 },
});
captureException(error, { level: "anything", category: "any" });
captureMessage("Card declined", "payment-failed");

// Options built elsewhere, and a schema only known as SchemaSpec, are
// accepted and untyped.

const options: InitOptions = { dsn, environment: "staging" };
init(options);
const wide: SchemaSpec = { levels: { "payment-failed": "error" } };
init({ dsn, schema: defineSchema(wide) }).captureMessage("x", "anything");
export function setup(maybe?: SchemaSpec): Handle {
  return init({ dsn, schema: maybe });
}

// A function of your own that passes a schema on keeps its names.

export function begin<const S extends SchemaSpec & CheckSchema<S>>(s: S) {
  return init({ dsn, schema: s });
}
begin(schema).captureMessage("Slow", "slow-query");
// @ts-expect-error: not a level of the schema
begin(schema).captureMessage("Slow", "slow-qeury");

// A schema given to init is checked as defineSchema checks it.

// @ts-expect-error: category names have no spaces
init({ dsn, schema: { categories: ["billing", "Sign in"] } });

// What defineSchema refuses.

// @ts-expect-error: like is fatal, error, warning, info, debug or trace
defineSchema({ levels: { loud: "critical" } });
// @ts-expect-error: not a colour
defineSchema({ categories: { billing: { color: "pink" } } });
// @ts-expect-error: not a colour
defineSchema({ levels: { loud: { like: "error", color: "purple" } } });
// @ts-expect-error: severity 21 is in the fatal range, not error
defineSchema({ levels: { loud: { like: "error", severity: 21 } } });
// @ts-expect-error: level names are lowercase
defineSchema({ levels: { Loud: "error" } });
// @ts-expect-error: level names are at most 32 characters, this is 33
defineSchema({ levels: { "level-names-stop-at-thirty-two-xx": "error" } });
defineSchema({ levels: { "level-names-stop-at-thirty-two-x": "error" } });
// @ts-expect-error: category names have no spaces
defineSchema({ categories: ["billing", "Sign in"] });
// @ts-expect-error: tags starting statoss. are not fields
defineSchema({ fields: ["statoss.level"] });
// @ts-expect-error: a level has no colour, it has color
defineSchema({ levels: { loud: { label: "Loud", colour: "red" } } });
// @ts-expect-error: not a field type
defineSchema({ fields: { duration: { type: "integer" } } });
// @ts-expect-error: a schema has no categoreis
defineSchema({ categoreis: ["billing"] });

defineSchema({
  categories: ["billing"],
  rules: [
    // @ts-expect-error: not a category of the schema
    { subject: "logger", value: "payments", category: "biling" },
    // @ts-expect-error: a tag rule names its tag
    { subject: "tag", value: "/pay", category: "billing" },
    // @ts-expect-error: a rule sets a level, a category or both
    { subject: "logger", value: "payments" },
    // @ts-expect-error: not a subject
    { subject: "logger.name", value: "payments", category: "billing" },
    // @ts-expect-error: not a match
    { subject: "title", match: "regex", value: "^x", category: "billing" },
    { subject: "title", match: "contains", value: "card", level: "error" },
  ],
});

// A built-in level ranks as itself.
defineSchema({ levels: { error: { like: "error", label: "Oops" } } });
// @ts-expect-error: a built-in level cannot rank as another
defineSchema({ levels: { error: { like: "warning" } } });
// @ts-expect-error: a built-in level has no severity of its own
defineSchema({ levels: { error: { severity: 19 } } });

// A schema without fields takes none.
const noFields = init({
  dsn,
  schema: defineSchema({ categories: ["billing"] }),
});
noFields.captureException(error, { category: "billing" });
// @ts-expect-error: the schema declares no fields
noFields.captureException(error, { fields: { anything: 1 } });
