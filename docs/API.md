# API Reference — @vllnt/convex-idempotency

**Compatibility:** `convex@^1.45.0`, Node.js 20 or later. `/test` also needs
`convex-test` (whose current versions need `convex@^1.46.0`) and Vite. Error
codes are listed at the end of this page.

## Entry points

| Import                                           | Provides                                                                                                                                                                |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@vllnt/convex-idempotency`                      | `Idempotency` class; types `IdempotencyComponent`, `IdempotencyOptions`, `BeginOptions`, `CompleteOptions`, `BeginResult`, `CompleteResult`, `KeyState`, `ResultParser` |
| `@vllnt/convex-idempotency/convex.config`        | The component definition to mount with `app.use(...)` (named `idempotency`)                                                                                             |
| `@vllnt/convex-idempotency/test`                 | `register` function: `register(t, name = "idempotency")` mounts the component in a `convex-test` instance built from the host app's own schema                          |
| `@vllnt/convex-idempotency/_generated/component` | Type-only `ComponentApi` of the mounted component                                                                                                                       |

`/convex.config.js` and `/_generated/component.js` are aliases of the same two
entry points, and `@vllnt/convex-idempotency/package.json` exports the manifest
for tools that read it.

Mount it in `convex/convex.config.ts`:

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import idempotency from "@vllnt/convex-idempotency/convex.config";

const app = defineApp();
app.use(idempotency);
export default app;
```

## Client

`new Idempotency<TResult = unknown>(component, options?)`

- `component`: `components.idempotency` from your app's `convex/_generated/api`
  (type `IdempotencyComponent`, the function references the client calls).
- `options`: `IdempotencyOptions<TResult>`, all optional:

