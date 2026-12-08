import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";

import { api } from "../../src/component/_generated/api";
import schema from "../../src/component/schema";

const modules = import.meta.glob("../../src/component/**/*.ts");

describe("idempotency — rows stored before claim fencing", () => {
  test("a row without claimGeneration counts as generation 1 and completes without a claim token", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("keys", {
        expiresAt: Date.now() + 60_000,
        key: "legacy_row",
        scope: "default",
        status: "inflight",
      });
    });
    expect(
      await t.mutation(api.mutations.complete, {
        doneTtlMs: 1000,
        key: "legacy_row",
        scope: "default",
        upsertOnMissing: false,
      }),
    ).toEqual({ recorded: true });
    expect(
      await t.query(api.queries.get, { key: "legacy_row", scope: "default" }),
    ).toMatchObject({ status: "done" });
  });

  test("an expired row without claimGeneration re-mints as generation 2 and fences a token-less complete", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("keys", {
        expiresAt: Date.now() - 1,
        key: "legacy_expired",
        scope: "default",
        status: "inflight",
      }),
    );
    const claim = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 60_000,
      key: "legacy_expired",
      scope: "default",
    });
    if (claim.state !== "fresh") throw new Error("expected fresh");
    const row = await t.run((ctx) => ctx.db.get(id));
    expect(row).toMatchObject({
      claimGeneration: 2,
      claimId: claim.claimId,
      status: "inflight",
    });

    // the old worker never had a claim token: the re-mint supersedes it
    expect(
      await t.mutation(api.mutations.complete, {
        doneTtlMs: 1000,
        key: "legacy_expired",
        result: "stale",
        scope: "default",
        upsertOnMissing: true,
      }),
    ).toStrictEqual({ reason: "superseded", recorded: false });
    // the new claim holder still completes
    expect(
      await t.mutation(api.mutations.complete, {
        claimId: claim.claimId,
        doneTtlMs: 1000,
        key: "legacy_expired",
        result: "fresh",
        scope: "default",
        upsertOnMissing: false,
      }),
    ).toStrictEqual({ recorded: true });
    expect(
      await t.query(api.queries.get, {
        key: "legacy_expired",
        scope: "default",
      }),
    ).toMatchObject({ result: "fresh", status: "done" });
  });
});
