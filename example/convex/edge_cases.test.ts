import { componentsGeneric } from "convex/server";
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { Idempotency } from "../../src/client/index";
import type { ComponentApi } from "../../src/component/_generated/component";
import { register } from "../../src/test";

import { api, components } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}

/** Asserts that `call` rejects with a `ConvexError` whose `data` equals `{ code, message }`. */
async function expectConvexError(
  call: Promise<unknown>,
  code: string,
  message: string,
): Promise<void> {
  const error: unknown = await call.catch((error_: unknown) => error_);
  expect(error).toBeInstanceOf(ConvexError);
  expect(
    (error as ConvexError<{ code: string; message: string }>).data,
  ).toStrictEqual({
    code,
    message,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TTL values that are not positive finite numbers", () => {
  test.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "begin rejects inflightTtlMs %s with INVALID_TTL and writes no row",
    async (inflightTtlMs) => {
      const t = setup();
      await expectConvexError(
        t.mutation(api.mutations.begin, { inflightTtlMs, key: "ttl_in" }),
        "INVALID_TTL",
        "inflightTtlMs must be a positive finite number",
      );
      expect(await t.query(api.queries.get, { key: "ttl_in" })).toBeNull();
    },
  );

  test.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    "complete rejects doneTtlMs %s with INVALID_TTL and writes nothing",
    async (doneTtlMs) => {
      const t = setup();
      // a missing key with upsertOnMissing would otherwise insert a done row
      await expectConvexError(
        t.mutation(api.mutations.complete, {
          doneTtlMs,
          key: "ttl_missing",
          upsertOnMissing: true,
        }),
        "INVALID_TTL",
        "doneTtlMs must be a positive finite number",
      );
      expect(await t.query(api.queries.get, { key: "ttl_missing" })).toBeNull();

      // an inflight row stays inflight, with its lease unchanged
      await t.mutation(api.mutations.begin, {
        inflightTtlMs: 500,
        key: "ttl_live",
      });
      await expectConvexError(
        t.mutation(api.mutations.complete, {
          doneTtlMs,
          key: "ttl_live",
          result: 1,
        }),
        "INVALID_TTL",
        "doneTtlMs must be a positive finite number",
      );
      expect(await t.query(api.queries.get, { key: "ttl_live" })).toStrictEqual(
        {
          expiresAt: 500,
          status: "inflight",
        },
      );
    },
  );
});

describe("client options", () => {
  test('defaultScope: "" throws INVALID_SCOPE on begin and complete', async () => {
    const t = setup();
    const emptyScope = new Idempotency(components.idempotency, {
      defaultScope: "",
    });
    await t.run(async (ctx) => {
      await expectConvexError(
        emptyScope.begin(ctx, "k"),
        "INVALID_SCOPE",
        "scope must not be empty",
      );
      await expectConvexError(
        emptyScope.complete(ctx, "k", "r", { upsertOnMissing: true }),
        "INVALID_SCOPE",
        "scope must not be empty",
      );
      // nothing was written under the empty scope
      expect(await emptyScope.get(ctx, "k")).toBeNull();
    });
  });

  test("defaultInflightTtlMs sets the lease and defaultDoneTtlMs the done grace", async () => {
    const t = setup();
    const custom = new Idempotency<string>(components.idempotency, {
      defaultDoneTtlMs: 7000,
      defaultInflightTtlMs: 5000,
      defaultScope: "custom_ttl",
    });
    // convex-test pins the clock for each top-level transaction, so each step is its own `t.run`
    vi.setSystemTime(1000);
    const claim = await t.run(async (ctx) => {
      const r = await custom.begin(ctx, "k");
      expect(await custom.get(ctx, "k")).toStrictEqual({
        expiresAt: 6000,
        status: "inflight",
      });
      return r;
    });
    if (claim.state !== "fresh") throw new Error("expected fresh");
    vi.setSystemTime(2000);
    await t.run(async (ctx) => {
      expect(
        await custom.complete(ctx, "k", "ok", { claimId: claim.claimId }),
      ).toStrictEqual({
        recorded: true,
      });
      expect(await custom.get(ctx, "k")).toStrictEqual({
        expiresAt: 9000,
        result: "ok",
        status: "done",
      });
    });
  });

  test("a per-call upsertOnMissing: false overrides a client default of true", async () => {
    const t = setup();
    const upserting = new Idempotency<number>(components.idempotency, {
      defaultScope: "upsert_default",
      upsertOnMissing: true,
    });
    await t.run(async (ctx) => {
      expect(
        await upserting.complete(ctx, "never_claimed", 1, {
          upsertOnMissing: false,
        }),
      ).toStrictEqual({ reason: "missing", recorded: false });
      expect(await upserting.get(ctx, "never_claimed")).toBeNull();
      // an explicit undefined falls back to the client default (true)
      expect(
        await upserting.complete(ctx, "never_claimed", 2, {
          upsertOnMissing: undefined,
        }),
      ).toStrictEqual({ recorded: true });
      const stored = await upserting.get(ctx, "never_claimed");
      expect(stored?.result).toBe(2);
    });
  });

  test("upsertOnMissing on an expired done key returns already_done and keeps the result", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 100,
      key: "exp_done_upsert",
    });
    vi.setSystemTime(50);
    await t.mutation(api.mutations.complete, {
      doneTtlMs: 10,
      key: "exp_done_upsert",
      result: "original",
    });
    vi.setSystemTime(500); // done grace (expiresAt 60) lapsed
    expect(
      await t.mutation(api.mutations.complete, {
        key: "exp_done_upsert",
        result: "late",
        upsertOnMissing: true,
      }),
    ).toStrictEqual({ reason: "already_done", recorded: false });
    expect(
      await t.query(api.queries.get, { key: "exp_done_upsert" }),
    ).toStrictEqual({
      expiresAt: 60,
      result: "original",
      status: "done",
    });
  });
});

