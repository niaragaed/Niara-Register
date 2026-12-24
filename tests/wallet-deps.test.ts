/**
 * The packages behind WalletConnect that package.json "overrides" moves past
 * the versions they pin, loaded for real and exercised, offline:
 *   - @reown/appkit-wallet pins zod 3.22.4 and gets zod 4. Its frame schemas
 *     run over tests/fixtures/reown-frame-events.json, whose verdicts and
 *     output were recorded with zod 3.22.4, and W3mFrame delivers a message.
 *   - @coinbase/cdp-sdk 1.65 uses zod 4 itself: its policy schemas load and
 *     validate.
 *   - @walletconnect/core and universal-provider get es-toolkit 1.54 for
 *     isEqual and merge, and the provider the site imports loads.
 * Run: npm test
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type SafeParse = (value: unknown) => { success: boolean; data?: unknown };
type FrameSchemas = Record<"appEvent" | "frameEvent", { safeParse: SafeParse }>;
type FrameCase = { side: keyof FrameSchemas; event: unknown; accepted: boolean; data?: unknown };

/** The root of a package, as seen by the package at `from`. */
function packageRoot(from: string, name: string): string {
  const paths = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
  for (const dir of paths) {
    try {
      readFileSync(join(dir, name, "package.json"));
      return join(dir, name);
    } catch {}
  }
  throw new Error(`${name} not found from ${from}`);
}
const version = (root: string) => (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const load = (...path: string[]) => import(pathToFileURL(join(...path)).href);

function atLeast(root: string, min: string) {
  const [a, b] = [version(root), min].map((v) => v.split(".").map(Number));
  const i = a.findIndex((n, k) => n !== b[k]);
  assert.ok(i === -1 || a[i] > b[i], `${root}: ${version(root)} is older than ${min}`);
}

async function main() {
  const provider = packageRoot(join(__dirname, ".."), "@walletconnect/ethereum-provider");
  const appkit = packageRoot(provider, "@reown/appkit");
  const wallet = packageRoot(appkit, "@reown/appkit-wallet");
  const baseAccount = packageRoot(packageRoot(appkit, "@reown/appkit-utils"), "@base-org/account");
  const cdp = packageRoot(baseAccount, "@coinbase/cdp-sdk");

  // ── every copy these packages resolve is a fixed one ────────────────────────
  for (const root of [wallet, cdp]) atLeast(packageRoot(root, "zod"), "4.6.6");
  atLeast(packageRoot(appkit, "semver"), "7.8.6");
  for (const from of [provider, appkit]) {
    const universal = packageRoot(from, "@walletconnect/universal-provider");
    const core = packageRoot(packageRoot(universal, "@walletconnect/sign-client"), "@walletconnect/core");
    for (const root of [universal, core]) {
      const toolkit = packageRoot(root, "es-toolkit");
      atLeast(toolkit, "1.53.1");
      // The two functions they import from es-toolkit/compat.
      const { isEqual, merge } = createRequire(join(root, "package.json"))("es-toolkit/compat");
      assert.equal(isEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
      assert.equal(isEqual({ a: [1] }, { a: [2] }), false);
      assert.deepEqual(merge({ eip155: { chains: ["1"] } }, { eip155: { methods: ["m"] } }), { eip155: { chains: ["1"], methods: ["m"] } });
    }
  }

  // ── @reown/appkit-wallet: same verdicts and output as with zod 3 ─────────────
  const { W3mFrameSchema: schemas } = (await load(wallet, "dist/esm/src/W3mFrameSchema.js")) as { W3mFrameSchema: FrameSchemas };
  const cases = JSON.parse(readFileSync(join(__dirname, "fixtures/reown-frame-events.json"), "utf8")) as FrameCase[];
  assert.ok(cases.some((c) => c.accepted) && cases.some((c) => !c.accepted));
  for (const c of cases) {
    const result = schemas[c.side].safeParse(c.event);
    assert.equal(result.success, c.accepted, JSON.stringify(c.event));
    if (c.accepted) assert.deepEqual(result.data, c.data ?? c.event, JSON.stringify(c.event));
  }

  // Known difference: zod 4 wants a z.any() key to be present, zod 3 did not.
  // All three are RPC messages of Reown's embedded email/social wallet.
  const missingAny: [keyof FrameSchemas, object][] = [
    ["appEvent", { type: "@w3m-app/RPC_REQUEST", payload: { method: "wallet_getAssets" } }],
    ["appEvent", { type: "@w3m-app/RPC_REQUEST", payload: { method: "wallet_revokePermissions" } }],
    ["frameEvent", { type: "@w3m-frame/RPC_REQUEST_SUCCESS" }],
  ];
  for (const [side, event] of missingAny) assert.equal(schemas[side].safeParse(event).success, false, JSON.stringify(event));
  assert.equal(schemas.frameEvent.safeParse({ type: "@w3m-frame/RPC_REQUEST_SUCCESS", payload: undefined }).success, true);

  // That wallet cannot start here: the provider opens @reown/appkit/core, whose
  // client has no auth provider. If this fails, review the difference above.
  assert.match(readFileSync(join(provider, "dist/index.js"), "utf8"), /import\("@reown\/appkit\/core"\)/);
  assert.doesNotMatch(readFileSync(join(provider, "dist/index.js"), "utf8"), /import\("@reown\/appkit"\)/);
  assert.match(readFileSync(join(appkit, "dist/esm/exports/core.js"), "utf8"), /client\/appkit-core\.js/);
  for (const file of ["appkit-core.js", "appkit-base-client.js"]) {
    assert.doesNotMatch(readFileSync(join(appkit, "dist/esm/src/client", file), "utf8"), /W3mFrameProvider|createAuthProvider\(/, file);
  }

  // W3mFrame itself, on a bare window: a valid message is delivered, a malformed one is not.
  const window = new EventTarget();
  Object.assign(globalThis, { window });
  const { W3mFrame } = await load(wallet, "dist/esm/src/W3mFrame.js");
  const received: unknown[] = [];
  new W3mFrame({ projectId: "test" }).events.onFrameEvent((e: unknown) => received.push(e));
  const warn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => void warnings.push(args);
  for (const payload of [{ token: "t" }, { token: 1 }]) {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "@w3m-frame/SESSION_UPDATE", payload } }));
  }
  console.warn = warn;
  delete (globalThis as { window?: unknown }).window;
  assert.deepEqual(received, [{ type: "@w3m-frame/SESSION_UPDATE", payload: { token: "t" } }]);
  assert.ok(warnings.length === 1 && typeof warnings[0][1] === "string", "the malformed message is logged with zod's text");

  // ── @coinbase/cdp-sdk ───────────────────────────────────────────────────────
  const { CreatePolicyBodySchema } = (await load(cdp, "_esm/index.js")) as { CreatePolicyBodySchema: { safeParse: SafeParse } };
  const address = `0x${"ab".repeat(20)}`;
  const policy = (criterion: object) => ({
    scope: "account",
    description: "Test policy",
    rules: [{ action: "accept", operation: "signEvmTransaction", criteria: [criterion] }],
  });
  const good = policy({ type: "evmAddress", addresses: [address], operator: "in" });
  const parsed = CreatePolicyBodySchema.safeParse(good);
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data, good);
  assert.equal(CreatePolicyBodySchema.safeParse(policy({ type: "ethValue", ethValue: "1000", operator: "<=" })).success, true);
  for (const bad of [
    policy({ type: "evmAddress", addresses: ["0x12"], operator: "in" }),
    policy({ type: "ethValue", ethValue: "1.5", operator: "<=" }),
    policy({ type: "nope" }),
    { ...good, scope: "nope" },
    { ...good, rules: [] },
    { ...good, rules: Array(101).fill(good.rules[0]) },
  ]) {
    assert.equal(CreatePolicyBodySchema.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 120));
  }

  // ── the provider the site imports ───────────────────────────────────────────
  const { EthereumProvider } = await import("@walletconnect/ethereum-provider");
  assert.equal(typeof EthereumProvider.init, "function");

  console.log(`ok - wallet dependencies (${cases.length} frame events)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
