import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import crons, { PRUNE_BATCH, PRUNE_INTERVAL } from "../../src/component/crons";
import { register } from "../../src/test";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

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

describe("idempotency — begin / complete lifecycle", () => {
  test("first begin mints a fresh inflight key (happy path)", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.begin, { key: "op_1" });
    expect(r).toMatchObject({ state: "fresh" });
    const state = await t.query(api.queries.get, { key: "op_1" });
    expect(state?.status).toBe("inflight");
    expect(state?.result).toBeUndefined();
    // default inflight ttl 60_000 stamped from server time (now=0)
    expect(state?.expiresAt).toBe(60_000);
  });

  test("a second begin while inflight short-circuits with backoff hint", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 60_000,
      key: "op_2",
    });
    vi.setSystemTime(1000);
    const r = await t.mutation(api.mutations.begin, { key: "op_2" });
    expect(r).toEqual({
      expiresAt: 60_000,
      retryAfterMs: 59_000,
      state: "inflight",
    });
  });

  test("complete then begin replays the recorded result (done)", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "op_3" });
    vi.setSystemTime(5000);
    expect(
      await t.mutation(api.mutations.complete, {
        key: "op_3",
        result: { chargeId: "ch_42" },
      }),
    ).toEqual({ recorded: true });
    const r = await t.mutation(api.mutations.begin, { key: "op_3" });
    expect(r).toEqual({ result: { chargeId: "ch_42" }, state: "done" });
    const state = await t.query(api.queries.get, { key: "op_3" });
    expect(state?.status).toBe("done");
    expect(state?.result).toEqual({ chargeId: "ch_42" });
    // done grace window stamped (complete at 5_000 + default doneTtl 86_400_000)
    expect(state?.expiresAt).toBe(86_405_000);
  });

  test("complete with no result records done with undefined result", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "op_void" });
    expect(
      await t.mutation(api.mutations.complete, { key: "op_void" }),
    ).toEqual({
      recorded: true,
    });
    const r = await t.mutation(api.mutations.begin, { key: "op_void" });
    expect(r).toEqual({ state: "done" });
  });
});

describe("idempotency — complete discriminated outcome (lost claim)", () => {
  test("complete on a never-claimed key reports recorded:false missing", async () => {
    const t = setup();
    expect(await t.mutation(api.mutations.complete, { key: "ghost" })).toEqual({
      reason: "missing",
      recorded: false,
    });
    expect(await t.query(api.queries.get, { key: "ghost" })).toBeNull();
  });

  test("a second complete on a done key reports recorded:false already_done", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "op_dd" });
    await t.mutation(api.mutations.complete, { key: "op_dd", result: "first" });
    expect(
      await t.mutation(api.mutations.complete, {
        key: "op_dd",
        result: "second",
      }),
    ).toEqual({ reason: "already_done", recorded: false });
    // the first result is preserved
    const r = await t.mutation(api.mutations.begin, { key: "op_dd" });
    expect(r).toEqual({ result: "first", state: "done" });
  });

  test("complete after the inflight lease expired reports recorded:false expired", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "op_late",
    });
    vi.setSystemTime(100); // lease (expiresAt 10) lapsed
    expect(
      await t.mutation(api.mutations.complete, { key: "op_late", result: "x" }),
    ).toEqual({ reason: "expired", recorded: false });
  });

  test("complete after the inflight row was purged reports recorded:false missing", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "op_purged",
    });
    vi.setSystemTime(100);
    // purge sweeps the expired inflight row, then the worker completes late
    expect(
      await t.mutation(api.mutations.purge, { batch: 200, before: 100 }),
    ).toBe(1);
    expect(
      await t.mutation(api.mutations.complete, {
        key: "op_purged",
        result: "x",
      }),
    ).toEqual({ reason: "missing", recorded: false });
  });
});

