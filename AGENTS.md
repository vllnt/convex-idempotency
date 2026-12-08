<!-- convex-ai-start -->
This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read `example/convex/_generated/ai/guidelines.md` first** for
important guidelines on how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running `npx convex ai-files install`.
<!-- convex-ai-end -->

`example/convex/_generated/ai/guidelines.md` is generated and git-ignored, so a fresh clone lacks
it. If it is missing, run `pnpm exec convex ai-files install` from the repository root before you
edit AGENTS.md (it needs network access to version.convex.dev, but no Convex login or deployment;
`convex.json` sets `aiFiles.skills.agents` to `[]`, so it installs no agent skills). Whether or not
it succeeds, it rewrites the block above and creates `CLAUDE.md`: then run `git restore AGENTS.md`
and delete `CLAUDE.md` (`pnpm lint` fails while it exists), and commit neither. If it cannot run,
follow https://docs.convex.dev/ and the conventions below.

# @vllnt/convex-idempotency

Lease-based idempotency key ledger for retried operations, as a Convex component. It follows the
vllnt Component Standard (see the `oss-packages` hub `AGENTS.md`).

## Agent instructions

`AGENTS.md` is the sole agent-instruction source for this repository. Do not add
`CLAUDE.md` or `.claude` content.

## Architecture

```
src/
├── shared.ts              # constants: component name, default scope, TTLs, batch size, key length cap
├── test.ts                # convex-test register() helper
├── client/
│   ├── index.ts           # Idempotency<TResult> class (consumer-facing API)
│   └── types.ts           # public TypeScript interfaces
└── component/
    ├── schema.ts           # sandboxed table: keys {key, scope, status, result?, expiresAt}
    ├── convex.config.ts    # defineComponent("idempotency")
    ├── mutations.ts        # begin, complete, purge
    ├── queries.ts          # get
    ├── validators.ts       # shared validators (beginResult, completeResult, jsonValue)
    └── crons.ts            # daily purge cron (self-rescheduling)
```

Sandboxed table: `keys` — unique per `(scope, key)`, indexed `by_scope_key` (lookup) and
`by_expires` (sweep). No host tables are touched. The stored `result` is opaque to the component;
the host narrows it via a `resultValidator` at the client boundary.

## Ownership boundary

**Component owns:**

