import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { Idempotency } from "../../src/client/index";
import { register } from "../../src/test";

import { components } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Worker A claims and stalls, purge deletes its row, worker B re-claims. */
async function staleAfterPurge(
  idem: Idempotency<{ by: string }>,
  t: ReturnType<typeof setup>,
) {
  const a = await t.run((ctx) =>
    idem.begin(ctx, "job", { inflightTtlMs: 1000 }),
  );
  if (a.state !== "fresh") throw new Error("expected fresh");
  vi.setSystemTime(5000);
  expect(await t.run((ctx) => idem.purge(ctx))).toBe(1);
  const b = await t.run((ctx) =>
    idem.begin(ctx, "job", { inflightTtlMs: 60_000 }),
  );
  if (b.state !== "fresh") throw new Error("expected fresh");
  return { a, b };
}

describe("requireClaimId: fence stale workers that omit claimId", () => {
  test("on: a stale claimId-less complete after purge + re-claim is superseded", async () => {
    const t = setup();
    const idem = new Idempotency<{ by: string }>(components.idempotency, {
      requireClaimId: true,
    });
    const { b } = await staleAfterPurge(idem, t);

    expect(
      await t.run((ctx) => idem.complete(ctx, "job", { by: "A" })),
    ).toStrictEqual({
      reason: "superseded",
      recorded: false,
    });
    expect(await t.run((ctx) => idem.get(ctx, "job"))).toMatchObject({
      status: "inflight",
    });
    // The live worker still records its own result.
    expect(
      await t.run((ctx) =>
        idem.complete(ctx, "job", { by: "B" }, { claimId: b.claimId }),
      ),
    ).toStrictEqual({ recorded: true });
    expect(await t.run((ctx) => idem.get(ctx, "job"))).toMatchObject({
      result: { by: "B" },
      status: "done",
    });
  });

  test("off (default): the same stale complete is accepted, as before", async () => {
    const t = setup();
    const idem = new Idempotency<{ by: string }>(components.idempotency);
    await staleAfterPurge(idem, t);
    expect(
      await t.run((ctx) => idem.complete(ctx, "job", { by: "A" })),
    ).toStrictEqual({
      recorded: true,
    });
  });

  test("on: complete with the claimId records; a live first claim without one does not", async () => {
    const t = setup();
    const idem = new Idempotency<string>(components.idempotency, {
      requireClaimId: true,
    });
    const claim = await t.run((ctx) => idem.begin(ctx, "k"));
    if (claim.state !== "fresh") throw new Error("expected fresh");
    expect(await t.run((ctx) => idem.complete(ctx, "k", "x"))).toStrictEqual({
      reason: "superseded",
      recorded: false,
    });
    expect(
      await t.run((ctx) =>
        idem.complete(ctx, "k", "x", { claimId: claim.claimId }),
      ),
    ).toStrictEqual({ recorded: true });
  });

  test("on: calls that cannot hit a live claim keep today's results", async () => {
    const t = setup();
    const idem = new Idempotency<string>(components.idempotency, {
      requireClaimId: true,
    });
    // No row: missing, or written with upsertOnMissing.
    expect(await t.run((ctx) => idem.complete(ctx, "none", "x"))).toStrictEqual(
      {
        reason: "missing",
        recorded: false,
      },
    );
    expect(
      await t.run((ctx) =>
        idem.complete(ctx, "none", "x", { upsertOnMissing: true }),
      ),
    ).toStrictEqual({ recorded: true });
    // Already done.
    expect(await t.run((ctx) => idem.complete(ctx, "none", "y"))).toStrictEqual(
      {
        reason: "already_done",
        recorded: false,
      },
    );
    // An expired lease, nobody holds it.
    await t.run((ctx) => idem.begin(ctx, "lapsed", { inflightTtlMs: 1000 }));
    vi.setSystemTime(2000);
    expect(
      await t.run((ctx) => idem.complete(ctx, "lapsed", "x")),
    ).toStrictEqual({
      reason: "expired",
      recorded: false,
    });
    expect(
      await t.run((ctx) =>
        idem.complete(ctx, "lapsed", "x", { upsertOnMissing: true }),
      ),
    ).toStrictEqual({ recorded: true });
  });
});