describe("idempotency — upsertOnMissing (record lost work)", () => {
  test("strict client upserts a done row when the claim was missing", async () => {
    const t = setup();
    // never began — strict client has upsertOnMissing:true
    expect(
      await t.mutation(api.mutations.completeStrict, {
        key: "u_missing",
        result: { ok: true },
      }),
    ).toEqual({ recorded: true });
    const state = await t.query(api.queries.getStrict, { key: "u_missing" });
    expect(state?.status).toBe("done");
    expect(state?.result).toEqual({ ok: true });
  });

  test("strict client upserts a done row when the lease had expired", async () => {
    const t = setup();
    await t.mutation(api.mutations.beginStrict, { key: "u_exp" });
    vi.setSystemTime(2000); // strict inflight ttl default 60_000? begin uses 60_000 → not expired
    // force expiry by advancing past the default inflight ttl
    vi.setSystemTime(60_001);
    expect(
      await t.mutation(api.mutations.completeStrict, {
        key: "u_exp",
        result: { ok: false },
      }),
    ).toEqual({ recorded: true });
    const state = await t.query(api.queries.getStrict, { key: "u_exp" });
    expect(state?.result).toEqual({ ok: false });
  });
});

describe("idempotency — host result validator", () => {
  test("a result failing the host validator is rejected before storage", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.completeStrict, {
        key: "bad",
        result: { ok: "nope" },
      }),
    ).rejects.toThrow(/invalid result/);
    // nothing was stored
    expect(await t.query(api.queries.getStrict, { key: "bad" })).toBeNull();
  });
});

describe("idempotency — expiry (deterministic server time)", () => {
  test("begin after the inflight lease expires re-mints fresh, reusing the row", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 1,
      key: "op_exp",
    });
    expect(first).toMatchObject({ state: "fresh" });
    const rowBefore = await t.query(api.queries.get, { key: "op_exp" });
    vi.setSystemTime(5); // expiresAt 1 <= 5 → expired
    const second = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 1,
      key: "op_exp",
    });
    expect(second).toMatchObject({ state: "fresh" });
    const rowAfter = await t.query(api.queries.get, { key: "op_exp" });
    // reused in place: fresh inflight lease, no stale result
    expect(rowAfter?.status).toBe("inflight");
    expect(rowAfter?.result).toBeUndefined();
    expect(rowAfter?.expiresAt).toBe(6);
    expect(rowBefore?.expiresAt).toBe(1);
  });

  test("expired done key is re-minted fresh, not replayed", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "op_done_exp",
    });
    await t.mutation(api.mutations.complete, {
      doneTtlMs: 10,
      key: "op_done_exp",
      result: "old",
    });
    vi.setSystemTime(100); // done grace (expiresAt 10) expired
    const r = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "op_done_exp",
    });
    expect(r).toMatchObject({ state: "fresh" });
  });
});

describe("idempotency — lease fencing", () => {
  test("a stale worker cannot complete after an expired claim is re-minted", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "fenced",
    });
    expect(first.state).toBe("fresh");
    if (first.state !== "fresh") throw new Error("expected fresh claim");

    vi.setSystemTime(11);
    const second = await t.mutation(api.mutations.begin, {
      inflightTtlMs: 100,
      key: "fenced",
    });
    expect(second.state).toBe("fresh");
    if (second.state !== "fresh") throw new Error("expected fresh claim");
    expect(second.claimId).not.toBe(first.claimId);

    expect(
      await t.mutation(api.mutations.complete, {
        claimId: first.claimId,
        key: "fenced",
        result: "stale",
        upsertOnMissing: true,
      }),
    ).toEqual({ reason: "superseded", recorded: false });
    expect(
      await t.mutation(api.mutations.complete, {
        claimId: second.claimId,
        key: "fenced",
        result: "winner",
      }),
    ).toEqual({ recorded: true });
    const fenced = await t.query(api.queries.get, { key: "fenced" });
    expect(fenced?.result).toBe("winner");
  });

  test("legacy completion without a claim token fails closed after re-mint", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { inflightTtlMs: 1, key: "legacy" });
    vi.setSystemTime(2);
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 100,
      key: "legacy",
    });
    expect(await t.mutation(api.mutations.complete, { key: "legacy" })).toEqual(
      {
        reason: "superseded",
        recorded: false,
      },
    );
  });
});

describe("idempotency — concurrency", () => {
  test("concurrent begin on one key yields exactly one fresh", async () => {
    const t = setup();
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () =>
        t.mutation(api.mutations.begin, { key: "race" }),
      ),
    );
    const fresh = attempts.filter((a) => a.state === "fresh");
    const inflight = attempts.filter((a) => a.state === "inflight");
    expect(fresh).toHaveLength(1);
    expect(inflight).toHaveLength(7);
  });
});

