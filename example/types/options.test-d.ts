import type { GenericMutationCtx } from "convex/server";
import { expectTypeOf, test } from "vitest";

import type { IdempotencyOptions } from "../../src/client/index";
import { Idempotency } from "../../src/client/index";
import { components } from "../convex/_generated/api";
import type { DataModel } from "../convex/_generated/dataModel";

/**
 * Type-level regression tests: hosts forward optional Convex args
 * (`v.optional(...)`, typed `T | undefined`) straight into the client options.
 * This must compile with `exactOptionalPropertyTypes` on, which this repo's
 * TypeScript preset enables.
 */
declare const maybeString: string | undefined;
declare const maybeNumber: number | undefined;
declare const maybeBoolean: boolean | undefined;
declare const mutationCtx: GenericMutationCtx<DataModel>;

const idem = new Idempotency<{ id: string }>(components.idempotency);

test("constructor options accept explicit undefined", () => {
  const options = {
    defaultDoneTtlMs: maybeNumber,
    defaultInflightTtlMs: maybeNumber,
    defaultScope: maybeString,
    resultValidator: undefined,
    upsertOnMissing: maybeBoolean,
  };
  expectTypeOf(options).toExtend<IdempotencyOptions<{ id: string }>>();
});

test("begin options accept explicit undefined", () => {
  expectTypeOf(idem.begin).toBeCallableWith(mutationCtx, "k", {
    inflightTtlMs: maybeNumber,
    scope: maybeString,
  });
});

test("complete options accept explicit undefined", () => {
  expectTypeOf(idem.complete).toBeCallableWith(mutationCtx, "k", undefined, {
    claimId: maybeString,
    doneTtlMs: maybeNumber,
    scope: maybeString,
    upsertOnMissing: maybeBoolean,
  });
});

test("purge options accept explicit undefined", () => {
  expectTypeOf(idem.purge).toBeCallableWith(mutationCtx, {
    batch: maybeNumber,
    before: maybeNumber,
  });
});

test("options still reject values of the wrong type", () => {
  expectTypeOf<{ scope: number }>().not.toExtend<
    NonNullable<Parameters<typeof idem.begin>[2]>
  >();
});
