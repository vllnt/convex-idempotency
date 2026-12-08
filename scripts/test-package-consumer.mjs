import { execFileSync } from "node:child_process";
import console from "node:console";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

/**
 * Installs the real npm tarball in a clean consumer project and uses it the way
 * a host app does. Run after `pnpm build`.
 *
 * 1. `npm pack` the package, then `pnpm install` the tarball with the `convex`,
 *    `convex-test` and `vite` versions locked in pnpm-lock.yaml.
 * 2. Node imports every runtime entry point in package.json "exports".
 * 3. This repo's vitest runs `register` from `/test` (it needs Vite's
 *    `import.meta.glob`) and calls the mounted component.
 * 4. This repo's tsc type-checks a strict consumer that uses every public export
 *    under `moduleResolution` `bundler` and `nodenext`, with `skipLibCheck: false`.
 *
 * The temp directory is removed on success and on failure.
 */

const ROOT = join(import.meta.dirname, "..");
/** @type {{ exports: Record<string, unknown>, name: string, packageManager: string, pnpm: unknown, version: string }} */
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const PACKAGE = manifest.name;
/** Runs under vitest, not plain Node: it uses `import.meta.glob`. */
const TEST_ENTRY = "./test";
const PEERS = ["convex", "convex-test", "vite"];

/** @param {string} name @returns {string} the version this repo's lockfile pins */
function lockedVersion(name) {
  const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
  const importer = lock.split("\nimporters:\n")[1]?.split("\npackages:\n")[0];
  const match = new RegExp(
    `\\n {6}'?${name}'?:\\n {8}specifier: [^\\n]+\\n {8}version: ([^\\s(]+)`,
  ).exec(importer ?? "");
  if (match === null) throw new Error(`pnpm-lock.yaml does not lock ${name}`);
  return match[1];
}

/** @param {unknown} target @returns {boolean} whether Node can load this export */
function hasRuntimeTarget(target) {
  return (
    typeof target === "string" ||
    (typeof target === "object" && target !== null && "default" in target)
  );
}

/**
 * @param {string} step
 * @param {string[]} commandLine the command, then its arguments
 * @param {string} cwd
 * @returns {string} stdout
 */
function run(step, [command = "", ...commandArguments], cwd) {
  try {
    return execFileSync(command, commandArguments, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: "pipe",
    });
  } catch (error) {
    const failed =
      /** @type {{ message: string, stderr?: string, stdout?: string }} */ (
        error
      );
    const output = [failed.stdout, failed.stderr].filter(Boolean).join("\n");
    throw new Error(`${step}:\n${output.trim() || failed.message}`);
  }
}

/** @param {string} path @param {string | object} content */
function write(path, content) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    typeof content === "string"
      ? content
      : JSON.stringify(content, undefined, 2),
  );
}

const entries = Object.entries(manifest.exports);
const runtimeEntries = entries
  .filter(([key, target]) => key !== TEST_ENTRY && hasRuntimeTarget(target))
  .map(([key]) => key);
const typedEntries = entries
  .map(([key]) => key)
  .filter((key) => key !== "./package.json");
/** @param {string} key an "exports" key @returns {string} its import specifier */
const spec = (key) => (key === "." ? PACKAGE : `${PACKAGE}${key.slice(1)}`);

const RUNTIME_CHECK = `
const name = ${JSON.stringify(PACKAGE)};
const keys = ${JSON.stringify(runtimeEntries)};
const failures = [];
const loaded = {};
for (const key of keys) {
  const id = key === "." ? name : name + key.slice(1);
  try {
    loaded[key] = key.endsWith(".json")
      ? await import(id, { with: { type: "json" } })
      : await import(id);
  } catch (error) {
    failures.push(\`cannot import \${id}: \${error.message}\`);
  }
}
const expect = (ok, message) => { if (!ok) failures.push(message); };
const root = loaded["."];
if (root) {
  expect(typeof root.Idempotency === "function", "Idempotency is not exported as a class");
  try {
    new root.Idempotency({ mutations: {}, queries: {} });
  } catch (error) {
    failures.push(\`new Idempotency(...) throws: \${error.message}\`);
  }
}
for (const key of ["./convex.config", "./convex.config.js"]) {
  if (loaded[key]) {
    const value = loaded[key].default;
    expect(typeof value === "object" && value !== null, \`\${name}\${key.slice(1)} has no default component definition\`);
  }
}
const pkg = loaded["./package.json"];
if (pkg) {
  expect(pkg.default.name === name && pkg.default.version === ${JSON.stringify(manifest.version)}, "package.json name or version does not match");
}
if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
console.log(keys.length);
`;

// Runs under this repo's vitest with --globals, so it imports nothing from vitest.
const REGISTER_TEST = `
import { convexTest } from "convex-test";
import { componentsGeneric, defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { register } from "${PACKAGE}/test";

test("register mounts the installed component", async () => {
  const schema = defineSchema({ notes: defineTable({ text: v.string() }) });
  // convex-test locates the host's modules by their _generated directory.
  const t = convexTest(schema, { "./convex/_generated/api.ts": async () => ({}) });
  register(t);
  const { begin } = componentsGeneric().idempotency.mutations;
  const args = { key: "order-1", scope: "orders", inflightTtlMs: 60_000 };
  expect((await t.mutation(begin, args)).state).toBe("fresh");
  expect((await t.mutation(begin, args)).state).toBe("inflight");
});
`;

