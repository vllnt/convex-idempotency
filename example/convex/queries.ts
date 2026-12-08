import { v } from "convex/values";

import { query } from "./_generated/server";
import { idem, strictIdem, tenantIdem } from "./clients";
import { keyState } from "./validators";

export const get = query({
  args: { key: v.string(), scope: v.optional(v.string()) },
  handler: (ctx, a) => idem.get(ctx, a.key, a.scope),
  returns: keyState,
});

/** Tenant client variant — exercises the `defaultScope` default branch. */
export const getTenant = query({
  args: { key: v.string() },
  handler: (ctx, a) => tenantIdem.get(ctx, a.key),
  returns: keyState,
});

/** Strict client variant — exercises `resultValidator`. */
export const getStrict = query({
  args: { key: v.string() },
  handler: (ctx, a) => strictIdem.get(ctx, a.key),
  returns: keyState,
});

/** Reads the host-side counter written by `incrementCounter`. */
export const getCounter = query({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const row = await ctx.db
      .query("counters")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique();
    return row?.value ?? 0;
  },
  returns: v.number(),
});