describe("resultValidator failures on read", () => {
  test("begin (done replay) and get throw when the stored value fails the validator", async () => {
    const t = setup();
    // `idem` has no validator; write into the strict client's scope
    expect(
      await t.mutation(api.mutations.complete, {
        key: "bad_stored",
        result: { ok: "nope" },
        scope: "strict",
        upsertOnMissing: true,
      }),
    ).toStrictEqual({ recorded: true });
    await expect(
      t.mutation(api.mutations.beginStrict, { key: "bad_stored" }),
    ).rejects.toThrow("invalid result: expected { ok: boolean }");
    await expect(
      t.query(api.queries.getStrict, { key: "bad_stored" }),
    ).rejects.toThrow("invalid result: expected { ok: boolean }");
    // the raw value is still stored, unchanged
    const stored = await t.query(api.queries.get, {
      key: "bad_stored",
      scope: "strict",
    });
    expect(stored?.result).toStrictEqual({ ok: "nope" });
  });
});

describe("expiry boundaries (expiresAt == now)", () => {
  test("begin re-mints fresh when expiresAt equals now", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "edge_begin",
    });
    vi.setSystemTime(9);
    expect(
      await t.mutation(api.mutations.begin, { key: "edge_begin" }),
    ).toStrictEqual({
      expiresAt: 10,
      retryAfterMs: 1,
      state: "inflight",
    });
    vi.setSystemTime(10);
    const second = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "edge_begin",
    });
    expect(second.state).toBe("fresh");
    expect(second).not.toStrictEqual(first);
    const row = await t.query(api.queries.get, { key: "edge_begin" });
    expect(row?.expiresAt).toBe(20);
  });

  test("complete returns expired when expiresAt equals now", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "edge_complete",
    });
    vi.setSystemTime(10);
    expect(
      await t.mutation(api.mutations.complete, {
        key: "edge_complete",
        result: 1,
      }),
    ).toStrictEqual({ reason: "expired", recorded: false });
  });

  test("purge keeps a key whose expiresAt equals before (strict <)", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "edge_purge",
    });
    expect(
      await t.mutation(api.mutations.purge, { batch: 200, before: 10 }),
    ).toBe(0);
    expect(
      await t.query(api.queries.get, { key: "edge_purge" }),
    ).not.toBeNull();
    expect(
      await t.mutation(api.mutations.purge, { batch: 200, before: 11 }),
    ).toBe(1);
    expect(await t.query(api.queries.get, { key: "edge_purge" })).toBeNull();
  });
});

