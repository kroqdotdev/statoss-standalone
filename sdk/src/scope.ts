// hub imports this module too; the calls into it happen only at capture time.
import { captureWith, messageContext } from "./hub.js";
import type {
  Breadcrumb,
  CaptureContext,
  Event,
  Level,
  Primitive,
  ScopeData,
  User,
} from "./types.js";
import { now } from "./utils.js";

export const MAX_BREADCRUMBS = 100;

/**
 * What is attached to the events captured while it is current: user, tags,
 * extra, contexts, level, fingerprint and breadcrumbs.
 */
export class Scope {
  /** @internal */ _user?: User;
  /** @internal */ _tags: Record<string, Primitive> = {};
  /** @internal */ _extra: Record<string, unknown> = {};
  /** @internal */ _contexts: Record<string, Record<string, unknown>> = {};
  /** @internal */ _level?: Level;
  /** @internal */ _fingerprint?: string[];
  /** @internal */ _breadcrumbs: Breadcrumb[] = [];
  /** @internal */ _maxBreadcrumbs = MAX_BREADCRUMBS;

  clone(): Scope {
    const scope = new Scope();
    scope._user = this._user ? { ...this._user } : undefined;
    scope._tags = { ...this._tags };
    scope._extra = { ...this._extra };
    scope._contexts = { ...this._contexts };
    scope._level = this._level;
    scope._fingerprint = this._fingerprint ? [...this._fingerprint] : undefined;
    scope._breadcrumbs = [...this._breadcrumbs];
    scope._maxBreadcrumbs = this._maxBreadcrumbs;
    return scope;
  }

  /** Like captureException, with this scope whatever is current. Returns the event id. */
  captureException(error: unknown, context?: CaptureContext): string {
    return captureWith(this, (client, scope) =>
      client.captureException(error, context, scope),
    );
  }

  /** Like captureMessage, with this scope whatever is current. Returns the event id. */
  captureMessage(
    message: string,
    levelOrContext?: Level | CaptureContext,
  ): string {
    return captureWith(this, (client, scope) =>
      client.captureMessage(message, messageContext(levelOrContext), scope),
    );
  }

  /** Like captureEvent, with this scope whatever is current. Returns the event id. */
  captureEvent(event: Event, context?: CaptureContext): string {
    return captureWith(this, (client, scope) =>
      client.captureEvent(event, context, scope),
    );
  }

  /** Pass null to forget the user. */
  setUser(user: User | null): this {
    this._user = user ? { ...user } : undefined;
    return this;
  }

  setTag(key: string, value: Primitive): this {
    this._tags[key] = value;
    return this;
  }

  setTags(tags: Record<string, Primitive>): this {
    Object.assign(this._tags, tags);
    return this;
  }

  setExtra(key: string, value: unknown): this {
    this._extra[key] = value;
    return this;
  }

  setExtras(extras: Record<string, unknown>): this {
    Object.assign(this._extra, extras);
    return this;
  }

  /** Pass null to remove the context. */
  setContext(name: string, context: Record<string, unknown> | null): this {
    if (context === null || typeof context !== "object")
      delete this._contexts[name];
    else this._contexts[name] = context;
    return this;
  }

  /** A Sentry level or one of your own names; overrides the level of events captured with this scope. */
  setLevel(level: Level | undefined): this {
    this._level = level;
    return this;
  }

  setFingerprint(fingerprint: string[] | undefined): this {
    this._fingerprint = fingerprint ? [...fingerprint] : undefined;
    return this;
  }

  /** Adds a breadcrumb to this scope only, without `beforeBreadcrumb`, as Sentry's scope does. */
  addBreadcrumb(breadcrumb: Breadcrumb): this {
    const crumb = { ...breadcrumb, timestamp: breadcrumb.timestamp ?? now() };
    this._breadcrumbs.push(crumb);
    if (this._breadcrumbs.length > this._maxBreadcrumbs) {
      this._breadcrumbs.splice(
        0,
        this._breadcrumbs.length - this._maxBreadcrumbs,
      );
    }
    return this;
  }

  clearBreadcrumbs(): this {
    this._breadcrumbs = [];
    return this;
  }

  clear(): this {
    this._user = undefined;
    this._tags = {};
    this._extra = {};
    this._contexts = {};
    this._level = undefined;
    this._fingerprint = undefined;
    this._breadcrumbs = [];
    return this;
  }

  /** @internal */
  _apply(data: ScopeData | undefined): this {
    if (!data || typeof data !== "object") return this;
    if (data.user) this.setUser(data.user);
    if (data.tags) this.setTags(data.tags);
    if (data.extra) this.setExtras(data.extra);
    if (data.contexts) {
      for (const [name, context] of Object.entries(data.contexts)) {
        this.setContext(name, context);
      }
    }
    if (data.level !== undefined) this.setLevel(data.level);
    if (data.fingerprint) this.setFingerprint(data.fingerprint);
    return this;
  }
}