describe("idempotency — get projection", () => {
  test("get returns null for a missing key, projection for inflight + done", async () => {
    const t = setup();
    expect(await t.query(api.queries.get, { key: "absent" })).toBeNull();
    await t.mutation(api.mutations.begin, { key: "op_g" });
    const inflight = await t.query(api.queries.get, { key: "op_g" });
    expect(inflight?.status).toBe("inflight");
    await t.mutation(api.mutations.complete, { key: "op_g", result: 7 });
    const done = await t.query(api.queries.get, { key: "op_g" });
    expect(done?.status).toBe("done");
    expect(done?.result).toBe(7);
  });

  test("get still returns an expired row until purge removes it", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { inflightTtlMs: 10, key: "op_x" });
    vi.setSystemTime(1000);
    const stale = await t.query(api.queries.get, { key: "op_x" });
    expect(stale).toMatchObject({ expiresAt: 10, status: "inflight" });
    await t.mutation(api.mutations.purge, { batch: 200 });
    expect(await t.query(api.queries.get, { key: "op_x" })).toBeNull();
  });
});

describe("idempotency — purge (bounded + self-rescheduling)", () => {
  test("purge with a future cutoff also deletes a live key", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "live_done" });
    await t.mutation(api.mutations.complete, { key: "live_done", result: 1 });
    const removed = await t.mutation(api.mutations.purge, {
      batch: 200,
      before: 1_000_000_000,
    });
    expect(removed).toBe(1);
    expect(
      await t.mutation(api.mutations.begin, { key: "live_done" }),
    ).toMatchObject({
      state: "fresh",
    });
  });

  test("purge removes only keys expired before the cutoff and returns the count", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { inflightTtlMs: 10, key: "stale" }); // expiresAt 10
    await t.mutation(api.mutations.begin, { inflightTtlMs: 1000, key: "live" }); // expiresAt 1000
    const removed = await t.mutation(api.mutations.purge, {
      batch: 200,
      before: 100,
    });
    expect(removed).toBe(1);
    expect(await t.query(api.queries.get, { key: "stale" })).toBeNull();
    expect(await t.query(api.queries.get, { key: "live" })).not.toBeNull();
  });

  test("purge with no cutoff defaults to server now and sweeps already-expired keys", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { inflightTtlMs: 1, key: "old" }); // expiresAt 1
    vi.setSystemTime(1000); // now past expiry
    const removed = await t.mutation(api.mutations.purge, {});
    expect(removed).toBe(1);
  });

  test("purge above the batch size self-reschedules and clears the whole tail", async () => {
    const t = setup();
    // mint 5 keys all expired at now=0 with a 1 ms lease
    for (const index of [0, 1, 2, 3, 4]) {
      await t.mutation(api.mutations.begin, {
        inflightTtlMs: 1,
        key: `b_${index}`,
      });
    }
    vi.setSystemTime(1000);
    // batch=2 < 5 → first pass removes 2 and self-reschedules the rest
    const firstPass = await t.mutation(api.mutations.purge, {
      batch: 2,
      before: 1000,
    });
    expect(firstPass).toBe(2);
    // drain the scheduled follow-up sweeps
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const index of [0, 1, 2, 3, 4]) {
      expect(await t.query(api.queries.get, { key: `b_${index}` })).toBeNull();
    }
  });
});

describe("idempotency — built-in prune cron", () => {
  test("registers a daily self-rescheduling prune job with the default page size", () => {
    expect(PRUNE_INTERVAL).toEqual({ hours: 24 });
    expect(PRUNE_BATCH).toBe(200);
    // the module's cronJobs() registration ran at import — the job is present
    expect(Object.keys(crons.crons)).toContain("idempotency:prune");
    const job = crons.crons["idempotency:prune"];
    expect(job?.name).toBe("mutations:purge");
    expect(job?.args).toEqual([{ batch: 200 }]);
    // the registered schedule itself, not only the exported constant
    expect(job?.schedule).toStrictEqual({ hours: 24, type: "interval" });
    expect(Object.keys(crons.crons)).toStrictEqual(["idempotency:prune"]);
  });
});

describe("idempotency — scopes", () => {
  test("the same key in different scopes is independent", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "shared", scope: "a" });
    const r = await t.mutation(api.mutations.begin, {
      key: "shared",
      scope: "b",
    });
    expect(r).toMatchObject({ state: "fresh" });
    const inScopeA = await t.query(api.queries.get, {
      key: "shared",
      scope: "a",
    });
    expect(inScopeA?.status).toBe("inflight");
    expect(
      await t.query(api.queries.get, { key: "shared", scope: "c" }),
    ).toBeNull();
  });
});

