import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";

import {
  DEFAULT_DONE_TTL_MS,
  DEFAULT_INFLIGHT_TTL_MS,
  DEFAULT_PURGE_BATCH,
  DEFAULT_SCOPE,
} from "../shared.js";

import type {
  BeginResult,
  CompleteResult,
  IdempotencyOptions,
  KeyState,
  ResultParser,
} from "./types.js";

/**
 * The component's raw `begin` return, before the client narrows `result`. The
 * stored outcome is opaque here (`unknown`); the {@link Idempotency} client runs
 * the host `resultValidator` over it at its typed boundary.
 */
type RawBegin =
  | { claimId: string; state: "fresh" }
  | { expiresAt: number; retryAfterMs: number; state: "inflight" }
  | { result?: unknown; state: "done" };

/**
 * The idempotency component's function references, as exposed on the host via
 * `components.idempotency`. The host's stored outcome type is opaque here
 * (`unknown`); the {@link Idempotency} client narrows it to `TResult` at its
 * own typed boundary.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface IdempotencyComponent {
  mutations: {
    begin: FunctionReference<
      "mutation",
      "internal",
      { inflightTtlMs: number; key: string; scope: string },
      RawBegin
    >;
    complete: FunctionReference<
      "mutation",
      "internal",
      {
        claimId?: string;
        doneTtlMs: number;
        key: string;
        requireClaimId?: boolean;
        result?: unknown;
        scope: string;
        upsertOnMissing: boolean;
      },
      CompleteResult
    >;
    purge: FunctionReference<
      "mutation",
      "internal",
      { batch: number; before?: number },
      number
    >;
  };
  queries: {
    get: FunctionReference<
      "query",
      "internal",
      { key: string; scope: string },
      null | {
        expiresAt: number;
        result?: unknown;
        status: "done" | "inflight";
      }
    >;
  };
}

type RunQueryCtx = {
  runQuery<TQuery extends FunctionReference<"query", "internal">>(
    reference: TQuery,
    args: FunctionArgs<TQuery>,
  ): Promise<FunctionReturnType<TQuery>>;
};

type RunMutationCtx = {
  runMutation<TMutation extends FunctionReference<"mutation", "internal">>(
    reference: TMutation,
    args: FunctionArgs<TMutation>,
  ): Promise<FunctionReturnType<TMutation>>;
};

/** Per-call overrides for `scope` and the inflight lease. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface BeginOptions {
  inflightTtlMs?: number | undefined;
  scope?: string | undefined;
}

/** Per-call overrides for `scope`, the done grace window, and lost-claim upsert. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface CompleteOptions {
  /**
   * Fencing token returned by the successful `begin` claim. Pass it: without it,
   * a stale worker is fenced only while the key's row survives, and `purge`
   * deleting an expired row lets its `complete` through again (unless the client
   * sets `requireClaimId`).
   */
  claimId?: string | undefined;
  doneTtlMs?: number | undefined;
  scope?: string | undefined;
  upsertOnMissing?: boolean | undefined;
}

/**
 * Client for the idempotency key ledger: `begin` claims a key, `complete`
 * records its result, `get` reads it and `purge` deletes expired keys. The host
 * owns meaning and auth; it passes an opaque `key` and an optional `scope`, and
 * stores a `TResult` outcome that replays return. Pass a `resultValidator` to
 * check the stored value at the boundary; without one the client returns it
 * unchecked as `TResult`.
 *
 * @typeParam TResult - The host's stored outcome type (defaults to `unknown`).
 * @see https://oss.vllnt.com/packages/convex-idempotency
 *
 * @example
 * ```ts
 * const idem = new Idempotency(components.idempotency, {
 *   resultValidator: ChargeResult.parse, // e.g. a Zod schema, or a hand-written guard
 * });
 * const r = await idem.begin(ctx, requestId);
 * if (r.state === "done") return r.result;                  // typed replay
 * if (r.state === "inflight") throw new Error(`retry in ${r.retryAfterMs}ms`);
 * const out = await doWork();                               // r.state === "fresh"
 * const done = await idem.complete(ctx, requestId, out, { claimId: r.claimId });
 * if (!done.recorded) log.warn("claim lost", done.reason);  // work ran, not recorded
 * ```
 */
export class Idempotency<TResult = unknown> {
  private readonly defaultScope: string;
  private readonly defaultInflightTtlMs: number;
  private readonly defaultDoneTtlMs: number;
  private readonly defaultUpsertOnMissing: boolean;
  private readonly requireClaimId: boolean;
  private readonly resultValidator: ResultParser<TResult> | undefined;

