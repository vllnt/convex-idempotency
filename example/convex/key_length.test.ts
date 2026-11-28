import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../src/component/_generated/api";
import schema from "../../src/component/schema";

const modules = import.meta.glob("../../src/component/**/*.ts");

/** Asserts that `call` rejects with a `ConvexError` whose `data` is exactly `{ code, message }`. */
async function expectConvexError(
  call: Promise<unknown>,
  code: string,
  message: string,
): Promise<void> {
  const error: unknown = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConvexError);
  expect(
    (error as ConvexError<{ code: string; message: string }>).data,
  ).toStrictEqual({ code, message });
}

const setup = () => convexTest(schema, modules);
type T = ReturnType<typeof setup>;

const rowCount = (t: T) =>
  t.run(async (ctx) => (await ctx.db.query("keys").collect()).length);

const callers = {
  begin: (t: T, key: string, scope: string) =>
    t.mutation(api.mutations.begin, { key, scope, inflightTtlMs: 60_000 }),
  complete: (t: T, key: string, scope: string) =>
    t.mutation(api.mutations.complete, {
      key,
      scope,
      result: "r",
      doneTtlMs: 60_000,
      upsertOnMissing: true,
    }),
};

const cases = [
  { fn: "begin", field: "key", code: "INVALID_KEY" },
  { fn: "begin", field: "scope", code: "INVALID_SCOPE" },
  { fn: "complete", field: "key", code: "INVALID_KEY" },
  { fn: "complete", field: "scope", code: "INVALID_SCOPE" },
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
        key,
        scope: "s",
        status: "done",
        claimId: "old",
        claimGeneration: 1,
        result: "old result",
        expiresAt: 1_000,
      }),
    );

    expect(await t.query(api.queries.get, { key, scope: "s" })).toStrictEqual({
      status: "done",
      result: "old result",
      expiresAt: 1_000,
    });
    for (const fn of ["begin", "complete"] as const) {
      await expectConvexError(
        callers[fn](t, key, "s"),
        "INVALID_KEY",
        "key must be at most 256 characters",
      );
    }
    expect(await t.query(api.queries.get, { key, scope: "s" })).toMatchObject({
      result: "old result",
      expiresAt: 1_000,
    });

    vi.setSystemTime(2_000);
    expect(await t.mutation(api.mutations.purge, { batch: 200 })).toBe(1);
    expect(await t.query(api.queries.get, { key, scope: "s" })).toBeNull();
  });
});
