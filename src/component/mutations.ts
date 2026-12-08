import { ConvexError, v } from "convex/values";

import { MAX_KEY_LENGTH, MAX_PURGE_BATCH } from "../shared.js";

import { api } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import { mutation, type MutationCtx } from "./_generated/server.js";
import { beginResult, completeResult, jsonValue } from "./validators.js";

function validateKeyAndScope(key: string, scope: string): void {
  if (key === "") {
    throw new ConvexError({
      code: "INVALID_KEY",
      message: "key must not be empty",
    });
  }
  if (key.length > MAX_KEY_LENGTH) {
    throw new ConvexError({
      code: "INVALID_KEY",
      message: `key must be at most ${MAX_KEY_LENGTH} characters`,
    });
  }
  if (scope === "") {
    throw new ConvexError({
      code: "INVALID_SCOPE",
      message: "scope must not be empty",
    });
  }
  if (scope.length > MAX_KEY_LENGTH) {
    throw new ConvexError({
      code: "INVALID_SCOPE",
      message: `scope must be at most ${MAX_KEY_LENGTH} characters`,
    });
  }
}

function validateInflightTtl(ttl: number): void {
  if (!(ttl > 0 && Number.isFinite(ttl))) {
    throw new ConvexError({
      code: "INVALID_TTL",
      message: "inflightTtlMs must be a positive finite number",
    });
  }
}

function validateDoneTtl(ttl: number): void {
  if (!(ttl > 0 && Number.isFinite(ttl))) {
    throw new ConvexError({
      code: "INVALID_TTL",
      message: "doneTtlMs must be a positive finite number",
    });
  }
}

type KeyRef = { key: string; scope: string };

function findKey(ctx: MutationCtx, ref: KeyRef) {
  return ctx.db
    .query("keys")
    .withIndex("by_scope_key", (q) =>
      q.eq("scope", ref.scope).eq("key", ref.key),
    )
    .unique();
}

/** Claims a key for a new attempt: inserts its row, or re-mints an expired one. */
async function mintClaim(
  ctx: MutationCtx,
  claim: { existing: Doc<"keys"> | null; expiresAt: number; ref: KeyRef },
): Promise<ReturnType<typeof crypto.randomUUID>> {
  const { existing, expiresAt, ref } = claim;
  const claimId = crypto.randomUUID();
  await (existing === null
    ? ctx.db.insert("keys", {
        claimGeneration: 1,
        claimId,
        expiresAt,
        key: ref.key,
        scope: ref.scope,
        status: "inflight",
      })
    : ctx.db.patch("keys", existing._id, {
        // A row written before claim generations existed counts as generation 1.
        claimGeneration: (existing.claimGeneration ?? 1) + 1,
        claimId,
        expiresAt,
        result: undefined,
        status: "inflight",
      }));
  return claimId;
}

/** Records a `done` row for a key that has none (`upsertOnMissing`). */
async function insertDone(
  ctx: MutationCtx,
  args: KeyRef & { claimId?: string; result?: unknown },
  expiresAt: number,
): Promise<void> {
  await ctx.db.insert("keys", {
    claimGeneration: 1,
    claimId: args.claimId ?? crypto.randomUUID(),
    expiresAt,
    key: args.key,
    result: args.result,
    scope: args.scope,
    status: "done",
  });
}

/** True when the caller no longer holds the claim on `existing`. */
function isSuperseded(
  args: { claimId?: string; requireClaimId?: boolean },
  existing: Doc<"keys">,
  now: number,
): boolean {
  return (
    (args.claimId !== undefined && args.claimId !== existing.claimId) ||
    (args.claimId === undefined &&
      ((existing.claimGeneration ?? 1) > 1 ||
        (args.requireClaimId === true && existing.expiresAt > now)))
  );
}

function validateBatch(batch: number): void {
  if (
    !Number.isFinite(batch) ||
    !Number.isInteger(batch) ||
    batch < 1 ||
    batch > MAX_PURGE_BATCH
  ) {
    throw new ConvexError({
      code: "INVALID_BATCH",
      message: `batch must be an integer between 1 and ${MAX_PURGE_BATCH}`,
    });
  }
}

/**
 * Claim `key` within `scope`. Time is read from the server (`Date.now()`) inside
 * the handler — never supplied by the caller — so an adversarial clock cannot
 * force a key to look expired or live. `inflightTtlMs` bounds the inflight lease:
 * a crashed worker self-heals once its short lease lapses, after which the key is
 * re-minted in place (the row id is reused, not deleted and re-inserted).
 *
 * **Expiry check order (intentional asymmetry):** `begin` checks expiry BEFORE
 * the done-state. So an expired done key is re-minted `fresh` (the
 * outcome's grace window has elapsed; the key behaves as never-seen). This is the
 * correct recovery path — the done grace exists precisely to replay within the
 * window; outside it the operation may re-run.
 *
 * @throws `ConvexError({ code: "INVALID_KEY" | "INVALID_SCOPE" })` when `key` or
 *   `scope` is the empty string or longer than 256 characters (`string.length`,
 *   UTF-16 code units, so most emoji count as 2). A stored row whose key or scope
 *   is longer (written before the limit) stays readable with `get` but cannot be
 *   claimed or completed; it expires and `purge` deletes it.
 * @throws `ConvexError({ code: "INVALID_TTL" })` when `inflightTtlMs` is not a
 *   positive finite number (≤ 0 or non-finite would produce `expiresAt ≤ now`,
 *   so the claim would expire at once and break the dedup window).
 */