- The dedup ledger (`keys` table) — mint, expire, purge
- Server-sourced time — `Date.now()` inside every mutation (`get` reads no clock); no caller-supplied `now` (the only
  time input is `purge`'s optional `before` cutoff)
- TTL validation — `inflightTtlMs` / `doneTtlMs` must be positive finite numbers
- Lifecycle: `absent → inflight → done → expired → re-minted`
- The discriminated return shapes (`BeginResult`, `CompleteResult`)
- The daily purge cron and `purge` mutation

**Host owns:**

- The operation being deduped and its domain meaning
- Auth and authorization — whether a caller may use a given key/scope
- The stored `result` type (`TResult`) — opaque to the component, narrowed by `resultValidator`
- Interpreting `{ state: "inflight" }` (backoff) and `{ recorded: false }` (lost claim)

**Auth:** the component is completely auth-agnostic. The host resolves identity, decides access, and
passes an opaque `key`. `scope` provides namespacing per tenant/operation-type; both are opaque strings.

## Key design decisions

- **Expiry-before-done in `begin` (intentional asymmetry):** `begin` checks expiry **before**
  done-state. An expired done key is therefore re-minted `fresh` — the grace window has elapsed and
  the operation may safely re-run. This is the correct recovery path: the done grace exists precisely
  to replay within the window; outside it the key behaves as never-seen.

- **Done-before-expiry in `complete` (intentional asymmetry):** `complete` checks done-state
  **before** expiry. An expired done key returns `already_done`, not `expired`. A late attempt must
  never overwrite a prior winner's recorded outcome — the `expired` reason is reserved for inflight
  keys whose lease lapsed before completion.

- **Server-sourced time:** every mutation calls `Date.now()` internally (`get` reads no clock); no API surface accepts a
  caller-supplied `now` (`purge`'s optional `before` cutoff is the one time input, trusted as
  given; a future value deletes live keys). A hostile or skewed client clock cannot force a key to
  look live (hijack a replay) or expired (bypass dedup).

- **Empty key/scope guard:** `begin` and `complete` reject an empty `key` (`INVALID_KEY`) or
  `scope` (`INVALID_SCOPE`) before any write. `get` stays permissive (reactive queries).
- **Length cap:** `begin` and `complete` also reject a `key` or `scope` whose `string.length`
  (UTF-16 code units) is over `MAX_KEY_LENGTH` (256, `src/shared.ts`). Older, longer rows stay
  readable with `get`, cannot be claimed or completed, and are purged once expired.

- **INVALID_TTL guard:** `inflightTtlMs` and `doneTtlMs` must be positive finite numbers. Passing
  `0`, a negative, or `Infinity` throws `ConvexError({ code: "INVALID_TTL" })` before any write.
  A zero/negative TTL would produce `expiresAt ≤ now`, immediately expiring the claim.

- **Row re-mint in place:** an expired key is patched (status reset, result cleared, new
  `expiresAt`) rather than deleted and re-inserted, preserving the row `_id` across the re-mint.

- **Replay without re-execution:** `begin` returning `{ state: "done", result }` short-circuits the
  caller; the result is the stored validated value — the work is never re-executed.

- **Bounded purge + self-reschedule:** `purge` removes up to `batch` expired keys (default 200) per
  pass and self-reschedules via `ctx.scheduler` when a full batch was removed, running until the
  tail is clean. Idempotent for a past cutoff; a future `before` also deletes live keys. The
  built-in daily cron drives it automatically.

- **Backend-only (no `./react` entry):** pure infra dedup — no user-facing reactive surface. No
  hooks or client components shipped. This was an explicit analysis decision (see README).

## Conventions

- Mutations in `mutations.ts`, queries in `queries.ts` (enforced by `convexNode` from
  `@vllnt/eslint-config/convex-node`).
- Explicit `args` + `returns` on every Convex function.
- Host data via typed generics / `resultValidator` — never `v.any()` dumps; `jsonValue` is the
  documented last resort for the stored opaque result.
- 100% test coverage is BLOCKING (`vitest.config.mts` thresholds: statements, branches, functions, lines).
- Runtime deps: only official `@convex-dev/*` + `@vllnt/*`.

## Docs sync

| Changed | Update in the same commit |
|---------|--------------------------|
| Public API (begin/complete/get/purge signatures) | README `## API` table, `docs/API.md`, `llms.txt` context |
| Config options / defaults | README `## API` table (`IdempotencyOptions` row) and `## Limits and gotchas` defaults, `docs/API.md` `## Client` section |
| Schema / table / indexes | `docs/API.md`, `llms.txt` context, Architecture above |
| Error codes / messages | `docs/API.md` → `## Error codes` table and README `## Errors and fixes` (exact message; `test:package` checks both) |
| `peerDependencies.convex` version | `llms.txt` context line (`convex@^X.Y.Z`), `docs/API.md` Compatibility line, README `## Compatibility` peer range |
| Lifecycle / expiry asymmetry | `docs/API.md` begin/complete sections, Key design decisions above |
| Shipped files (`package.json` `files`) or `exports` | `scripts/test-package.mjs` required list; `scripts/test-package-consumer.mjs` consumer (it must use every public export); run `pnpm build && pnpm test:package` |
| README sections/examples, Links, footer, `llms.txt` Ecosystem, exports or error codes | Run `pnpm build && pnpm test:package`; it runs `scripts/check-documentation.mjs` |
| Any change | `pnpm generate:llms` to check the `llms.txt` links |

Grep old values before committing (e.g. `git grep "1.36.1"` → must be empty).

## Generated code

- Every `**/_generated/**` file is owned exclusively by Convex CLI codegen.
- Never create, edit, lint, or format generated files manually.
- Run `pnpm codegen` to regenerate them and commit the generated output unchanged.
- Exception: `example/convex/_generated/ai/` is written by `pnpm exec convex ai-files install`
  (see the top of this file), not by `pnpm codegen`, and is git-ignored, so never commit it.

## Foundation

This package follows @vllnt/typescript and @vllnt/eslint-config strictly. Never
turn off a tsconfig flag, add a local rule override or ignore, or use an inline
eslint config to get green. A disable comment is for one line, names the rule
and gives a reason (`// eslint-disable-next-line <rule> -- <why>`). If a rule is
wrong, fix it in @vllnt/eslint-config. `pnpm lint` and `pnpm typecheck` pass
with zero warnings.
