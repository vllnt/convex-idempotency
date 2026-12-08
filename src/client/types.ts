/** Public TypeScript surface for the idempotency client. */

/**
 * Validates and narrows an opaque stored `result` to the host's `TResult` at the
 * client boundary. Receives the raw value the component replayed (`unknown`) and
 * MUST return a typed `TResult` or throw. A Zod `.parse` or a hand-written type
 * guard fits directly (`convex/values` validators have no `.parse`); omit it to
 * keep results unvalidated.
 *
 * @typeParam TResult - The host's stored outcome type.
 */
export type ResultParser<TResult> = (value: unknown) => TResult;

/** Outcome of {@link Idempotency.begin} for a key. */
export type BeginResult<TResult> =
  | {
      /** Absolute ms timestamp when the inflight lease frees. */
      expiresAt: number;
      /** How long to back off (ms) before retrying — the crashed-worker self-heal window. */
      retryAfterMs: number;
      /** Another attempt holds the key; do not re-run. */
      state: "inflight";
    }
  | {
      /** Opaque fencing token that must be passed to `complete`. */
      claimId: string;
      /** The key was minted by this call; do the work, then call `complete`. */
      state: "fresh";
    }
  | {
      /** The recorded outcome (absent if completed without one). */
      result?: TResult;
      /** A prior attempt already completed; `result` holds its outcome. */
      state: "done";
    };

/** Outcome of {@link Idempotency.complete} — discriminated so a lost claim is detectable. */
export type CompleteResult =
  | {
      /**
       * `missing` — no key for this id/scope. `expired` — the inflight lease
       * lapsed before completion. `superseded` — a newer claim replaced this
       * worker's lease. `already_done` — a prior attempt won the race.
       */
      reason: "already_done" | "expired" | "missing" | "superseded";
      /**
       * The claim was lost: the work ran but its result was not recorded. The row
       * may be gone (`missing`), lapsed (`expired`), re-claimed (`superseded`), or
       * already hold another attempt's result (`already_done`).
       */
      recorded: false;
    }
  | {
      /** The outcome was written to the ledger. */
      recorded: true;
    };

/** Construction options for the {@link Idempotency} client. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface IdempotencyOptions<TResult> {
  /**
   * Grace window (ms) applied by `complete` when a call omits `doneTtlMs` —
   * how long a recorded outcome replays before the key may be re-minted.
   * Default `86_400_000` (24h).
   */
  defaultDoneTtlMs?: number | undefined;
  /**
   * Inflight lease (ms) applied by `begin` when a call omits `inflightTtlMs`.
   * Short by design so a crashed worker's claim self-heals. Default `60_000`.
   */
  defaultInflightTtlMs?: number | undefined;
  /** Namespace applied when a call omits `scope`. Default `"global"`. */
  defaultScope?: string | undefined;
  /**
   * Fence stale workers that omit `claimId` (recommended). When `true`, a
   * `complete` without `claimId` on a key with a live inflight claim returns
   * `{ recorded: false, reason: "superseded" }` and writes nothing. Without it,
   * once `purge` deletes an expired row and another worker re-claims the key, a
   * stalled worker's `complete` without `claimId` is accepted and overwrites the
   * new worker's claim. A missing key, a done key and a lapsed lease give the
   * same results as without the option. Default `false` (accepted on a key's
   * first claim, as in earlier versions). Turn it on once every `complete` passes
   * the `claimId` from `begin`.
   */
  requireClaimId?: boolean | undefined;
  /**
   * Validates/narrows a stored `result` to `TResult` at the boundary. Applied to
   * the `result` returned by `begin` (`done` replay) and `get`, and to the
   * `result` passed into `complete` before the component stores it. Throws on a
   * mismatch.
   */
  resultValidator?: ResultParser<TResult> | undefined;
  /**
   * When set, `complete` upserts the key as `done` even if its inflight row had
   * vanished (`missing`/`expired`) — recording finished work rather than dropping
   * it. Default `false`. Overridable per `complete` call.
   */
  upsertOnMissing?: boolean | undefined;
}

/** A key's stored state, as returned by {@link Idempotency.get}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface; a type alias would drop declaration merging for consumers
export interface KeyState<TResult> {
  /** Absolute ms timestamp after which the key may be re-minted. */
  expiresAt: number;
  /** The recorded outcome, present only when `status` is `done`. */
  result?: TResult;
  /** `inflight` while an attempt holds the key, `done` once completed. */
  status: "done" | "inflight";
}
