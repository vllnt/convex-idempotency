import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../../src/component/_generated/api";
import schema from "../../src/component/schema";

const modules = import.meta.glob("../../src/component/**/*.ts");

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
  ).toStrictEqual({ code, message });
}

const setup = () => convexTest(schema, modules);
type T = ReturnType<typeof setup>;

const rowCount = (t: T) =>
  t.run(async (ctx) => {
    const rows = await ctx.db.query("keys").collect();
    return rows.length;
  });

const callers = {
  begin: (t: T, key: string, scope: string) =>
    t.mutation(api.mutations.begin, { inflightTtlMs: 60_000, key, scope }),
  complete: (t: T, key: string, scope: string) =>
    t.mutation(api.mutations.complete, {
      doneTtlMs: 60_000,
      key,
      result: "r",
      scope,
      upsertOnMissing: true,
    }),
};

const cases = [
  { code: "INVALID_KEY", field: "key", fn: "begin" },
  { code: "INVALID_SCOPE", field: "scope", fn: "begin" },
  { code: "INVALID_KEY", field: "key", fn: "complete" },
  { code: "INVALID_SCOPE", field: "scope", fn: "complete" },
] as const;

/** Calls `fn` with `value` as the tested field and a short valid value for the other one. */
const call = (t: T, c: (typeof cases)[number], value: string) =>
  c.field === "key"
    ? callers[c.fn](t, value, "s")
    : callers[c.fn](t, "k", value);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("key and scope length cap (256, string.length)", () => {
  test.each(cases)(
    "$fn accepts a 256-character $field and rejects 257 with $code, writing no row",
    async (c) => {
      const t = setup();
      await expectConvexError(
        call(t, c, "x".repeat(257)),
        c.code,
        `${c.field} must be at most 256 characters`,
      );
      expect(await rowCount(t)).toBe(0);

      await call(t, c, "x".repeat(256));
      expect(await rowCount(t)).toBe(1);
    },
  );

  test.each(cases)(
    "$fn counts UTF-16 code units for $field: 128 emoji pass, one more character throws",
    async (c) => {
      const t = setup();
      const emoji = "😀".repeat(128);
      expect(emoji.length).toBe(256);
      await expectConvexError(
        call(t, c, `${emoji}a`),
        c.code,
        `${c.field} must be at most 256 characters`,
      );
      expect(await rowCount(t)).toBe(0);

      await call(t, c, emoji);
      expect(await rowCount(t)).toBe(1);
    },
  );

  test("a row stored with a longer key stays readable, cannot be claimed or completed, and is purged once expired", async () => {
    const t = setup();
    const key = "k".repeat(300);
    await t.run((ctx) =>
      ctx.db.insert("keys", {
        claimGeneration: 1,
        claimId: "old",
        expiresAt: 1000,
        key,
        result: "old result",
        scope: "s",
        status: "done",
      }),
    );

    expect(await t.query(api.queries.get, { key, scope: "s" })).toStrictEqual({
      expiresAt: 1000,
      result: "old result",
      status: "done",
    });
    for (const fn of ["begin", "complete"] as const) {
      await expectConvexError(
        callers[fn](t, key, "s"),
        "INVALID_KEY",
        "key must be at most 256 characters",
      );
    }
    expect(await t.query(api.queries.get, { key, scope: "s" })).toMatchObject({
      expiresAt: 1000,
      result: "old result",
    });

    vi.setSystemTime(2000);
    expect(await t.mutation(api.mutations.purge, { batch: 200 })).toBe(1);
    expect(await t.query(api.queries.get, { key, scope: "s" })).toBeNull();
  });
});
