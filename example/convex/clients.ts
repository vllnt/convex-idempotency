import { Idempotency } from "../../src/client";

import { components } from "./_generated/api";

/**
 * Host-app clients. The host owns auth: resolve identity here, then pass an
 * opaque `key` (and optional `scope`) into the idempotency client. Time is
 * server-sourced inside the component — there is no `now` override to pass.
 */
export const idem = new Idempotency<number | string | { chargeId: string }>(
  components.idempotency,
);

/** A second client with non-default options — exercises the client default branches. */
export const tenantIdem = new Idempotency(components.idempotency, {
  defaultDoneTtlMs: 1000,
  defaultInflightTtlMs: 1000,
  defaultScope: "tenant",
});

/** A client that upserts a lost claim and validates results against a host parser. */
export const strictIdem = new Idempotency<{ ok: boolean }>(
  components.idempotency,
  {
    defaultScope: "strict",
    resultValidator: (value) => {
      if (
        typeof value !== "object" ||
        value === null ||
        typeof (value as { ok?: unknown }).ok !== "boolean"
      ) {
        throw new Error("invalid result: expected { ok: boolean }");
      }
      return value as { ok: boolean };
    },
    upsertOnMissing: true,
  },
);
