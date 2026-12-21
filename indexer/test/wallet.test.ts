/**
 * Niara Wallet source, hermetic: vendored files checked by hash and source
 * commit, synthetic transactions built from the vendored IDL with Anchor's own
 * coder (scripts/build-wallet-fixtures.mjs), a mocked RPC and an in-memory
 * database. Nothing here reads another repository or the network.
 *
 * - vendored IDL, binary list and Nia-Orb icons: sha256 and git blob ids of the manifest, its commit and program;
 * - every instruction, event and account discriminator recomputed from its name;
 * - decoding: every fixture (17 owner actions, 2 proposals, agent and charge paths, config,
 *   several instructions and a CPI, forged events, failed, unknown, truncated logs);
 * - the program guard: known / unknown / unreadable, the 45-byte header recheck, an upgrade, budget errors;
 * - the source: per-tick cap and slot boundary, kept backlog, `until`, failed signatures skipped,
 *   idempotency, restart after a failed cursor write, pause and resume by the guard, mint metadata;
 * - the category of every kind, renewals, by_agent (the Nia-Orb on both sides is drawn from it: tests/wallet-ledger.test.ts);
 * - CU: an idle tick, a header recheck, the guard's day, a spent budget;
 * - configuration and the database writes.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { BudgetPausedError, createCuMeter, CU_COST, isBudgetPaused, meteredJsonRpc } from "../cu-budget";
import { COST_MODEL, WALLET_GUARD_CU_PER_DAY } from "../cu-plan";
import type { JsonRpc } from "../exchange-rpc";
import type { SignatureInfo } from "../solana-cursor";
import { classifyTransaction, isRenewal, TESTNET_NETWORKS, WALLET_CATEGORIES, type AgentLimits, type WalletRecordRow } from "../wallet-classify";
import { loadWalletConfig, WALLET_DEPLOYMENTS, type WalletSourceConfig } from "../wallet-config";
import { createWalletDb, walletTableError, type WalletDb } from "../wallet-db";
import { createWalletDecoder, type RawWalletTransaction } from "../wallet-decode";
import { createProgramGuard, parseProgramDataHeader, PROGRAM_DATA_HEADER, trimPadding, UPGRADEABLE_LOADER, vendoredBinaries, type ProgramGuard } from "../wallet-guard";
import { anchorDiscriminator, readManifest, readVendored, sha256Hex, walletIdl } from "../wallet-idl";
import { createWalletSolanaSource, decodeMetaplexSymbol } from "../wallet-solana";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}
async function rejects(p: Promise<unknown>, match: (e: unknown) => boolean, d: string) {
  try {
    await p;
    check(false, `${d} (did not throw)`);
  } catch (e) {
    check(match(e), `${d}${match(e) ? "" : ` (threw ${(e as Error).message})`}`);
  }
}
function throws(fn: () => unknown, re: RegExp, d: string) {
  try {
    fn();
    check(false, `${d} (did not throw)`);
  } catch (e) {
    check(re.test((e as Error).message), `${d}${re.test((e as Error).message) ? "" : ` (threw ${(e as Error).message})`}`);
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures", "wallet");
type Case = { name: string; description: string; tx: RawWalletTransaction; expect: unknown[] };
const txFixtures = JSON.parse(readFileSync(join(FIXTURES, "transactions.json"), "utf8")) as { idl: { commit: string; sha256: string }; program: string; cases: Case[] };
const caseOf = (name: string) => {
  const c = txFixtures.cases.find((x) => x.name === name);
  if (!c) throw new Error(`fixture ${name} missing`);
  return c;
};
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
function recordingLog() {
  const lines: { level: string; m: string }[] = [];
  return { lines, info: (m: string) => lines.push({ level: "info", m }), warn: (m: string) => lines.push({ level: "warn", m }), error: (m: string) => lines.push({ level: "error", m }) };
}

(async () => {
  // ── vendored files ───────────────────────────────────────────────────────
  const manifest = readManifest();
  check(manifest.commit === "b132c8d9f4721e0d6d7cf0c52567df11cc9ecb09", "vendored from niara-wallet main b132c8d");
  check(manifest.program === "62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA" && manifest.network === "solana-devnet", "manifest names the devnet program 62hYjo…XYSA");
  check(manifest.files.length === 4, "manifest lists the IDL, the binary list and the two Nia-Orb icons");
  const repoRoot = join(HERE, "..", "..");
  for (const f of manifest.files) {
    const bytes = readFileSync(join(repoRoot, f.path));
    const blob = createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest("hex");
    check(sha256Hex(bytes) === f.sha256, `${f.path}: sha256 ${f.sha256.slice(0, 12)}…`);
    check(blob === f.gitBlob, `${f.path}: git blob ${f.gitBlob.slice(0, 12)}… (= ${f.source} at ${manifest.commit.slice(0, 7)})`);
  }
  const idlEntry = manifest.files.find((f) => f.source === "client/idl/niara_wallet.json")!;
  check(txFixtures.idl.sha256 === idlEntry.sha256 && txFixtures.idl.commit === manifest.commit, "transaction fixtures were built from this IDL and commit");
  {
    const tampered = { ...manifest, files: manifest.files.map((f) => (f.source === "client/idl/niara_wallet.json" ? { ...f, sha256: "00".repeat(32) } : f)) };
    throws(() => readVendored("niara_wallet.json", tampered), /sha256/i, "a vendored file whose hash differs from the manifest is refused");
  }
  const binaries = vendoredBinaries();
  check(
    binaries.some((b) => b.id === "w7j-2026-12-16" && b.sha256 === "e74be95ab834bcfe9422a38f624198b1bac13480ddd272e081e5c2d97e3345ee"),
    "binary list holds the deployed w7j-2026-12-16 (trimmed sha256 e74be95a…)",
  );

  // ── discriminators ───────────────────────────────────────────────────────
  const idl = walletIdl();
  check(idl.address === manifest.program, "IDL address = manifest program");
  const discOk = (d: number[], pre: string) => Buffer.from(d).equals(anchorDiscriminator(pre));
  check(idl.instructions.every((i) => discOk(i.discriminator, `global:${i.name}`)), `${idl.instructions.length} instruction discriminators = sha256("global:<name>")[0..8]`);
  check((idl.events ?? []).every((e) => discOk(e.discriminator, `event:${e.name}`)), `${(idl.events ?? []).length} event discriminators = sha256("event:<Name>")[0..8]`);
  check(idl.accounts.every((a) => discOk(a.discriminator, `account:${a.name}`)), `${idl.accounts.length} account discriminators = sha256("account:<Name>")[0..8]`);
  check((idl.events ?? []).some((e) => e.name === "AgentProposalExecuted"), "IDL has AgentProposalExecuted");

  // ── decoding ─────────────────────────────────────────────────────────────
  const decoder = createWalletDecoder();
  for (const c of txFixtures.cases) {
    const r = decoder.decodeTransaction(c.tx);
    const got = r.invocations.map((v) => ({ ixIndex: v.ixIndex, innerIndex: v.innerIndex, instruction: v.instruction, args: v.args, events: v.events }));
    check(isDeepStrictEqual(got, c.expect), `decode ${c.name}: ${c.description}`);
  }
  check(decoder.decodeTransaction(caseOf("truncated_logs").tx).logsTruncated, "truncated logs are flagged");
  check(decoder.decodeTransaction(caseOf("failed").tx).invocations.length === 0, "a failed transaction has no invocation");
  {
    const u = decoder.decodeTransaction(caseOf("unknown_instruction").tx).invocations[0];
    check(u.instruction === null && /^[0-9a-f]{16}$/.test(u.discriminator ?? "") && !!u.decodeError, "an unknown discriminator is kept with its hex and the reason");
  }
  {
    // The stack height is decoder-internal: no decoded invocation carries it.
    const withHeight = txFixtures.cases.filter((c) => c.tx.meta?.innerInstructions?.some((g) => g.instructions.some((x) => typeof x.stackHeight === "number")));
    check(withHeight.length > 0, `${withHeight.length} fixtures have inner instructions with a stack height`);
    check(
      txFixtures.cases.every((c) => decoder.decodeTransaction(c.tx).invocations.every((v) => !("stackHeight" in v))),
      `no decoded invocation has a stackHeight key (${txFixtures.cases.length} fixtures)`,
    );
    // Nested CPIs: instruction 2 is another program whose inner program call (height 2) emits an event at height 3.
    const nested = decoder.decodeTransaction(caseOf("multi_and_cpi").tx);
    const at = (r: typeof nested, ix: number, inner: number) => r.invocations.find((v) => v.ixIndex === ix && v.innerIndex === inner);
    check(at(nested, 1, -1)?.events.length === 1 && at(nested, 2, 0)?.events.length === 1, "nested CPIs: each event belongs to the invocation one level up (1/-1 and 2/0 hold one each)");
    check(nested.invocations.every((v) => !("stackHeight" in v)), "nested CPIs: no stackHeight key");
    // Same height as the invocation: it is not one level up, so the event has no owner (instruction 2 is not the program's).
    const sameLevel = clone(caseOf("multi_and_cpi").tx);
    for (const g of sameLevel.meta!.innerInstructions ?? []) if (g.index === 2) g.instructions.forEach((x) => (x.stackHeight = 2));
    const sameR = decoder.decodeTransaction(sameLevel);
    check(at(sameR, 2, 0)?.events.length === 0 && at(sameR, 1, -1)?.events.length === 1, "owner attribution reads the stack height: an event at the invocation's own height is not attributed to it");
    // Missing stackHeight (older RPC responses): the nearest earlier invocation of the instruction owns the event.
    const noHeight = clone(caseOf("multi_and_cpi").tx);
    for (const g of noHeight.meta!.innerInstructions ?? []) for (const x of g.instructions) delete x.stackHeight;
    const noR = decoder.decodeTransaction(noHeight);
    check(at(noR, 2, 0)?.events.length === 1 && at(noR, 1, -1)?.events.length === 1, "a missing stackHeight: the event goes to the nearest earlier invocation of its instruction");
    check(noR.invocations.every((v) => !("stackHeight" in v)), "a missing stackHeight: no stackHeight key either");
    const nullHeight = clone(caseOf("multi_and_cpi").tx);
    for (const g of nullHeight.meta!.innerInstructions ?? []) for (const x of g.instructions) x.stackHeight = null;
    check(isDeepStrictEqual(decoder.decodeTransaction(nullHeight), noR), "a null stackHeight decodes like a missing one");
  }
  {
    // One more frame of the program in the log than invocations: events dropped and flagged, not a crash.
    const tx = clone(caseOf("create_wallet").tx);
    tx.meta!.logMessages = [...(tx.meta!.logMessages ?? []), `Program ${txFixtures.program} invoke [1]`, `Program ${txFixtures.program} success`];
    const r = decoder.decodeTransaction(tx);
    check(r.logEventsDropped && r.invocations.length === 1 && r.invocations[0].events.length === 0, "misaligned log frames: the instruction is kept, its log events are dropped and flagged");
  }

  // ── program guard ────────────────────────────────────────────────────────
  const PROGRAM = manifest.program;
  const PROGRAM_DATA = new PublicKey(Buffer.alloc(32, 7)).toBase58();
  const AUTHORITY = Buffer.alloc(32, 9);
  const elfA = Buffer.concat([Buffer.from("\x7fELF"), Buffer.alloc(200, 1)]);
  const elfB = Buffer.concat([Buffer.from("\x7fELF"), Buffer.alloc(180, 2)]);
  const testBinaries = [{ id: "test-a", sha256: sha256Hex(elfA), size: elfA.length, instructions: [] }];
  const programAccount = () => ({
    owner: UPGRADEABLE_LOADER,
    executable: true,
    data: [Buffer.concat([Buffer.from([2, 0, 0, 0]), new PublicKey(PROGRAM_DATA).toBuffer()]).toString("base64"), "base64"] as [string, string],
  });
  const programData = (slot: number, elf: Buffer, padding = 0) => {
    const h = Buffer.alloc(PROGRAM_DATA_HEADER);
    h.writeUInt32LE(3, 0);
    h.writeBigUInt64LE(BigInt(slot), 4);
    h[12] = 1;
    AUTHORITY.copy(h, 13);
    return Buffer.concat([h, elf, Buffer.alloc(padding)]);
  };
  check(trimPadding(new Uint8Array([1, 2, 0, 3, 0, 0])).length === 4, "trimPadding drops trailing zeros only");
  check(parseProgramDataHeader(programData(42, elfA)).slot === 42, "ProgramData header: slot");

  function chainRpc() {
    const state = { slot: 1000, elf: elfA, padding: 64, fail: null as Error | null, programMissing: false, owner: UPGRADEABLE_LOADER };
    const calls: { method: string; params: unknown[] }[] = [];
    const rpc: JsonRpc = async <T,>(method: string, params: unknown[]): Promise<T> => {
      calls.push({ method, params });
      if (state.fail) throw state.fail;
      if (method !== "getAccountInfo") throw new Error(`unexpected ${method}`);
      const [address, opts] = params as [string, { dataSlice?: { offset: number; length: number } }];
      if (address === PROGRAM) return { value: state.programMissing ? null : { ...programAccount(), owner: state.owner } } as T;
      if (address === PROGRAM_DATA) {
        let data = programData(state.slot, state.elf, state.padding);
        if (opts.dataSlice) data = data.subarray(opts.dataSlice.offset, opts.dataSlice.offset + opts.dataSlice.length);
        return { value: { owner: UPGRADEABLE_LOADER, executable: false, data: [data.toString("base64"), "base64"] } } as T;
      }
      return { value: null } as T;
    };
    return { state, calls, rpc };
  }
  {
    let now = 1_000_000;
    const chain = chainRpc();
    const log = recordingLog();
    const guard = createProgramGuard({ network: "solana-devnet", programId: PROGRAM, rpc: chain.rpc, binaries: testBinaries, intervalMs: 600_000, now: () => now, log });
    check(guard.state.status === "unchecked" && !guard.open, "guard starts unchecked and closed");
    await guard.check();
    check(guard.state.status === "known" && guard.state.binary === "test-a" && guard.open, "known binary (zero padding trimmed): open");
    check(chain.calls.length === 2 && guard.state.deployedSlot === 1000 && guard.state.programData === PROGRAM_DATA, "full check: program + ProgramData (2 × getAccountInfo)");
    await guard.maybeRecheck();
    check(chain.calls.length === 2, "within the interval: no request");
    now += 600_000;
    await guard.maybeRecheck();
    const slice = (chain.calls[2]?.params[1] as { dataSlice?: { offset: number; length: number } })?.dataSlice;
    check(chain.calls.length === 3 && slice?.offset === 0 && slice.length === 45 && guard.open, "after the interval: one 45-byte header read, still known");
    // Upgrade to an unknown binary.
    chain.state.slot = 2000;
    chain.state.elf = elfB;
    now += 600_000;
    await guard.maybeRecheck();
    check(chain.calls.length === 6 && guard.state.status === "unknown" && !guard.open && guard.state.deployedSlot === 2000, "upgrade (header slot changed): full read, unknown binary, closed");
    check(log.lines.filter((l) => l.level === "error" && /not in the vendored list/.test(l.m)).length === 1, "one error line names the unknown binary");
    now += 600_000;
    await guard.maybeRecheck();
    check(log.lines.filter((l) => l.level === "error").length === 1 && !guard.open, "unchanged unknown binary: no new log line, still closed");
    // Unreadable.
    chain.state.fail = new Error("fetch failed");
    now += 600_000;
    await guard.maybeRecheck();
    check(guard.state.status === "unreadable" && /fetch failed/.test(guard.state.reason ?? "") && !guard.open, "RPC error: unreadable, closed, with the reason");
    // Known again.
    chain.state.fail = null;
    chain.state.slot = 3000;
    chain.state.elf = elfA;
    now += 600_000;
    await guard.maybeRecheck();
    check(guard.open && guard.state.status === "known" && log.lines.some((l) => l.level === "info" && /is known/.test(l.m)), "known binary again: open (logged)");
    // A spent budget is not a program problem.
    chain.state.fail = new BudgetPausedError("solana-devnet", "2026-12-22T00:00:00.000Z");
    now += 600_000;
    await rejects(guard.maybeRecheck(), isBudgetPaused, "a spent CU budget is rethrown, not read as an unreadable program");
    check(guard.state.status === "known", "…and the guard state is unchanged");
  }
  for (const [what, set, re] of [
    ["missing program account", (s: ReturnType<typeof chainRpc>["state"]) => (s.programMissing = true), /not found/],
    ["account not owned by the upgradeable loader", (s: ReturnType<typeof chainRpc>["state"]) => (s.owner = "11111111111111111111111111111111"), /not an upgradeable program/],
  ] as const) {
    const chain = chainRpc();
    set(chain.state);
    const guard = createProgramGuard({ network: "solana-devnet", programId: PROGRAM, rpc: chain.rpc, binaries: testBinaries, intervalMs: 600_000, log: quiet });
    await guard.check();
    check(guard.state.status === "unreadable" && re.test(guard.state.reason ?? "") && !guard.open, `${what}: unreadable, closed`);
  }
  {
    const chain = chainRpc();
    const guard = createProgramGuard({ network: "solana-devnet", programId: PROGRAM, rpc: chain.rpc, intervalMs: 600_000, log: quiet });
    await guard.check();
    check(guard.state.status === "unknown", "with the vendored list, a binary that is not w7j-2026-12-16 is unknown");
  }

  // ── the source ───────────────────────────────────────────────────────────
  type ChainTx = { signature: string; slot: number; err: unknown; tx: RawWalletTransaction | null };
  const sig = (n: number) => bs58(Buffer.alloc(64, n));
  function bs58(b: Buffer): string {
    return new PublicKey(b.subarray(0, 32)).toBase58() + new PublicKey(b.subarray(32, 64)).toBase58();
  }
  function txAt(name: string, slot: number, signature: string): ChainTx {
    const tx = clone(caseOf(name).tx);
    tx.slot = slot;
    tx.transaction.signatures[0] = signature;
    return { signature, slot, err: tx.meta?.err ?? null, tx };
  }
  const MINT = "MXBVhB1fHowXssUW8zoorqp6dM3bQvDwQqN7Tnjnd8v";
  const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  function metaplexData(symbol: string): Buffer {
    const name = Buffer.from("Niara Test USDC".padEnd(32, "\0"));
    const sym = Buffer.from(symbol.padEnd(10, "\0"));
    const len = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    return Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1), len(name.length), name, len(sym.length), sym, Buffer.alloc(100)]);
  }
  check(decodeMetaplexSymbol(metaplexData("NTUSDC")) === "NTUSDC", "Metaplex metadata: symbol read, NUL padding removed");

  function sourceRpc(chain: ChainTx[]) {
    const calls: { method: string; params: unknown[] }[] = [];
    const rpc: JsonRpc = async <T,>(method: string, params: unknown[]): Promise<T> => {
      calls.push({ method, params });
      if (method === "getSignaturesForAddress") {
        const o = params[1] as { limit: number; before?: string; until?: string };
        // Newest first, as the RPC lists them: a later entry of the array is a later transaction.
        const newest = [...chain].reverse().sort((a, b) => b.slot - a.slot);
        let start = o.before ? newest.findIndex((s) => s.signature === o.before) + 1 : 0;
        const out: SignatureInfo[] = [];
        for (; start < newest.length && out.length < o.limit; start++) {
          if (newest[start].signature === o.until) break;
          out.push({ signature: newest[start].signature, slot: newest[start].slot, err: newest[start].err });
        }
        return out as T;
      }
      if (method === "getTransaction") return (chain.find((s) => s.signature === params[0])?.tx ?? null) as T;
      if (method === "getAccountInfo") {
        const [address, opts] = params as [string, { encoding: string }];
        if (address === MINT && opts.encoding === "jsonParsed") return { value: { owner: SPL_TOKEN, data: { parsed: { type: "mint", info: { decimals: 6 } } } } } as T;
        if (opts.encoding === "base64") return { value: { data: [metaplexData("NTUSDC").toString("base64"), "base64"] } } as T;
        return { value: null } as T;
      }
      throw new Error(`unexpected ${method}`);
    };
    return { rpc, calls, count: (m: string) => calls.filter((c) => c.method === m).length };
  }
  function memoryDb() {
    const records = new Map<string, WalletRecordRow>();
    const cursor = { slot: -1, signature: null as string | null };
    let failNextCursor = false;
    let writes = 0;
    const db: WalletDb = {
      async readCursor(_source, fallback) {
        return cursor.slot >= 0 ? cursor.slot : fallback;
      },
      async readLastSignature() {
        return cursor.signature;
      },
      async saveCursor(_source, slot, signature) {
        if (failNextCursor) {
          failNextCursor = false;
          throw new Error("database unreachable");
        }
        cursor.slot = slot;
        cursor.signature = signature ?? null;
      },
      async saveRecords(rows) {
        for (const r of rows) {
          writes++;
          const key = `${r.network}|${r.signature}|${r.ix_index}|${r.inner_index}`;
          if (!records.has(key)) records.set(key, clone(r)); // insert-or-ignore
        }
      },
      async previousAgentLimits(network, wallet, agent) {
        const hit = [...records.values()].filter((r) => r.network === network && r.wallet === wallet && r.agent === agent && r.details.limits).sort((a, b) => b.slot - a.slot)[0];
        return (hit?.details.limits as unknown as AgentLimits) ?? null;
      },
    };
    return { db, records, cursor, failCursorOnce: () => (failNextCursor = true), writes: () => writes };
  }
  function openGuard(): ProgramGuard & { opened: boolean } {
    const g = {
      opened: true,
      async check() {
        return g.state;
      },
      async maybeRecheck() {
        return g.state;
      },
      get state() {
        return { status: g.opened ? "known" : "unknown", binary: g.opened ? "w7j-2026-12-16" : null, sha256: null, size: null, deployedSlot: null, programData: null, checkedAt: null, reason: g.opened ? null : "binary not in the vendored list" } as ProgramGuard["state"];
      },
      get open() {
        return g.opened;
      },
    };
    return g;
  }
  const [cfg] = loadWalletConfig({ SOLANA_RPC_URL: "https://solana-devnet.g.alchemy.com/v2/test", WALLET_SOLANA_MAX_TX_PER_TICK: "2" }) as WalletSourceConfig[];
  const makeSource = (rpc: JsonRpc, db: WalletDb, guard: ProgramGuard, log: { info(m: string): void; warn(m: string): void; error(m: string): void } = quiet, over: Partial<WalletSourceConfig> = {}) =>
    createWalletSolanaSource({ cfg: { ...cfg, ...over }, rpc, db, guard, backoff: { attempts: 1, baseMs: 1, capMs: 1 }, sleep: async () => {}, log });

  const recordsIn = async (c: ChainTx[]) =>
    (await Promise.all(c.filter((s) => !s.err).map((s) => classifyTransaction(decoder.decodeTransaction(s.tx!), { network: "solana-devnet", previousLimits: async () => null }, PROGRAM)))).flat().length;

  {
    const chain: ChainTx[] = [
      txAt("create_wallet", 100, sig(1)),
      txAt("execute_transfer_token", 100, sig(2)),
      { signature: sig(3), slot: 101, err: { InstructionError: [0, "Custom"] }, tx: null },
      txAt("agent_pay_charge", 102, sig(4)),
      txAt("multi_and_cpi", 103, sig(5)),
    ];
    const r = sourceRpc(chain);
    const m = memoryDb();
    const src = makeSource(r.rpc, m.db, openGuard());
    await src.start();
    const t1 = await src.cycle();
    check(r.count("getSignaturesForAddress") === 1 && r.count("getTransaction") === 2, "tick 1: one listing, two getTransaction (the cap)");
    check(t1.transactions === 2 && t1.pending === 3 && m.cursor.slot === 100 && m.cursor.signature === sig(2), "tick 1: slot 100 done, cursor = slot 100 + its last signature, 3 kept in the backlog");
    const first = r.calls.find((c) => c.method === "getSignaturesForAddress")!.params[1] as { until?: string; commitment?: string; limit?: number };
    check(first.until === undefined && first.commitment === "finalized" && first.limit === 1000, "first listing: no `until` yet, finalized, limit 1000");
    const t2 = await src.cycle();
    check(r.count("getSignaturesForAddress") === 1, "tick 2: the backlog is used, nothing listed again");
    check(!r.calls.some((c) => c.method === "getTransaction" && c.params[0] === sig(3)), "a failed signature is skipped without getTransaction");
    check(t2.transactions === 3 && t2.pending === 0 && m.cursor.slot === 103, "tick 2: the failed slot and the two others done, cursor 103");
    check(m.records.size === (await recordsIn(chain)), `every invocation of every successful transaction recorded (${m.records.size})`);
    check(![...m.records.values()].some((x) => x.signature === sig(3)), "nothing recorded for the failed transaction");
    check([...m.records.values()].every((x) => x.testnet && x.program_id === PROGRAM), "every devnet record is TESTNET and carries the program id");
    const before = r.calls.length;
    const t3 = await src.cycle();
    const idle = r.calls.slice(before);
    check(idle.length === 1 && idle[0].method === "getSignaturesForAddress" && (idle[0].params[1] as { until?: string }).until === sig(5) && t3.transactions === 0, "idle tick: one listing with until = newest processed signature");
    // Mint metadata, once per mint.
    const charge = [...m.records.values()].find((x) => x.signature === sig(4))!;
    check(charge.decimals === 6, "agent_pay_charge: decimals from the transaction's token balances");
  }
  {
    // Three transactions of one slot with a cap of 1: the slot is finished.
    const chain = [txAt("create_wallet", 200, sig(11)), txAt("execute_transfer_sol", 200, sig(12)), txAt("execute_add_passkey", 200, sig(13)), txAt("execute_set_policy", 201, sig(14))];
    const r = sourceRpc(chain);
    const m = memoryDb();
    const src = makeSource(r.rpc, m.db, openGuard(), quiet, { maxTransactionsPerTick: 1 });
    await src.start();
    const t = await src.cycle();
    check(t.transactions === 3 && t.pending === 1 && m.cursor.slot === 200, "cap 1, three transactions in one slot: all three read so the slot cursor stays exact");
  }
  {
    // Restart after a failed cursor write; a second run of the same range writes nothing twice.
    const chain = [txAt("create_wallet", 300, sig(21)), txAt("execute_create_charge", 301, sig(22))];
    const r = sourceRpc(chain);
    const m = memoryDb();
    m.failCursorOnce();
    const src = makeSource(r.rpc, m.db, openGuard());
    await src.start();
    await rejects(src.cycle(), (e) => /database unreachable/.test((e as Error).message), "a failed cursor write fails the tick");
    const afterCrash = m.records.size;
    check(afterCrash > 0 && m.cursor.slot === -1, "records of slot 300 written, cursor not moved");
    const restarted = makeSource(r.rpc, m.db, openGuard());
    await restarted.start();
    await restarted.cycle();
    const total = await recordsIn(chain);
    check(m.records.size === total && m.cursor.slot === 301 && m.writes() > total, `after the restart: slot 300 read again, written once (${m.records.size} records, ${m.writes()} writes)`);
    // Same range again from scratch (a second replica, a re-scan).
    m.cursor.slot = -1;
    m.cursor.signature = null;
    const rescan = makeSource(r.rpc, m.db, openGuard());
    await rescan.start();
    await rescan.cycle();
    check(m.records.size === total, "a re-scan of the same range leaves the records as they were (network, signature, ix_index, inner_index)");
  }
  {
    // Mint without decimals in the transaction: jsonParsed mint, then Metaplex metadata; cached.
    const chain = [txAt("execute_create_charge", 400, sig(31)), txAt("execute_revoke_charge", 401, sig(32))];
    const r = sourceRpc(chain);
    const m = memoryDb();
    const src = makeSource(r.rpc, m.db, openGuard());
    await src.start();
    await src.cycle();
    const created = [...m.records.values()].find((x) => x.signature === sig(31))!;
    check(created.decimals === 6 && created.symbol === "NTUSDC", "charge without a token movement: decimals and symbol from the mint and its Metaplex metadata");
    check(r.count("getAccountInfo") === 2, "two 10-CU reads for a new mint, none for the second record of the same mint");
  }
  {
    // Paused by the guard, then resumed from the cursor.
    const chain = [txAt("create_wallet", 500, sig(41))];
    const r = sourceRpc(chain);
    const m = memoryDb();
    const guard = openGuard();
    guard.opened = false;
    const log = recordingLog();
    const src = makeSource(r.rpc, m.db, guard, log);
    await src.start();
    const p1 = await src.cycle();
    const p2 = await src.cycle();
    check(p1.paused && p2.paused && r.calls.length === 0 && m.records.size === 0 && m.cursor.slot === -1, "guard closed: no listing, no record, cursor kept");
    check(log.lines.filter((l) => /paused by the program guard/.test(l.m)).length === 1, "one log line for the pause");
    guard.opened = true;
    const p3 = await src.cycle();
    check(!p3.paused && m.records.size === 1 && m.cursor.slot === 500 && log.lines.some((l) => /resuming from slot/.test(l.m)), "guard open again: resumes from the cursor, nothing skipped");
  }

  // ── categories ───────────────────────────────────────────────────────────
  const expected: Record<string, [string, string[], boolean][]> = {
    create_wallet: [["wallet_created", ["account"], false]],
    execute_transfer_sol: [["transfer", ["statement"], false]],
    execute_transfer_token: [["transfer", ["statement"], false]],
    execute_approve: [["token_approval", ["account"], false]],
    execute_revoke: [["delegation_revoked", ["account"], false]],
    execute_add_passkey: [["passkey_added", ["account"], false]],
    execute_remove_passkey: [["passkey_removed", ["account"], false]],
    execute_add_agent: [["agent_added", ["agent"], false]],
    execute_update_agent_renewal: [["agent_limits_changed", ["agent"], false]],
    execute_update_agent_limits: [["agent_limits_changed", ["agent"], false]],
    execute_revoke_agent: [["agent_revoked", ["agent"], false]],
    execute_register_alias: [["alias_registered", ["account"], false]],
    execute_release_alias: [["alias_released", ["account"], false]],
    execute_set_policy: [["policy_changed", ["account"], false]],
    execute_create_charge: [["charge_created", ["charges"], false]],
    execute_revoke_charge: [["charge_revoked", ["charges"], false]],
    execute_pay_charge: [["charge_paid", ["statement", "charges"], false]],
    execute_open_charge_session: [["charge_session_opened", ["account"], false]],
    execute_approve_delegation: [["delegation_approved", ["account"], false]],
    execute_proposal_transfer: [["transfer", ["statement", "agent"], true]],
    execute_proposal_limits: [["agent_limits_changed", ["agent"], true]],
    agent_transfer: [["agent_payment", ["statement", "agent"], true]],
    agent_pay_charge: [["charge_paid", ["statement", "charges", "agent"], true]],
    pay_charge: [["charge_paid", ["statement", "charges"], false]],
    create_charge_agent: [["charge_created", ["charges", "agent"], true]],
    create_charge_session: [["charge_created", ["charges"], false]],
    revoke_charge_agent: [["charge_revoked", ["charges", "agent"], true]],
    close_charge_session: [["charge_session_closed", ["account"], false]],
    expire_delegation: [["delegation_expired", ["account"], false]],
    init_config: [["program_config", [], false]],
    update_config: [["program_config", [], false]],
    multi_and_cpi: [
      ["agent_payment", ["statement", "agent"], true],
      ["agent_payment", ["statement", "agent"], true],
    ],
    forged_events: [
      ["unknown_instruction", [], false],
      ["wallet_created", ["account"], false],
    ],
    failed: [],
    unknown_instruction: [["unknown_instruction", [], false]],
    truncated_logs: [["transfer", ["statement"], false]],
  };
  check(Object.keys(expected).length === txFixtures.cases.length, `a category expectation for each of the ${txFixtures.cases.length} fixtures`);
  for (const c of txFixtures.cases) {
    const rows = await classifyTransaction(decoder.decodeTransaction(c.tx), { network: "solana-devnet", previousLimits: async () => null }, PROGRAM);
    const got = rows.map((r) => [r.kind, r.categories, r.by_agent]);
    check(isDeepStrictEqual(got, expected[c.name]), `category ${c.name}: ${JSON.stringify(expected[c.name])}`);
    check(rows.every((r) => r.categories.every((k) => WALLET_CATEGORIES.includes(k))), `category ${c.name}: only Statement / Charges / Agent / Account`);
    // The Nia-Orb is drawn for by_agent or the agent category: every agent-signed record has both.
    check(rows.every((r) => !r.by_agent || r.categories.includes("agent")), `category ${c.name}: an agent-initiated record is in Agent`);
    check(rows.every((r) => r.amount === null || /^\d+$/.test(r.amount)), `category ${c.name}: amounts are integers in base units`);
  }
  {
    const row = (await classifyTransaction(decoder.decodeTransaction(caseOf("execute_update_agent_renewal").tx), { network: "solana-devnet", previousLimits: async () => null }, PROGRAM))[0];
    const limits = row.details.limits as unknown as AgentLimits;
    const earlier = { ...limits, expires_at: String(BigInt(limits.expires_at) - BigInt(86_400)) };
    const renewal = await classifyTransaction(decoder.decodeTransaction(caseOf("execute_update_agent_renewal").tx), { network: "solana-devnet", previousLimits: async () => earlier }, PROGRAM);
    check(renewal[0].kind === "agent_renewed" && isRenewal(earlier, limits), "same limits, later expiry than the agent's previous record: agent_renewed");
    const different = { ...earlier, recipients: [...earlier.recipients, PublicKey.default.toBase58()] };
    const changed = await classifyTransaction(decoder.decodeTransaction(caseOf("execute_update_agent_renewal").tx), { network: "solana-devnet", previousLimits: async () => different }, PROGRAM);
    check(changed[0].kind === "agent_limits_changed", "different limits: agent_limits_changed");
  }
  {
    const pay = (await classifyTransaction(decoder.decodeTransaction(caseOf("agent_pay_charge").tx), { network: "solana-devnet", previousLimits: async () => null }, PROGRAM))[0];
    check(!!pay.from_address && !!pay.to_address && !!pay.agent && pay.wallet === pay.from_address, "agent payment: paying wallet, receiving owner and the agent recorded (both sides of the Nia-Orb)");
    const mainnet = await classifyTransaction(decoder.decodeTransaction(caseOf("agent_pay_charge").tx), { network: "solana-mainnet", previousLimits: async () => null }, PROGRAM);
    check(!mainnet[0].testnet && TESTNET_NETWORKS.has("solana-devnet"), "testnet comes from the network: devnet yes, a mainnet network no");
    const keys = new Set(Object.keys(pay));
    check(!["email", "contact", "contacts", "kyc", "device", "device_name"].some((k) => keys.has(k)), "a record has no field for off-chain data (contacts, KYC, e-mail, device names)");
  }

  // ── CU ───────────────────────────────────────────────────────────────────
  {
    const meter = createCuMeter({ network: "solana-devnet", dailyBudget: 5_000_000, log: quiet });
    const r = sourceRpc([]);
    const m = memoryDb();
    const src = makeSource(meteredJsonRpc(meter, r.rpc), m.db, openGuard());
    await src.start();
    await src.cycle();
    check(meter.snapshot().used === CU_COST.getSignaturesForAddress && meter.snapshot().used === 40, "idle tick: 40 CU (one getSignaturesForAddress)");
    check(COST_MODEL.solana.tick >= 40 && COST_MODEL.solana.event >= CU_COST.getTransaction, "the Solana CU plan counts the Wallet's listing per tick and getTransaction per event");
  }
  {
    let now = 0;
    const meter = createCuMeter({ network: "solana-devnet", dailyBudget: 5_000_000, log: quiet, now: () => now });
    const chain = chainRpc();
    const guard = createProgramGuard({ network: "solana-devnet", programId: PROGRAM, rpc: meteredJsonRpc(meter, chain.rpc), binaries: testBinaries, intervalMs: 600_000, now: () => now, log: quiet });
    await guard.check();
    check(meter.snapshot().used === 20, "guard at start: 20 CU");
    // One day of rechecks: 144 intervals of 10 min, each a 45-byte header read.
    const before = chain.calls.length;
    for (let i = 0; i < 144; i++) {
      now += 600_000;
      await guard.maybeRecheck();
    }
    const reads = chain.calls.slice(before);
    const dayCu = reads.reduce((sum, c) => sum + CU_COST[c.method], 0);
    check(reads.length === 144 && reads.every((c) => (c.params[1] as { dataSlice?: unknown }).dataSlice), "a day of rechecks: 144 header reads, no full read while the program is unchanged");
    check(dayCu === WALLET_GUARD_CU_PER_DAY && WALLET_GUARD_CU_PER_DAY === 1_440 && COST_MODEL.solana.fixed === WALLET_GUARD_CU_PER_DAY, "guard: 144 × 10 CU = 1,440 CU a day, the Solana plan's fixed line");
  }
  {
    const meter = createCuMeter({ network: "solana-devnet", dailyBudget: 30, log: quiet });
    const chain = [txAt("create_wallet", 600, sig(51))];
    const r = sourceRpc(chain);
    const m = memoryDb();
    const src = makeSource(meteredJsonRpc(meter, r.rpc), m.db, openGuard());
    await src.start();
    await rejects(
      (async () => {
        await src.cycle();
        await src.cycle();
      })(),
      isBudgetPaused,
      "a spent daily budget stops the source with BudgetPausedError (the chain loop waits it out)",
    );
    check(m.cursor.slot <= 600, "…with the cursor never past what was written");
  }

  // ── configuration ────────────────────────────────────────────────────────
  {
    const [d] = loadWalletConfig({});
    check(WALLET_DEPLOYMENTS.length === 1 && d.network === "solana-devnet" && d.address === manifest.program && d.rpcVariable === "SOLANA_RPC_URL", "one deployment today: Solana devnet, the vendored program, Alchemy SOLANA_RPC_URL");
    check(d.source === "wallet-solana-devnet" && d.enabled && d.startSlot === 0 && d.signatureLimit === 1000 && d.maxTransactionsPerTick === 10 && d.guardIntervalMs === 600_000, "defaults: enabled, start slot 0, limit 1000, 10 tx a tick, guard every 10 min");
    check(!loadWalletConfig({ WALLET_SOLANA_DISABLED: "1" })[0].enabled, "WALLET_SOLANA_DISABLED=1 turns it off");
    throws(() => loadWalletConfig({ WALLET_SOLANA_SIGNATURE_LIMIT: "1001" }), /SIGNATURE_LIMIT/, "signature limit above 1000 refused");
    throws(() => loadWalletConfig({ WALLET_SOLANA_SIGNATURE_LIMIT: "0" }), /SIGNATURE_LIMIT/, "signature limit 0 refused");
    throws(() => loadWalletConfig({ WALLET_PROGRAM_CHECK_MS: "1000" }), /WALLET_PROGRAM_CHECK_MS/, "a guard interval under a minute refused");
  }

  // ── database writes ──────────────────────────────────────────────────────
  {
    const seen: { table: string; rows: unknown[]; opts: unknown }[] = [];
    let error: { code?: string; message?: string } | null = null;
    const supabase = { from: (table: string) => ({ upsert: async (rows: unknown[], opts: unknown) => (seen.push({ table, rows, opts }), { error }) }) };
    const cursors = { readCursor: async () => 0, saveCursor: async () => {}, readLastSignature: async () => null };
    const db = createWalletDb(supabase as never, cursors);
    const rows = await classifyTransaction(decoder.decodeTransaction(caseOf("create_wallet").tx), { network: "solana-devnet", previousLimits: async () => null }, PROGRAM);
    await db.saveRecords([]);
    check(seen.length === 0, "no write for no record");
    await db.saveRecords(rows);
    check(
      seen.length === 1 && seen[0].table === "wallet_records" && isDeepStrictEqual(seen[0].opts, { onConflict: "network,signature,ix_index,inner_index", ignoreDuplicates: true }),
      "insert-or-ignore on (network, signature, ix_index, inner_index)",
    );
    error = { code: "42P01", message: 'relation "wallet_records" does not exist' };
    await rejects(db.saveRecords(rows), (e) => /migration 019 \(wallet_records\) not applied/.test((e as Error).message), "missing table: says migration 019 is not applied");
    check(/wallet_records: boom/.test(walletTableError({ message: "boom" }).message), "another error keeps its message");
    const dry = createWalletDb(supabase as never, cursors, { dryRun: true });
    const n = seen.length;
    const out = console.log;
    console.log = () => {};
    await dry.saveRecords(rows);
    console.log = out;
    check(seen.length === n, "dry run writes nothing");
  }

  console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
})();
