import { expectTypeOf, test } from "vitest";

import type { BeginResult, CompleteResult } from "../../src/client/index";

/** Type-level checks on the public result unions. */
type Done<T> = Extract<BeginResult<T>, { state: "done" }>;
type Lost = Extract<CompleteResult, { recorded: false }>;

test("CompleteResult's reason union is exactly the four lost-claim reasons", () => {
  expectTypeOf<Lost["reason"]>().toEqualTypeOf<
    "already_done" | "expired" | "missing" | "superseded"
  >();
  expectTypeOf<Extract<CompleteResult, { recorded: true }>>().toEqualTypeOf<{
    recorded: true;
  }>();
});

test("BeginResult<T> done result is T | undefined and may be left out", () => {
  expectTypeOf<Done<{ id: string }>["result"]>().toEqualTypeOf<
    undefined | { id: string }
  >();
  // `result` is optional: a done replay without a stored result fits
  expectTypeOf<{ state: "done" }>().toExtend<BeginResult<{ id: string }>>();
  expectTypeOf<{ result: number; state: "done" }>().not.toExtend<
    BeginResult<{ id: string }>
  >();
});

test("BeginResult discriminates on state", () => {
  expectTypeOf<BeginResult<unknown>["state"]>().toEqualTypeOf<
    "done" | "fresh" | "inflight"
  >();
  expectTypeOf<
    Extract<BeginResult<unknown>, { state: "fresh" }>
  >().toEqualTypeOf<{
    claimId: string;
    state: "fresh";
  }>();
});
