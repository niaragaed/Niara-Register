/**
 * The container's main process (Dockerfile):
 *
 * - CMD is in exec form and runs Node directly, with neither npm nor a shell in
 *   front: both swallow SIGTERM;
 * - FROM pins an exact Node version by digest, inside package.json "engines"
 *   (README, "Node version");
 * - the image holds every file index.ts loads (import graph and vendored
 *   files), and no other source file;
 * - the exact CMD argv, run on fixtures/container-main, gets SIGTERM, runs
 *   the shutdown steps once and exits 0. Windows has no SIGTERM: skipped there
 *   with an explicit line; run it on Linux (WSL).
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

/** Dockerfile instructions, comments dropped and continuation lines joined. */
function instructions(): { name: string; args: string }[] {
  return readFileSync(join(root, "Dockerfile"), "utf8")
    .replace(/^\s*#.*$/gm, "")
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => ({ name: l.split(/\s+/)[0].toUpperCase(), args: l.replace(/^\S+\s+/, "") }));
}

/** The argv of an exec-form CMD, or null for the shell form. */
function execForm(args: string): string[] | null {
  try {
    const v: unknown = JSON.parse(args);
    return Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === "string") ? v : null;
  } catch {
    return null;
  }
}

/** True if x.y.z is in an "engines" range made of `^x.y.z` and `>=x.y.z` alternatives; anything else throws. */
function satisfies(version: string, range: string): boolean {
  const parts = (v: string) => v.split(".").map(Number);
  const atLeast = (v: number[], min: number[]) => {
    const i = v.findIndex((n, k) => n !== min[k]);
    return i === -1 || v[i] > min[i];
  };
  const v = parts(version);
  return range
    .split("||")
    .map((alternative) => {
      const m = /^(\^|>=)(\d+\.\d+\.\d+)$/.exec(alternative.trim());
      if (!m) throw new Error(`unsupported engines range: "${range}"`);
      const min = parts(m[2]);
      return atLeast(v, min) && (m[1] === ">=" || v[0] === min[0]);
    })
    .some(Boolean);
}

/** Why a FROM line breaks the Node version policy, or null if it follows it. */
function fromProblem(from: string, engines: string): string | null {
  const m = /^node:(\d+\.\d+\.\d+)-bookworm-slim@sha256:[0-9a-f]{64}$/.exec(from);
  if (!m) return `not node:<x.y.z>-bookworm-slim@sha256:<64 hex>: ${from}`;
  return satisfies(m[1], engines) ? null : `Node ${m[1]} is outside engines "${engines}"`;
}

function checkNodePolicy(froms: string[]): void {
  const { engines } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { engines?: { node?: string } };
  const range = engines?.node ?? "";
  check(range === "^22.20.0 || >=24.5.0", `package.json engines.node is the Exchange engine's (${range || "missing"})`);
  const problem = froms.length === 1 ? fromProblem(froms[0], range) : `${froms.length} FROM lines`;
  check(problem === null, `FROM pins an exact version and digest inside engines (${problem ?? froms[0]})`);

  // The checker on lines it must refuse, and on ones it must accept.
  const digest = `@sha256:${"a".repeat(64)}`;
  const policy = "^22.20.0 || >=24.5.0";
  const refused: [string, string][] = [
    ["floating major", `node:22-bookworm-slim${digest}`],
    ["floating minor", `node:22.24-bookworm-slim${digest}`],
    ["floating alias", `node:lts-bookworm-slim${digest}`],
    ["no tag", `node${digest}`],
    ["no digest", "node:22.24.0-bookworm-slim"],
    ["short digest", "node:22.24.0-bookworm-slim@sha256:abc123"],
    ["another variant", `node:22.24.0-alpine${digest}`],
    ["older than engines", `node:22.19.0-bookworm-slim${digest}`],
    ["odd major between the ranges", `node:23.11.0-bookworm-slim${digest}`],
    ["24 before 24.5.0", `node:24.4.1-bookworm-slim${digest}`],
  ];
  for (const [what, line] of refused) check(fromProblem(line, policy) !== null, `refused: ${what}`);
  for (const version of ["22.20.0", "22.24.0", "24.5.0", "26.0.0"]) {
    check(fromProblem(`node:${version}-bookworm-slim${digest}`, policy) === null, `accepted: ${version}`);
  }
  let threw = false;
  try {
    satisfies("22.24.0", "~22.20.0");
  } catch {
    threw = true;
  }
  check(threw, "a range form the checker does not know throws instead of passing");
}