| Option                 | Type                    | Default      | Effect                                                                                 |
| ---------------------- | ----------------------- | ------------ | -------------------------------------------------------------------------------------- |
| `defaultScope`         | `string`                | `"global"`   | Scope used when a call omits `scope`. Must not be `""` (`begin`/`complete` throw)      |
| `defaultInflightTtlMs` | `number`                | `60_000`     | Inflight lease (ms) used when `begin` omits `inflightTtlMs`                            |
| `defaultDoneTtlMs`     | `number`                | `86_400_000` | Done grace (ms) used when `complete` omits `doneTtlMs`                                 |
| `upsertOnMissing`      | `boolean`               | `false`      | `complete` records a `missing` or `expired` key as `done` instead of `recorded: false` |
| `requireClaimId`       | `boolean`               | `false`      | `complete` without `claimId` on a live claim returns `superseded` (recommended; see [`complete`](#completectx-key-result-opts--completeresult)) |
| `resultValidator`      | `ResultParser<TResult>` | none         | `(value: unknown) => TResult`; runs on `begin`, `get` and `complete` results           |

Construct the client with the mounted component and optional config:

```ts
// convex/idempotency.ts
import { Idempotency } from "@vllnt/convex-idempotency";
import { components } from "./_generated/api";

type MyResult = { id: string };
export const idem = new Idempotency<MyResult>(components.idempotency, {
  defaultScope: "global", // namespace applied when a call omits `scope`
  defaultInflightTtlMs: 60_000, // inflight lease (ms) when `begin` omits `inflightTtlMs` (60s)
  defaultDoneTtlMs: 86_400_000, // done grace (ms) when `complete` omits `doneTtlMs` (24h)
  upsertOnMissing: false, // record finished work even if the claim row vanished
  requireClaimId: true, // fence a stale `complete` that omits `claimId` (recommended)
  resultValidator: (value) => {
    if (
      typeof value !== "object" ||
      value === null ||
      !("id" in value) ||
      typeof value.id !== "string"
    ) {
      throw new Error("Invalid stored result");
    }
    return { id: value.id };
  },
});
```

`Idempotency<TResult = unknown>` is generic over the host's stored outcome type.
All methods take the host `ctx` as the first argument: `begin`, `complete` and
`purge` need a mutation or action context (`runMutation`); `get` works with any
context that has `runQuery`.

**Time is server-sourced.** The component's mutations (`begin`, `complete`,
`purge`) read the server clock (`Date.now()`) themselves, and no function takes
a caller-supplied `now`, so a skewed or hostile client clock cannot make a key
look live or expired. `get` reads no clock: it returns the stored `expiresAt`.
The one time input is `purge`'s optional `before` cutoff (see below).

**Result validation.** When `resultValidator` is set it runs at the client
boundary: over the value written by `complete` (before storage) and over the
value returned by `begin` (`done` replay) and `get`. It must return a typed
`TResult` or throw. A Zod `.parse` or a hand-written type guard fits
(`convex/values` validators have no `.parse`). Omit it to leave results
unvalidated.

## Mutations

Every optional field in `opts`, and in the constructor options, also accepts an
explicit `undefined`, treated the same as leaving the field out (so the default
applies where there is one). So a host can pass `v.optional(...)` arguments
straight through, even with `exactOptionalPropertyTypes` on.

### `begin(ctx, key, opts?) → BeginResult`

`opts` (type `BeginOptions`): `{ scope?: string; inflightTtlMs?: number }`.

Claim `key` for an operation. The discriminated result is:

- `{ state: "fresh"; claimId }` — the key was just minted (or a prior claim had
  expired and was re-minted in place); the caller should perform the work and
  pass the opaque `claimId` to `complete`.
- `{ state: "inflight"; expiresAt; retryAfterMs }` — another attempt holds an
  unexpired claim; do not re-run. `expiresAt` is when the lease frees and
  `retryAfterMs` is the backoff before retrying.
- `{ state: "done"; result? }` — a prior attempt already completed; `result`
  carries the recorded outcome (validated) for a short-circuit replay.

Mints an inflight key with `expiresAt = now + inflightTtlMs`. An expired key
(any status) is re-minted `fresh` by patching the existing row in place (the id
is reused, the stale result cleared).

**Expiry check order:** `begin` checks expiry **before** the done-state. An
expired done key is therefore re-minted `fresh` — the grace window has elapsed
and the ledger permits another attempt. Whether external work is safe to repeat
is still the host/provider's responsibility.

**`key` and `scope` must be 1 to 256 characters.** An empty string throws
`ConvexError({ code: "INVALID_KEY" })` / `INVALID_SCOPE` before any write, and
so does a value longer than 256. The length is JavaScript `string.length`
(UTF-16 code units), so most emoji count as 2. Shorten or hash long keys: a
SHA-256 hex digest is 64 characters.

**`inflightTtlMs` must be a positive finite number.** Passing `0`, a negative
value, `NaN` or `Infinity` throws `ConvexError({ code: "INVALID_TTL" })`. A zero
or negative TTL would produce `expiresAt ≤ now`, immediately expiring the claim.

### `complete(ctx, key, result?, opts?) → CompleteResult`

`opts` (type `CompleteOptions`):
`{ scope?: string; claimId?: string; doneTtlMs?: number; upsertOnMissing?: boolean }`.

Mark `key` `done`, recording `result` and extending the grace window
(`expiresAt = now + doneTtlMs`). The discriminated result lets a host detect a
lost claim:

- `{ recorded: true }` — the outcome was written.
- `{ recorded: false; reason }` — the claim was lost; `reason` is `missing` (no
  key), `expired` (the inflight lease lapsed before completion), `superseded` (a
  newer claim replaced this worker's lease), or `already_done` (a prior attempt
  won).

When `upsertOnMissing` is set, a `missing`/`expired` key is written as `done`
anyway — recording finished work rather than dropping it (returns
`{ recorded: true }`). A `superseded` claim is never upserted or allowed to
overwrite the current lease. For migration compatibility, an omitted claim ID is
accepted only for the first claim generation; after `begin` re-mints an expired
row it fails closed as `superseded`. `purge` deletes expired rows, and the next
`begin` inserts a new row at the first generation, so after a purge an omitted
claim ID is accepted again, including from a worker whose claim had expired
before the purge. Pass `claimId` to stay fenced: a stale claim ID returns
`superseded` whether or not the row was purged.

**`requireClaimId` (recommended).** With the client option
`requireClaimId: true`, a `complete` without `claimId` on a key whose inflight
lease is still live returns `{ recorded: false, reason: "superseded" }` and
writes nothing, so a stalled worker cannot overwrite a newer worker's claim
after a purge. Calls that cannot hit a live claim give the same results as
without the option: a missing key (`missing`, or recorded with
`upsertOnMissing`), a done key (`already_done`) and a lapsed lease (`expired`,
or recorded with `upsertOnMissing`). It throws no new error. The default is
`false`, which keeps the first-claim behavior above. Turn it on only after every
`complete` passes the `claimId` from `begin`: a worker that holds the live claim
but omits its `claimId` also gets `superseded`, and its result is not recorded. The component's `complete`
mutation takes the same flag as an optional `requireClaimId` argument.

**Expiry check order:** `complete` checks the done-state **before** expiry. An
expired done key therefore returns `already_done`, not `expired` — a prior
winner's recorded outcome must not be overwritten by a late attempt, even after
the grace window has lapsed. The `expired` reason applies only to inflight keys
whose lease lapsed before completion.

**`key` and `scope` must be 1 to 256 characters** (same errors as `begin`).
`get` does not check them: it looks up the `(scope, key)` pair as given. 0.1.0
and its canaries (the empty-value guard first shipped in `0.1.1-canary.1d25c30`)
let `begin` and `complete` (with `upsertOnMissing`) store an empty key or scope,
and releases before 0.2.0 also stored keys and scopes longer than 256
characters. `get` can still return such a row until `purge` deletes it;
otherwise it returns `null`. `begin` and `complete` throw on those values, so
such a row cannot be claimed or updated; it expires and `purge` deletes it.

**`doneTtlMs` must be a positive finite number.** Passing `0`, a negative value,
`NaN` or `Infinity` throws `ConvexError({ code: "INVALID_TTL" })`.

### `purge(ctx, opts?) → number`

`opts`: `{ before?: number; batch?: number }` (defaults: `before = Date.now()`,
`batch = 200`; valid batch range: 1–500).

Delete up to `batch` keys whose `expiresAt < before`, oldest first via the
`by_expires` index, and return the count removed in the first pass. If a full
batch was removed the sweep self-reschedules through the component scheduler
until the expired tail is clean. Idempotent for a past cutoff: re-running it
removes nothing new.

**`before` is trusted as given.** A future `before` also deletes live keys
(inflight and done), which lets the work run again. Omit it, or compute it on
the server; never pass a value from client input. A built-in cron,
`idempotency:prune` (`crons.ts`), runs `purge` every 24 h with `batch` 200 and
the default cutoff; call `purge` directly only for an extra or custom-cadence
sweep.

## Queries

### `get(ctx, key, scope?) → { status, result?, expiresAt } | null`

The stored state for `key` in `scope`, or `null` if no row exists. `status` is
`inflight` or `done`; `result` is present only when `done` (validated);
`expiresAt` is the absolute ms timestamp after which the key may be re-minted.
`scope` defaults to the client's `defaultScope`.

`get` does not filter by time: an expired row is still returned until `purge`
deletes it or `begin` re-mints it. Compare `expiresAt` with the current time if
you need to know whether it is still live.

## Error codes

Invalid arguments throw a `ConvexError` whose `data.code` is one of:

| Code             | Message                                          | Thrown by           | Cause                                                |
| ---------------- | ------------------------------------------------ | ------------------- | ---------------------------------------------------- |
| `INVALID_KEY`    | `key must not be empty`                          | `begin`, `complete` | `key` is the empty string                            |
| `INVALID_KEY`    | `key must be at most 256 characters`             | `begin`, `complete` | `key.length` is over 256 (UTF-16 code units)         |
| `INVALID_SCOPE`  | `scope must not be empty`                        | `begin`, `complete` | `scope` is the empty string                          |
| `INVALID_SCOPE`  | `scope must be at most 256 characters`           | `begin`, `complete` | `scope.length` is over 256 (UTF-16 code units)       |
| `INVALID_TTL`    | `inflightTtlMs must be a positive finite number` | `begin`             | `inflightTtlMs` is zero, negative, `NaN` or infinite |
| `INVALID_TTL`    | `doneTtlMs must be a positive finite number`     | `complete`          | `doneTtlMs` is zero, negative, `NaN` or infinite     |
| `INVALID_BATCH`  | `batch must be an integer between 1 and 500`     | `purge`             | `batch` is not an integer between 1 and 500          |
| `INVALID_BEFORE` | `before must be finite`                          | `purge`             | `before` is not finite                               |

Auth and ownership are the host's job: a component cannot read `ctx.auth`, so
authorize the caller and derive `key`/`scope` before calling the client.
