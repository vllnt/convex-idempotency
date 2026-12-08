import { v } from "convex/values";

/** Any stored result: tests also store shapes a client does not expect. */
export const anyResult = v.any();

export const beginResult = v.union(
  v.object({ claimId: v.string(), state: v.literal("fresh") }),
  v.object({
    expiresAt: v.number(),
    retryAfterMs: v.number(),
    state: v.literal("inflight"),
  }),
  v.object({ result: v.optional(anyResult), state: v.literal("done") }),
);

export const completeResult = v.union(
  v.object({ recorded: v.literal(true) }),
  v.object({
    reason: v.union(
      v.literal("missing"),
      v.literal("expired"),
      v.literal("superseded"),
      v.literal("already_done"),
    ),
    recorded: v.literal(false),
  }),
);

export const keyState = v.union(
  v.null(),
  v.object({
    expiresAt: v.number(),
    result: v.optional(anyResult),
    status: v.union(v.literal("inflight"), v.literal("done")),
  }),
);