export const begin = mutation({
  args: {
    inflightTtlMs: v.number(),
    key: v.string(),
    scope: v.string(),
  },
  handler: async (ctx, args) => {
    validateKeyAndScope(args.key, args.scope);
    validateInflightTtl(args.inflightTtlMs);

    const now = Date.now();
    const existing = await findKey(ctx, args);

    if (existing === null || existing.expiresAt <= now) {
      const claimId = await mintClaim(ctx, {
        existing,
        expiresAt: now + args.inflightTtlMs,
        ref: args,
      });
      return { claimId, state: "fresh" as const };
    }

    if (existing.status === "done") {
      return { result: existing.result, state: "done" as const };
    }

    return {
      expiresAt: existing.expiresAt,
      retryAfterMs: existing.expiresAt - now,
      state: "inflight" as const,
    };
  },
  returns: beginResult,
});

/**
 * Mark `key` `done`, recording `result` and extending the grace window by
 * `doneTtlMs`. Returns a discriminated outcome so the host can detect a lost
 * claim: `recorded: false` with `missing` (key never existed), `expired` (the
 * inflight lease lapsed before completion), `superseded` (a newer claim replaced
 * this worker's lease), or `already_done` (a prior attempt won). When
 * `upsertOnMissing` is set, a `missing`/`expired` key is written as `done`
 * anyway — for hosts that would rather record the finished work than drop it.
 * Time is server-sourced.
 *
 * **Fencing without `claimId`:** a `complete` without `claimId` is accepted on a
 * key's first claim. Once `purge` deletes an expired row, the next `begin` starts
 * a new first claim, so a stalled worker's `complete` without `claimId` would be
 * accepted over the new worker's live claim. Set `requireClaimId: true` to fence
 * that: a `complete` without `claimId` on a live inflight claim then returns
 * `superseded` and writes nothing. Calls that cannot hit a live claim (missing
 * key, done key, lapsed lease) keep their results. Default `false` (unchanged).
 *
 * **Expiry check order (intentional asymmetry):** `complete` checks the
 * done-state BEFORE expiry. So an expired done key returns
 * `already_done`, not `expired`. This is intentional: a worker that manages to
 * call `complete` on a key that is already `done` — even if the done row's grace
 * window has since lapsed — must not overwrite a prior winner's recorded outcome.
 * The `expired` reason is reserved for inflight keys whose lease lapsed before
 * the holder could complete; it does not apply to keys already marked done.
 *
 * @throws `ConvexError({ code: "INVALID_KEY" | "INVALID_SCOPE" })` when `key` or
 *   `scope` is the empty string or longer than 256 characters (`string.length`,
 *   UTF-16 code units, so most emoji count as 2). A stored row whose key or scope
 *   is longer (written before the limit) stays readable with `get` but cannot be
 *   claimed or completed; it expires and `purge` deletes it.
 * @throws `ConvexError({ code: "INVALID_TTL" })` when `doneTtlMs` is not a
 *   positive finite number (≤ 0 or non-finite would produce `expiresAt ≤ now`,
 *   so the done grace window would expire on creation).
 */
export const complete = mutation({
  args: {
    claimId: v.optional(v.string()),
    doneTtlMs: v.number(),
    key: v.string(),
    requireClaimId: v.optional(v.boolean()),
    result: v.optional(jsonValue),
    scope: v.string(),
    upsertOnMissing: v.boolean(),
  },
  handler: async (ctx, args) => {
    validateKeyAndScope(args.key, args.scope);
    validateDoneTtl(args.doneTtlMs);

    const now = Date.now();
    const existing = await findKey(ctx, args);
    const expiresAt = now + args.doneTtlMs;

    if (existing === null) {
      if (!args.upsertOnMissing) {
        return { reason: "missing" as const, recorded: false as const };
      }
      await insertDone(ctx, args, expiresAt);
      return { recorded: true as const };
    }

    if (existing.status === "done") {
      return { reason: "already_done" as const, recorded: false as const };
    }
    if (isSuperseded(args, existing, now)) {
      return { reason: "superseded" as const, recorded: false as const };
    }
    // A lapsed lease is recorded only with `upsertOnMissing`.
    if (existing.expiresAt <= now && !args.upsertOnMissing) {
      return { reason: "expired" as const, recorded: false as const };
    }

    await ctx.db.patch("keys", existing._id, {
      expiresAt,
      result: args.result,
      status: "done",
    });
    return { recorded: true as const };
  },
  returns: completeResult,
});

/**
 * Delete up to `batch` keys whose `expiresAt < before`, oldest first via the
 * `by_expires` index. `before` defaults to the server clock (`Date.now()`) when
 * omitted, so the built-in cron sweeps the keys expired as of the run, and no others.
 * An explicit `before` is trusted as given: a future cutoff also deletes live
 * keys, so never derive it from untrusted input. If a full batch was removed
 * there may be more, so the sweep self-reschedules through `ctx.scheduler` until
 * a short batch signals the tail is clean. Idempotent for a past cutoff:
 * re-running it removes nothing new.
 */
export const purge = mutation({
  args: { batch: v.number(), before: v.optional(v.number()) },
  handler: async (ctx, args) => {
    validateBatch(args.batch);
    if (args.before !== undefined && !Number.isFinite(args.before)) {
      throw new ConvexError({
        code: "INVALID_BEFORE",
        message: "before must be finite",
      });
    }
    const before = args.before ?? Date.now();
    const stale = await ctx.db
      .query("keys")
      .withIndex("by_expires", (q) => q.lt("expiresAt", before))
      .take(args.batch);
    for (const row of stale) {
      await ctx.db.delete("keys", row._id);
    }
    if (stale.length === args.batch) {
      await ctx.scheduler.runAfter(0, api.mutations.purge, {
        batch: args.batch,
        before,
      });
    }
    return stale.length;
  },
  returns: v.number(),
});