describe("idempotency — client options (custom scope + ttl)", () => {
  test("tenant client uses its default scope and ttls", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.beginTenant, { key: "t_1" });
    expect(r).toMatchObject({ state: "fresh" });
    const tenantRow = await t.query(api.queries.getTenant, { key: "t_1" });
    expect(tenantRow?.status).toBe("inflight");
    expect(await t.query(api.queries.get, { key: "t_1" })).toBeNull();
    expect(await t.mutation(api.mutations.purgeTenant, {})).toBe(0);
  });
});

describe("idempotency — effect-once proof (side-effect ran exactly once)", () => {
  test("calling idempotentIncrement twice with the same key increments the counter exactly once", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.idempotentIncrement, {
      counterName: "eo_counter",
      idemKey: "eo_1",
    });
    expect(first.ran).toBe(true);
    expect(first.value).toBe(1);

    const second = await t.mutation(api.mutations.idempotentIncrement, {
      counterName: "eo_counter",
      idemKey: "eo_1",
    });
    expect(second.ran).toBe(false);

    const counter = await t.query(api.queries.getCounter, {
      name: "eo_counter",
    });
    expect(counter).toBe(1);
  });
});

describe("idempotency — crash-recovery cycle (expire inflight, reclaim, re-execute)", () => {
  test("crash (no complete) → expire → reclaim fresh → complete → counter is 2 after two fresh claims", async () => {
    const t = setup();

    const first = await t.mutation(api.mutations.idempotentIncrement, {
      counterName: "cr_counter",
      idemKey: "cr_1",
      inflightTtlMs: 10,
    });
    expect(first.ran).toBe(true);
    expect(first.value).toBe(1);

    vi.setSystemTime(0);

    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 10,
      key: "cr_crash",
    });

    vi.setSystemTime(100);

    const reclaim = await t.mutation(api.mutations.idempotentIncrement, {
      counterName: "cr_counter",
      idemKey: "cr_crash",
      inflightTtlMs: 10,
    });
    expect(reclaim.ran).toBe(true);
    expect(reclaim.value).toBe(2);

    const counter = await t.query(api.queries.getCounter, {
      name: "cr_counter",
    });
    expect(counter).toBe(2);

    const replayAgain = await t.mutation(api.mutations.idempotentIncrement, {
      counterName: "cr_counter",
      idemKey: "cr_crash",
    });
    expect(replayAgain.ran).toBe(false);
    expect(await t.query(api.queries.getCounter, { name: "cr_counter" })).toBe(
      2,
    );
  });
});

describe("idempotency — concurrent complete() race", () => {
  test("two workers completing the same inflight key yield exactly one recorded:true", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "race_complete" });
    const results = await Promise.all([
      t.mutation(api.mutations.complete, {
        key: "race_complete",
        result: "worker_a",
      }),
      t.mutation(api.mutations.complete, {
        key: "race_complete",
        result: "worker_b",
      }),
    ]);
    const recorded = results.filter((r) => r.recorded);
    const alreadyDone = results.filter(
      (r) => !r.recorded && r.reason === "already_done",
    );
    expect(recorded).toHaveLength(1);
    expect(alreadyDone).toHaveLength(1);
  });
});

describe("idempotency — upsertOnMissing on an already_done key", () => {
  test("upsertOnMissing:true on an already_done key still returns already_done (no overwrite)", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "upsert_done" });
    await t.mutation(api.mutations.complete, {
      key: "upsert_done",
      result: "original",
    });
    const r = await t.mutation(api.mutations.complete, {
      key: "upsert_done",
      result: "overwrite_attempt",
      upsertOnMissing: true,
    });
    expect(r).toEqual({ reason: "already_done", recorded: false });
    const state = await t.query(api.queries.get, { key: "upsert_done" });
    expect(state?.result).toBe("original");
  });
});

describe("idempotency — expired done key receiving complete() returns already_done", () => {
  test("complete on an expired done key returns already_done, not expired (asymmetry)", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 100,
      key: "exp_done_complete",
    });
    await t.mutation(api.mutations.complete, {
      doneTtlMs: 10,
      key: "exp_done_complete",
      result: "saved",
    });
    vi.setSystemTime(200);
    const r = await t.mutation(api.mutations.complete, {
      key: "exp_done_complete",
      result: "attempt2",
    });
    expect(r).toEqual({ reason: "already_done", recorded: false });
  });
});