const CONSUMER = `
import { Idempotency } from "${PACKAGE}";
import type {
  BeginOptions,
  BeginResult,
  CompleteOptions,
  CompleteResult,
  IdempotencyComponent,
  IdempotencyOptions,
  KeyState,
  ResultParser,
} from "${PACKAGE}";
import idempotency from "${PACKAGE}/convex.config";
import type { ComponentApi } from "${PACKAGE}/_generated/component";
import { register } from "${PACKAGE}/test";
import { convexTest } from "convex-test";
import {
  componentsGeneric,
  defineApp,
  defineSchema,
  defineTable,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";
${typedEntries
  .map((key, index) => `import type * as entry${index} from "${spec(key)}";`)
  .join("\n")}

export type Entries = [${typedEntries.map((_, index) => `typeof entry${index}`).join(", ")}];

const app = defineApp();
app.use(idempotency);
export default app;

const components = componentsGeneric() as unknown as {
  idempotency: ComponentApi<"idempotency">;
};
const component: IdempotencyComponent = components.idempotency;

interface Charge {
  chargeId: string;
}
const parseCharge: ResultParser<Charge> = (value) => {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { chargeId?: unknown }).chargeId === "string"
  ) {
    return value as Charge;
  }
  throw new Error("invalid charge");
};
const options: IdempotencyOptions<Charge> = {
  defaultScope: "payments",
  defaultInflightTtlMs: undefined,
  resultValidator: parseCharge,
};
const idem = new Idempotency<Charge>(component, options);

export const charge = mutationGeneric({
  args: { key: v.string() },
  handler: async (ctx, { key }): Promise<string> => {
    const beginOptions: BeginOptions = { scope: undefined };
    const started: BeginResult<Charge> = await idem.begin(ctx, key, beginOptions);
    if (started.state === "done") return started.result?.chargeId ?? "none";
    if (started.state === "inflight") return \`retry in \${started.retryAfterMs}\`;
    const recorded: CompleteResult = await idem.complete(
      ctx,
      key,
      { chargeId: "ch_1" },
      { claimId: started.claimId, scope: undefined } satisfies CompleteOptions,
    );
    return recorded.recorded ? "recorded" : recorded.reason;
  },
});

export const status = queryGeneric({
  args: { key: v.string() },
  handler: async (ctx, { key }): Promise<KeyState<Charge> | null> =>
    idem.get(ctx, key),
});

export const sweep = mutationGeneric({
  args: {},
  handler: async (ctx): Promise<number> => idem.purge(ctx, { batch: 10 }),
});

const hostSchema = defineSchema({ notes: defineTable({ text: v.string() }) });
export function mountForTests(): void {
  const t = convexTest(hostSchema, {});
  register(t);
  register(t, "second");
}
`;

/** @param {string} resolution */
function tsconfig(resolution) {
  return {
    compilerOptions: {
      exactOptionalPropertyTypes: true,
      lib: ["ES2022", "DOM"],
      module: resolution === "nodenext" ? "NodeNext" : "ESNext",
      moduleResolution: resolution,
      noEmit: true,
      skipLibCheck: false,
      strict: true,
      target: "ES2022",
      types: [],
    },
    files: ["src/consumer.ts"],
  };
}

const work = mkdtempSync(join(tmpdir(), "convex-idempotency-consumer-"));
/** @type {Error | undefined} */
let failure;
try {
  const packDirectory = join(work, "pack");
  mkdirSync(packDirectory);
  const packed = run(
    "npm pack failed",
    [
      "npm",
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      packDirectory,
    ],
    ROOT,
  );
  /** @type {[{ filename: string }]} */
  const [pack] = JSON.parse(packed);
  const tarball = join(packDirectory, pack.filename);

  const app = join(work, "consumer");
  write(join(app, "package.json"), {
    dependencies: {
      [PACKAGE]: `file:${tarball}`,
      ...Object.fromEntries(PEERS.map((name) => [name, lockedVersion(name)])),
    },
    name: "consumer",
    // Same pnpm version, overrides and ignored builds as this repo.
    packageManager: manifest.packageManager,
    pnpm: manifest.pnpm,
    private: true,
    type: "module",
  });
  // Same release-age gate as this repo: pnpm 10 reads it only from
  // pnpm-workspace.yaml (settings only), and this install has no lockfile.
  copyFileSync(
    join(ROOT, "pnpm-workspace.yaml"),
    join(app, "pnpm-workspace.yaml"),
  );
  run(
    "pnpm install of the packed tarball failed",
    [
      "pnpm",
      "install",
      "--prefer-offline",
      "--no-frozen-lockfile",
      "--reporter=silent",
    ],
    app,
  );

  write(join(app, "runtime-check.mjs"), RUNTIME_CHECK);
  const imported = run(
    "a runtime entry point does not load in Node",
    [process.execPath, "runtime-check.mjs"],
    app,
  ).trim();

  write(join(app, "test", "register.test.ts"), REGISTER_TEST);
  run(
    `${PACKAGE}/test failed under vitest`,
    [
      join(ROOT, "node_modules", ".bin", "vitest"),
      "run",
      "--root",
      app,
      "--globals",
    ],
    app,
  );

  write(join(app, "src", "consumer.ts"), CONSUMER);
  const resolutions = ["bundler", "nodenext"];
  resolutions.forEach((resolution) => {
    const config = join(app, `tsconfig.${resolution}.json`);
    write(config, tsconfig(resolution));
    run(
      `the consumer does not type-check against the installed package (moduleResolution ${resolution})`,
      [join(ROOT, "node_modules", ".bin", "tsc"), "--project", config],
      app,
    );
  });
  console.info(
    `OK    consumer: installed ${PACKAGE}, ${imported} runtime entry points load, /test runs under vitest, strict consumer type-checks (${resolutions.join(", ")})`,
  );
} catch (error) {
  failure = error instanceof Error ? error : new Error(String(error));
} finally {
  rmSync(work, { force: true, recursive: true });
}
if (failure !== undefined) {
  console.error(`FAIL ${failure.message}`);
  process.exitCode = 1;
}
