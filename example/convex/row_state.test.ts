import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../../src/component/_generated/api";
import schema from "../../src/component/schema";

const modules = import.meta.glob("../../src/component/**/*.ts");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("idempotency — stored row after a re-mint", () => {
  test("begin on an expired done key clears the old result and keeps the row _id", async () => {
    const t = convexTest(schema, modules);
    const first = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 100,
      key: "remint",
      scope: "s",
    });
    if (first.state !== "fresh") throw new Error("expected fresh");
    vi.setSystemTime(10);
    expect(
      await t.mutation(api.mutations.complete, {
        claimId: first.claimId,
        doneTtlMs: 10,
        key: "remint",
        result: { old: true },
        scope: "s",
        upsertOnMissing: false,
      }),
    ).toStrictEqual({ recorded: true });
    const before = await t.run((ctx) => ctx.db.query("keys").unique());
    expect(before).toMatchObject({
      claimGeneration: 1,
      claimId: first.claimId,
      expiresAt: 20,
      result: { old: true },
      status: "done",
    });

    vi.setSystemTime(100); // done grace (expiresAt 20) lapsed
    const second = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 50,
      key: "remint",
      scope: "s",
    });
    if (second.state !== "fresh") throw new Error("expected fresh");

    const rows = await t.run((ctx) => ctx.db.query("keys").collect());
    expect(rows).toHaveLength(1);
    const after = rows[0];
    expect(after?._id).toBe(before?._id);
    expect(after?._creationTime).toBe(before?._creationTime);
    expect(after).not.toHaveProperty("result");
    expect(after).toMatchObject({
      claimGeneration: 2,
      claimId: second.claimId,
      expiresAt: 150,
      status: "inflight",
    });
    expect(second.claimId).not.toBe(first.claimId);
  });
});