describe("idempotency — invalid TTL rejection (INVALID_TTL)", () => {
  test("inflightTtlMs:0 throws INVALID_TTL", async () => {
    const t = setup();
    await expectConvexError(
      t.mutation(api.mutations.begin, { inflightTtlMs: 0, key: "bad_ttl" }),
      "INVALID_TTL",
      "inflightTtlMs must be a positive finite number",
    );
    expect(await t.query(api.queries.get, { key: "bad_ttl" })).toBeNull();
  });

  test("inflightTtlMs:-1 throws INVALID_TTL", async () => {
    const t = setup();
    await expectConvexError(
      t.mutation(api.mutations.begin, { inflightTtlMs: -1, key: "neg_ttl" }),
      "INVALID_TTL",
      "inflightTtlMs must be a positive finite number",
    );
    expect(await t.query(api.queries.get, { key: "neg_ttl" })).toBeNull();
  });

  test("doneTtlMs:0 throws INVALID_TTL", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, { key: "bad_done_ttl" });
    await expectConvexError(
      t.mutation(api.mutations.complete, {
        doneTtlMs: 0,
        key: "bad_done_ttl",
      }),
      "INVALID_TTL",
      "doneTtlMs must be a positive finite number",
    );
    const row = await t.query(api.queries.get, { key: "bad_done_ttl" });
    expect(row?.status).toBe("inflight");
  });
});

describe("idempotency — purge edge cases", () => {
  test.each([Number.NaN, 0, -1, 1.5, 501])(
    "rejects invalid batch %s",
    async (batch) => {
      const t = setup();
      await expectConvexError(
        t.mutation(api.mutations.purge, { batch }),
        "INVALID_BATCH",
        "batch must be an integer between 1 and 500",
      );
    },
  );

  test("rejects a non-finite cutoff", async () => {
    const t = setup();
    await expectConvexError(
      t.mutation(api.mutations.purge, { before: Number.NaN }),
      "INVALID_BEFORE",
      "before must be finite",
    );
  });

  test("purge on empty table returns 0", async () => {
    const t = setup();
    const removed = await t.mutation(api.mutations.purge, {
      batch: 200,
      before: 9_999_999,
    });
    expect(removed).toBe(0);
  });

  test("purge preserves a non-expired done key", async () => {
    const t = setup();
    await t.mutation(api.mutations.begin, {
      inflightTtlMs: 100,
      key: "live_done",
    });
    await t.mutation(api.mutations.complete, {
      doneTtlMs: 100_000,
      key: "live_done",
      result: "keep",
    });
    vi.setSystemTime(50);
    const removed = await t.mutation(api.mutations.purge, {
      batch: 200,
      before: 50,
    });
    expect(removed).toBe(0);
    const state = await t.query(api.queries.get, { key: "live_done" });
    expect(state?.status).toBe("done");
    expect(state?.result).toBe("keep");
  });
});

describe("idempotency — empty key and scope rejection", () => {
  test("begin rejects an empty key with INVALID_KEY", async () => {
    const t = setup();
    await expectConvexError(
      t.mutation(api.mutations.begin, { key: "" }),
      "INVALID_KEY",
      "key must not be empty",
    );
  });

  test("begin rejects an empty scope with INVALID_SCOPE", async () => {
    const t = setup();
    await expectConvexError(
      t.mutation(api.mutations.begin, { key: "k", scope: "" }),
      "INVALID_SCOPE",
      "scope must not be empty",
    );
  });

  test("complete rejects an empty key with INVALID_KEY and writes nothing", async () => {
    const t = setup();
    await expectConvexError(
      t.mutation(api.mutations.complete, { key: "", upsertOnMissing: true }),
      "INVALID_KEY",
      "key must not be empty",
    );
    expect(await t.query(api.queries.get, { key: "" })).toBeNull();
  });

  test("complete rejects an empty scope with INVALID_SCOPE", async () => {
    const t = setup();
    await expectConvexError(
      t.mutation(api.mutations.complete, { key: "k", scope: "" }),
      "INVALID_SCOPE",
      "scope must not be empty",
    );
  });
});