async function sigterm(argv: string[]): Promise<void> {
  const child = spawn(argv[0], argv.slice(1), { cwd: join(root, "test/fixtures/container-main"), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let signals = 0;
  const onData = (chunk: Buffer) => {
    output += chunk.toString();
    // First SIGTERM once the handler is installed, second one while the steps run.
    if ((signals === 0 && output.includes("[fixture] ready")) || (signals === 1 && output.includes("shutting down"))) {
      signals++;
      child.kill("SIGTERM");
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const kill = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(kill);
  console.log(output.trimEnd().replace(/^/gm, "     | "));
  check(output.includes("[indexer] shutting down (SIGTERM)"), "SIGTERM reached the handler");
  check(output.includes("[fixture] slow step ran 1 time(s)"), "the steps ran, once, and were waited for");
  check(output.includes("SIGTERM ignored"), "the second SIGTERM was ignored");
  check(/failing step failed: fixture failure/.test(output), "the failing step was logged and did not stop the shutdown");
  check(code === 0 && signal === null, `exit code 0 (code ${code}, signal ${signal})`);
}

async function main() {
  const dockerfile = instructions();

  // ── CMD ──────────────────────────────────────────────────────────────────────────
  const cmds = dockerfile.filter((i) => i.name === "CMD");
  const argv = cmds.length === 1 ? execForm(cmds[0].args) : null;
  check(argv !== null, `one CMD, in exec form (${cmds.map((c) => c.args).join(" / ")})`);
  check(!dockerfile.some((i) => i.name === "ENTRYPOINT"), "no ENTRYPOINT in front of it");
  const wrappers = (argv ?? []).filter((a) => /^(npm|npx|sh|bash|dash)$/.test(basename(a)));
  check(argv !== null && wrappers.length === 0 && argv[0] === "node", `Node is the main process, no npm and no shell (${argv?.join(" ")})`);

  // ── Node version ─────────────────────────────────────────────────────────────────
  checkNodePolicy(dockerfile.filter((i) => i.name === "FROM").map((i) => i.args));

  // ── files in the image ────────────────────────────────────────────────────────────
  const { metafile } = await build({
    entryPoints: [join(root, "index.ts")],
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    packages: "external",
    logLevel: "silent",
  });
  const loaded = Object.keys(metafile.inputs).sort();
  const sources = readdirSync(root).filter((f) => f.endsWith(".ts")).sort();
  const copies = dockerfile.filter((i) => i.name === "COPY").flatMap((i) => i.args.split(/\s+/).filter((a) => !a.startsWith("--")).slice(0, -1));
  const copied = new Set(copies.flatMap((c) => (c === "*.ts" ? sources : [c])));
  const missing = loaded.filter((f) => !copied.has(f));
  const extra = [...copied].filter((f) => f.endsWith(".ts") && !loaded.includes(f));
  check(missing.length === 0, `every module index.ts loads is copied (${loaded.length}; missing: ${missing.join(", ") || "none"})`);
  check(extra.length === 0, `no other source file is copied (extra: ${extra.join(", ") || "none"})`);
  check(copied.has("vendor/niara-wallet"), "the vendored Wallet files (wallet-idl.ts reads them) are copied");
  check(["package.json", "package-lock.json", "tsconfig.json"].every((f) => copied.has(f)), "package.json, package-lock.json and tsconfig.json are copied");
  check([...copied].every((f) => existsSync(join(root, f))), "every copied path exists");

  // ── SIGTERM ───────────────────────────────────────────────────────────────────────
  if (process.platform === "win32") {
    console.log("SKIPPED (win32) SIGTERM process test: Windows has no SIGTERM. Run it on Linux: npx tsx test/container.test.ts");
  } else if (argv) {
    await sigterm(argv);
  }

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

void main();
