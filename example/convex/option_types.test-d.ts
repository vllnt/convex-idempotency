import { expectTypeOf, test } from "vitest";
import type { BeginOptions, CompleteOptions } from "../../src/client/index";

/** Type-level checks on the exported per-call option interfaces. */
test("BeginOptions has exactly the begin per-call fields", () => {
  expectTypeOf<BeginOptions>().toEqualTypeOf<{
    scope?: string | undefined;
    inflightTtlMs?: number | undefined;
  }>();
});

test("CompleteOptions has exactly the complete per-call fields", () => {
  expectTypeOf<CompleteOptions>().toEqualTypeOf<{
    scope?: string | undefined;
    claimId?: string | undefined;
    doneTtlMs?: number | undefined;
    upsertOnMissing?: boolean | undefined;
  }>();
});
