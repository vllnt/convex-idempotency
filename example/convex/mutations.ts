import { v } from "convex/values";

import { mutation, type MutationCtx } from "./_generated/server";
import { idem, strictIdem, tenantIdem } from "./clients";
import { anyResult, beginResult, completeResult } from "./validators";

type IdemResult = number | string | { chargeId: string };

export const begin = mutation({
  args: {
    inflightTtlMs: v.optional(v.number()),
    key: v.string(),
    scope: v.optional(v.string()),
  },
  handler: (ctx, a) =>
    idem.begin(ctx, a.key, { inflightTtlMs: a.inflightTtlMs, scope: a.scope }),
  returns: beginResult,
});

export const complete = mutation({
  args: {
    claimId: v.optional(v.string()),
    doneTtlMs: v.optional(v.number()),
    key: v.string(),
    result: v.optional(anyResult),
    scope: v.optional(v.string()),
    upsertOnMissing: v.optional(v.boolean()),
  },
  handler: (ctx, a) =>
    // Any shape on purpose: tests store values that later fail a client's check.
    idem.complete(ctx, a.key, a.result as IdemResult | undefined, {
      claimId: a.claimId,
      doneTtlMs: a.doneTtlMs,
      scope: a.scope,
      upsertOnMissing: a.upsertOnMissing,
    }),
  returns: completeResult,
});

export const purge = mutation({
  args: { batch: v.optional(v.number()), before: v.optional(v.number()) },
  handler: (ctx, a) => idem.purge(ctx, { batch: a.batch, before: a.before }),
  returns: v.number(),
});

/** Tenant client variants — exercise the `defaultScope` / ttl default branches. */
export const beginTenant = mutation({
  args: { key: v.string() },
  handler: (ctx, a) => tenantIdem.begin(ctx, a.key),
  returns: beginResult,
});

export const purgeTenant = mutation({
  args: {},
  handler: (ctx) => tenantIdem.purge(ctx),
  returns: v.number(),
});

/** Strict client variants — exercise `resultValidator` + `upsertOnMissing`. */
export const beginStrict = mutation({
  args: { key: v.string() },
  handler: (ctx, a) => strictIdem.begin(ctx, a.key),
  returns: beginResult,
});

export const completeStrict = mutation({
  args: { claimId: v.optional(v.string()), key: v.string(), result: anyResult },
  handler: (ctx, a) =>
    // Any shape on purpose: the strict client's `resultValidator` rejects bad ones.
    strictIdem.complete(ctx, a.key, a.result as { ok: boolean }, {
      claimId: a.claimId,
    }),
  returns: completeResult,
});

async function bumpCounter(ctx: MutationCtx, name: string): Promise<number> {
  const existing = await ctx.db
    .query("counters")
    .withIndex("by_name", (q) => q.eq("name", name))
    .unique();
  const next = existing === null ? 1 : existing.value + 1;
  await (existing === null
    ? ctx.db.insert("counters", { name, value: next })
    : ctx.db.patch("counters", existing._id, { value: next }));
  return next;
}

/**
 * Host-side counter helpers used by the effect-once and crash-recovery tests.
 * The counter lives in the host's own `counters` table, outside the
 * component's sandboxed tables, so incrementing it proves the host's
 * side-effect ran.
 */
export const incrementCounter = mutation({
  args: { name: v.string() },
  handler: (ctx, { name }) => bumpCounter(ctx, name),
  returns: v.number(),
});

/**
 * Idempotency-gated increment: begin → increment → complete. Calls with the
 * same `idemKey` increment the counter once: the second call short-circuits at
 * `begin` returning `done`.
 */
export const idempotentIncrement = mutation({
  args: {
    counterName: v.string(),
    doneTtlMs: v.optional(v.number()),
    idemKey: v.string(),
    inflightTtlMs: v.optional(v.number()),
  },
  handler: async (ctx, { counterName, doneTtlMs, idemKey, inflightTtlMs }) => {
    const claim = await idem.begin(ctx, idemKey, { inflightTtlMs });
    if (claim.state !== "fresh") {
      const counter = await ctx.db
        .query("counters")
        .withIndex("by_name", (q) => q.eq("name", counterName))
        .unique();
      return { ran: false as const, value: counter?.value ?? 0 };
    }
    const next = await bumpCounter(ctx, counterName);
    await idem.complete(ctx, idemKey, next, {
      claimId: claim.claimId,
      doneTtlMs,
    });
    return { ran: true as const, value: next };
  },
  returns: v.union(
    v.object({ ran: v.literal(true), value: v.number() }),
    v.object({ ran: v.literal(false), value: v.number() }),
  ),
});