describe("purge details", () => {
  test.each([1, 500])("accepts batch %s", async (batch) => {
    const t = setup();
    await t.mutation(api.mutations.begin, { inflightTtlMs: 1, key: "one" });
    expect(await t.mutation(api.mutations.purge, { batch, before: 100 })).toBe(
      1,
    );
    expect(await t.query(api.queries.get, { key: "one" })).toBeNull();
  });

  test.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects before %s with INVALID_BEFORE",
    async (before) => {
      const t = setup();
      await expectConvexError(
        t.mutation(api.mutations.purge, { before }),
        "INVALID_BEFORE",
        "before must be finite",
      );
    },
  );

  test("deletes the oldest key first", async () => {
    const t = setup();
    // minted out of expiry order
    await t.mutation(api.mutations.begin, { inflightTtlMs: 30, key: "c" });
    await t.mutation(api.mutations.begin, { inflightTtlMs: 10, key: "a" });
    await t.mutation(api.mutations.begin, { inflightTtlMs: 20, key: "b" });
    expect(
      await t.mutation(api.mutations.purge, { batch: 1, before: 1000 }),
    ).toBe(1);
    expect(await t.query(api.queries.get, { key: "a" })).toBeNull();
    expect(await t.query(api.queries.get, { key: "b" })).not.toBeNull();
    expect(await t.query(api.queries.get, { key: "c" })).not.toBeNull();
    // the self-rescheduled pass takes the next oldest
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.queries.get, { key: "b" })).toBeNull();
    expect(await t.query(api.queries.get, { key: "c" })).not.toBeNull();
  });

  test("re-scheduled passes keep the first pass's cutoff", async () => {
    const t = setup();
    for (const key of ["x1", "x2", "x3"]) {
      await t.mutation(api.mutations.begin, { inflightTtlMs: 10, key }); // short lease, expired long before 1_000
    }
    vi.setSystemTime(100);
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 1400,
      key: "later",
    }); // expiresAt 1_500
    vi.setSystemTime(1000);
    // no `before`: the first pass uses server now (1_000) as the cutoff
    expect(await t.mutation(api.mutations.purge, { batch: 2 })).toBe(2);
    // "later" expires before the follow-up pass runs
    vi.setSystemTime(2000);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const key of ["x1", "x2", "x3"]) {
      expect(await t.query(api.queries.get, { key })).toBeNull();
    }
    expect(await t.query(api.queries.get, { key: "later" })).toStrictEqual({
      expiresAt: 1500,
      status: "inflight",
    });
  });

  test("re-running with a past cutoff removes nothing new", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { inflightTtlMs: 10, key: "gone" });
    await t.mutation(api.mutations.begin, { inflightTtlMs: 1000, key: "kept" });
    expect(
      await t.mutation(api.mutations.purge, { batch: 200, before: 100 }),
    ).toBe(1);
    expect(
      await t.mutation(api.mutations.purge, { batch: 200, before: 100 }),
    ).toBe(0);
    expect(await t.query(api.queries.get, { key: "kept" })).not.toBeNull();
  });
});

describe("claim fencing after purge", () => {
  test("purge resets the claim: a stale complete is fenced by its claimId, not without one", async () => {
    const t = setup();
    const idem = new Idempotency<{ by: string }>(components.idempotency);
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
    // With its claimId, the stale worker is superseded and the new claim survives.
    expect(
      await t.run((ctx) =>
        idem.complete(ctx, "job", { by: "A" }, { claimId: a.claimId }),
      ),
    ).toStrictEqual({ reason: "superseded", recorded: false });
    expect(await t.run((ctx) => idem.get(ctx, "job"))).toMatchObject({
      status: "inflight",
    });
    // Without a claimId the purged row's history is gone: the new row is a first
    // claim again, so the stale complete is accepted (documented in README).
    expect(
      await t.run((ctx) => idem.complete(ctx, "job", { by: "A" })),
    ).toStrictEqual({
      recorded: true,
    });
    expect(
      await t.run((ctx) =>
        idem.complete(ctx, "job", { by: "B" }, { claimId: b.claimId }),
      ),
    ).toStrictEqual({ reason: "already_done", recorded: false });
  });
});

describe("register with a custom mount name", () => {
  test('register(t, "second") mounts a separate ledger a client can use', async () => {
    const t = convexTest(schema, modules);
    register(t);
    register(t, "second");
    // `components` is a runtime proxy; the example app's generated types only know `idempotency`
    const secondRef = componentsGeneric()
      .second as unknown as ComponentApi<"second">;
    const second = new Idempotency<string>(secondRef);
    await t.run(async (ctx) => {
      const claim = await second.begin(ctx, "k");
      if (claim.state !== "fresh") throw new Error("expected fresh");
      expect(
        await second.complete(ctx, "k", "from_second", {
          claimId: claim.claimId,
        }),
      ).toStrictEqual({
        recorded: true,
      });
      expect(await second.begin(ctx, "k")).toStrictEqual({
        result: "from_second",
        state: "done",
      });
    });
    // the default mount is a different ledger: the same key is still unclaimed there
    expect(await t.query(api.queries.get, { key: "k" })).toBeNull();
    const claim = await t.mutation(api.mutations.begin, { key: "k" });
    expect(claim.state).toBe("fresh");
  });
});

describe("get with empty input", () => {
  test('get("") does not throw and returns null', async () => {
    const t = setup();
    expect(await t.query(api.queries.get, { key: "" })).toBeNull();
    expect(await t.query(api.queries.get, { key: "k", scope: "" })).toBeNull();
    expect(await t.query(api.queries.get, { key: "", scope: "" })).toBeNull();
  });
});

describe("document size limit", () => {
  test("a result over 1 MiB is rejected and the claim stays inflight", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { inflightTtlMs: 1000, key: "big" });
    await expect(
      t.mutation(api.mutations.complete, {
        key: "big",
        result: "x".repeat(1 << 20),
      }),
    ).rejects.toThrow(/Value is too large/);
    expect(await t.query(api.queries.get, { key: "big" })).toStrictEqual({
      expiresAt: 1000,
      status: "inflight",
    });
  });
});