  constructor(
    private readonly component: IdempotencyComponent,
    options: IdempotencyOptions<TResult> = {},
  ) {
    this.defaultScope = options.defaultScope ?? DEFAULT_SCOPE;
    this.defaultInflightTtlMs =
      options.defaultInflightTtlMs ?? DEFAULT_INFLIGHT_TTL_MS;
    this.defaultDoneTtlMs = options.defaultDoneTtlMs ?? DEFAULT_DONE_TTL_MS;
    this.defaultUpsertOnMissing = options.upsertOnMissing ?? false;
    this.requireClaimId = options.requireClaimId ?? false;
    this.resultValidator = options.resultValidator;
  }

  private scopeOf(scope: string | undefined): string {
    return scope ?? this.defaultScope;
  }

  /**
   * Narrow an opaque stored `result` to `TResult` via the host validator. Absent
   * values pass through untouched; with no validator the value is returned as-is
   * (the host accepted the unchecked-type tradeoff by omitting one).
   */
  private parseResult(value: unknown): TResult | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (this.resultValidator === undefined) {
      return value as TResult;
    }
    return this.resultValidator(value);
  }

  /**
   * Claim `key`. `fresh` mints an inflight key (do the work, then `complete`);
   * `inflight` means a concurrent attempt holds it — back off `retryAfterMs`;
   * `done` returns the validated recorded `result` for a short-circuit replay.
   *
   * @throws `ConvexError({ code: "INVALID_KEY" | "INVALID_SCOPE" })` when `key` or
   *   the scope is empty or longer than 256 characters (`string.length`, so most
   *   emoji count as 2). Hash long keys: a SHA-256 hex digest is 64 characters.
   */
  async begin(
    ctx: RunMutationCtx,
    key: string,
    options: BeginOptions = {},
  ): Promise<BeginResult<TResult>> {
    const r: RawBegin = await ctx.runMutation(this.component.mutations.begin, {
      inflightTtlMs: options.inflightTtlMs ?? this.defaultInflightTtlMs,
      key,
      scope: this.scopeOf(options.scope),
    });
    if (r.state === "done") {
      const result = this.parseResult(r.result);
      return result === undefined
        ? { state: "done" }
        : { result, state: "done" };
    }
    return r;
  }

  /**
   * Mark `key` `done`, recording `result` and extending the done grace window.
   * Returns a discriminated outcome: `recorded: true` on success, or
   * `recorded: false` with a `reason` when the claim was lost (missing, expired,
   * superseded, or already done) so the host can react to dropped work.
   * The host validator checks `result` before the component stores it.
   * With the `requireClaimId` client option, a call without `opts.claimId`
   * returns `superseded` while the key holds a live claim.
   *
   * @throws `ConvexError({ code: "INVALID_KEY" | "INVALID_SCOPE" })` when `key` or
   *   the scope is empty or longer than 256 characters, as for `begin`.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  complete(
    ctx: RunMutationCtx,
    key: string,
    result?: TResult,
    options: CompleteOptions = {},
  ): Promise<CompleteResult> {
    const validated =
      result === undefined ? undefined : this.parseResult(result);
    return ctx.runMutation(this.component.mutations.complete, {
      key,
      scope: this.scopeOf(options.scope),
      ...(validated === undefined ? {} : { result: validated }),
      ...(options.claimId === undefined ? {} : { claimId: options.claimId }),
      doneTtlMs: options.doneTtlMs ?? this.defaultDoneTtlMs,
      upsertOnMissing: options.upsertOnMissing ?? this.defaultUpsertOnMissing,
      ...(this.requireClaimId ? { requireClaimId: true } : {}),
    });
  }

  /** The stored state for `key`, or `null` if no key is held in the scope. */
  async get(
    ctx: RunQueryCtx,
    key: string,
    scope?: string,
  ): Promise<KeyState<TResult> | null> {
    const row = await ctx.runQuery(this.component.queries.get, {
      key,
      scope: this.scopeOf(scope),
    });
    if (row === null) {
      // eslint-disable-next-line unicorn/no-null -- `get` is published as returning `null` for a missing key, like Convex `db.get`
      return null;
    }
    const result = this.parseResult(row.result);
    return {
      status: row.status,
      ...(result === undefined ? {} : { result }),
      expiresAt: row.expiresAt,
    };
  }

  /**
   * Delete expired keys in bounded batches, oldest first. `before` defaults to
   * the server clock (a future `before` also deletes live keys); `batch` caps
   * each pass and the sweep self-reschedules until the tail is clean. Returns
   * the count removed in the first pass.
   */
  purge(
    ctx: RunMutationCtx,
    options: { batch?: number | undefined; before?: number | undefined } = {},
  ): Promise<number> {
    return ctx.runMutation(this.component.mutations.purge, {
      ...(options.before === undefined ? {} : { before: options.before }),
      batch: options.batch ?? DEFAULT_PURGE_BATCH,
    });
  }
}

export {
  type BeginResult,
  type CompleteResult,
  type IdempotencyOptions,
  type KeyState,
  type ResultParser,
} from "./types.js";
