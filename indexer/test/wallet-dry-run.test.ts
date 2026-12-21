/**
 * Wallet dry run (scripts/wallet-dry-run.ts), hermetic: a fake RPC over the
 * wallet fixtures and a fake Supabase client that records every call. Nothing
 * touches a network, a real database or another repository.
 *
 * Covered: zero writes of any kind (no insert / upsert / update / delete / rpc,
 * no table other than wallet_records), refusal of every service-role key,
 * the RPC refusal (reason code and host, never the URL), the whole history
 * over several cycles, --from-slot, the reconciliation (FORGED / ALTERED /
 * MISSING on crafted cases, and no false alarm on the database's own number,
 * date and jsonb formats), the CU stop, the closed program guard, and the
 * agent-limit lineage against the live indexer.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import type { JsonRpc } from "../exchange-rpc";
import type { SignatureInfo } from "../solana-cursor";
import type { WalletRecordRow } from "../wallet-classify";
import { loadWalletConfig } from "../wallet-config";
import type { WalletDb } from "../wallet-db";
import type { RawWalletTransaction } from "../wallet-decode";
import type { ProgramGuard } from "../wallet-guard";
import { readManifest } from "../wallet-idl";
import { createWalletSolanaSource } from "../wallet-solana";
import { DAILY_CU_CAP, EXIT, parseArgs, privilegedKeyReason, runWalletDryRun, type DryRunDeps, type ReadClient, type ReadQuery } from "../scripts/wallet-dry-run";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

const HERE = dirname(fileURLToPath(import.meta.url));
type Case = { name: string; tx: RawWalletTransaction };
const fixtures = JSON.parse(readFileSync(join(HERE, "fixtures", "wallet", "transactions.json"), "utf8")) as { program: string; cases: Case[] };
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const sig = (n: number) => {
  const b = Buffer.alloc(64, n);
  return new PublicKey(b.subarray(0, 32)).toBase58() + new PublicKey(b.subarray(32, 64)).toBase58();
};
type ChainTx = { signature: string; slot: number; err: unknown; tx: RawWalletTransaction | null };
function txAt(name: string, slot: number, signature: string): ChainTx {
  const found = fixtures.cases.find((c) => c.name === name);
  if (!found) throw new Error(`fixture ${name} missing`);
  const tx = clone(found.tx);
  tx.slot = slot;
  tx.transaction.signatures[0] = signature;
  return { signature, slot, err: tx.meta?.err ?? null, tx };
}

const MINT = "MXBVhB1fHowXssUW8zoorqp6dM3bQvDwQqN7Tnjnd8v";
const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
function chainRpc(chain: ChainTx[]) {
  const calls: { method: string; params: unknown[] }[] = [];
  const rpc: JsonRpc = async <T,>(method: string, params: unknown[]): Promise<T> => {
    calls.push({ method, params });
    if (method === "getSignaturesForAddress") {
      const o = params[1] as { limit: number; before?: string; until?: string };
      const newest = [...chain].sort((a, b) => b.slot - a.slot);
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
      return { value: null } as T;
    }
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls, count: (m: string) => calls.filter((c) => c.method === m).length };
}

function openGuard(open = true): ProgramGuard {
  const state = (open
    ? { status: "known", binary: "w7j-2026-12-16", sha256: null, size: null, deployedSlot: null, programData: null, checkedAt: null, reason: null }
    : { status: "unknown", binary: null, sha256: "ab".repeat(32), size: 1, deployedSlot: 1, programData: null, checkedAt: null, reason: "binary not in the vendored list" }) as ProgramGuard["state"];
  return { check: async () => state, maybeRecheck: async () => state, state, open } as unknown as ProgramGuard;
}

type StoredRow = Record<string, unknown>;
const asStored = (rows: WalletRecordRow[]): StoredRow[] => rows.map((r, i) => ({ ...clone(r), id: i + 1, indexed_at: "2026-12-20T00:00:00Z" }));

/** What the live indexer writes for a chain: the source with an in-memory db, cycled to the end. */
async function liveRows(chain: ChainTx[]): Promise<WalletRecordRow[]> {
  const records = new Map<string, WalletRecordRow>();
  let cursor = -1;
  let last: string | null = null;
  const db: WalletDb = {
    readCursor: async (_s, fallback) => (cursor >= 0 ? cursor : fallback),
    readLastSignature: async () => last,
    saveCursor: async (_s, slot, signature) => {
      cursor = slot;
      last = signature ?? null;
    },
    saveRecords: async (rows) => {
      for (const r of rows) {
        const key = `${r.signature}|${r.ix_index}|${r.inner_index}`;
        if (!records.has(key)) records.set(key, clone(r));
      }
    },
    previousAgentLimits: async (network, wallet, agent) => {
      const hit = [...records.values()].filter((r) => r.network === network && r.wallet === wallet && r.agent === agent && r.details.limits).sort((a, b) => b.slot - a.slot)[0];
      return (hit?.details.limits as never) ?? null;
    },
  };
  const [cfg] = loadWalletConfig({ SOLANA_RPC_URL: ENV.SOLANA_RPC_URL });
  const src = createWalletSolanaSource({ cfg: { ...cfg, maxTransactionsPerTick: 2 }, rpc: chainRpc(chain).rpc, db, guard: openGuard(), backoff: { attempts: 1, baseMs: 1, capMs: 1 }, sleep: async () => {}, log: quiet });
  await src.start();
  for (;;) {
    const r = await src.cycle();
    if (r.transactions === 0 && r.pending === 0) break;
  }
  return [...records.values()];
}

/** A Supabase stand-in that records every call and refuses every write. */
function fakeReader(stored: StoredRow[], opts: { limitsFromStored?: boolean } = {}) {
  const calls: string[] = [];
  const reader: ReadClient & Record<string, unknown> = {
    from(table: string): ReadQuery {
      calls.push(`from:${table}`);
      const eqs: [string, unknown][] = [];
      const ins: [string, unknown[]][] = [];
      let gte: [string, number] | null = null;
      let range: [number, number] | null = null;
      let single = false;
      const matching = () =>
        stored
          .filter((r) => eqs.every(([c, v]) => r[c] === v) && ins.every(([c, vs]) => vs.includes(r[c])) && (!gte || Number(r[gte[0]]) >= gte[1]))
          .sort((a, b) => Number(a.slot) - Number(b.slot) || Number(a.id) - Number(b.id));
      const result = () => {
        if (single) {
          const hit = opts.limitsFromStored ? matching().reverse()[0] : undefined;
          return { data: hit ?? null, error: null };
        }
        const rows = matching();
        return { data: range ? rows.slice(range[0], range[1] + 1) : rows, error: null };
      };
      const q = {
        select: (c: string) => (calls.push(`select:${c === "*" ? "*" : "columns"}`), q),
        eq: (c: string, v: unknown) => (calls.push("eq"), eqs.push([c, v]), q),
        in: (c: string, vs: unknown[]) => (calls.push("in"), ins.push([c, vs]), q),
        gte: (c: string, v: unknown) => (calls.push("gte"), (gte = [c, Number(v)]), q),
        order: () => (calls.push("order"), q),
        range: (a: number, b: number) => (calls.push("range"), (range = [a, b]), q),
        limit: () => (calls.push("limit"), q),
        maybeSingle: () => (calls.push("maybeSingle"), (single = true), Promise.resolve(result())),
        then: <R1, R2>(a?: ((v: ReturnType<typeof result>) => R1 | PromiseLike<R1>) | null, b?: ((r: unknown) => R2 | PromiseLike<R2>) | null) => Promise.resolve(result()).then(a, b),
        insert: () => (calls.push("WRITE:insert"), q),
        upsert: () => (calls.push("WRITE:upsert"), q),
        update: () => (calls.push("WRITE:update"), q),
        delete: () => (calls.push("WRITE:delete"), q),
      };
      return q as unknown as ReadQuery;
    },
    rpc: () => (calls.push("WRITE:rpc"), Promise.resolve({ data: null, error: null })),
  };
  return { reader, calls };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (role: string) => `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ iss: "supabase", role })}.sig`;
const ENV = { SUPABASE_URL: "https://project.supabase.co", SUPABASE_READ_KEY: jwt("anon"), SOLANA_RPC_URL: "https://solana-devnet.g.alchemy.com/v2/testkey" };

async function run(chain: ChainTx[], stored: StoredRow[], over: { env?: Record<string, string | undefined>; argv?: string[]; guard?: ProgramGuard; limitsFromStored?: boolean } = {}) {
  const rpc = chainRpc(chain);
  const db = fakeReader(stored, { limitsFromStored: over.limitsFromStored });
  const out: string[] = [];
  const err: string[] = [];
  const reports: { path: string; json: string }[] = [];
  let readers = 0;
  const deps: DryRunDeps = {
    env: over.env ?? ENV,
    argv: over.argv ?? [],
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    createRpc: () => rpc.rpc,
    createReader: () => (readers++, db.reader),
    writeReport: (path, json) => reports.push({ path, json }),
    sleep: async () => {},
    guard: over.guard ?? openGuard(),
    backoff: { attempts: 1, baseMs: 1, capMs: 1 },
  };
  const code = await runWalletDryRun(deps);
  return { code, out, err, text: [...out, ...err].join("\n"), rpc, db, reports, readers: () => readers };
}

(async () => {
  const chain: ChainTx[] = [
    txAt("create_wallet", 100, sig(1)),
    txAt("execute_add_agent", 101, sig(2)),
    txAt("execute_update_agent_limits", 102, sig(3)),
    { signature: sig(4), slot: 103, err: { InstructionError: [0, "Custom"] }, tx: null },
    txAt("agent_pay_charge", 104, sig(5)),
    txAt("multi_and_cpi", 105, sig(6)),
  ];
  const live = await liveRows(chain);
  const truth = asStored(live);
  check(live.length >= 6, `the live indexer derives ${live.length} records from the 6-signature chain (one failed, skipped)`);
  const limitsChange = live.find((r) => r.kind === "agent_limits_changed");
  check(!!live.find((r) => r.kind === "agent_added") && limitsChange?.details.previous_expires_at !== undefined, "live: agent_added then agent_limits_changed with the previous expiry from the same run");

  // ── a matching database ─────────────────────────────────────────────────
  {
    const r = await run(chain, truth);
    check(r.code === EXIT.ok, `the database matches the chain: exit 0 (got ${r.code})\n${r.text}`);
    check(/FORGED 0 · ALTERED 0 · MISSING 0/.test(r.text), "totals: FORGED 0, ALTERED 0, MISSING 0");
    check(r.out.filter((l) => l.startsWith("solana-devnet ")).length === live.length, "one line per derived record");
    check(r.out.some((l) => l.startsWith(`solana-devnet ${sig(5)}#0/`) && l.includes("agent=")), "a line shows signature#ix/inner, kind, categories, wallet and the agent");
    check(/records per kind: .*agent_added 1/.test(r.text), "records per kind are listed");
    check(r.rpc.calls.every((c) => ["getSignaturesForAddress", "getTransaction", "getAccountInfo"].includes(c.method)), "the RPC only receives read methods");
    check(r.rpc.count("getTransaction") === 5, "the failed signature is not fetched: 5 getTransaction for 6 signatures");
    check(r.rpc.calls[0].method === "getSignaturesForAddress" && (r.rpc.calls[0].params[1] as { until?: string }).until === undefined, "the history is read from the start: the first listing has no `until`");
    check(/CU used: \d+ of 1000000/.test(r.text), "the CU used is printed");
  }

  // ── no write of any kind, ever ──────────────────────────────────────────
  {
    const runs = [await run(chain, truth), await run(chain, truth, { limitsFromStored: true }), await run(chain, [...truth, { ...truth[0], signature: sig(99), id: 99 }]), await run(chain, [], { argv: ["--from-slot=102"] })];
    const calls = runs.flatMap((r) => r.db.calls);
    check(!calls.some((c) => c.startsWith("WRITE:")) && calls.length > 0, `zero insert / upsert / update / delete / rpc calls over ${runs.length} runs (${calls.length} read calls)`);
    check(calls.filter((c) => c.startsWith("from:")).every((c) => c === "from:wallet_records"), "the only table touched is wallet_records (no registro_checkpoints, no CU table)");
    check(calls.every((c) => c.startsWith("from:") || ["select:*", "select:columns", "eq", "in", "gte", "order", "range", "limit", "maybeSingle"].includes(c)), "every call is a SELECT-family method");
    const limitsLookup = runs[1].db.calls.filter((c) => c === "maybeSingle").length;
    check(limitsLookup === 0, "agent limits seen earlier in the same run are not looked up in the database");
  }

  // ── refusals ────────────────────────────────────────────────────────────
  {
    for (const [label, env, reasonRe] of [
      ["SUPABASE_SERVICE_ROLE_KEY set", { ...ENV, SUPABASE_SERVICE_ROLE_KEY: "service-key-value" }, /SUPABASE_SERVICE_ROLE_KEY is set/],
      ["another variable named like a service-role key", { ...ENV, MIRROR_SERVICE_ROLE_TOKEN: "x" }, /SERVICE_ROLE/],
      ["a read key that decodes as role=service_role", { ...ENV, SUPABASE_READ_KEY: jwt("service_role") }, /service_role key/],
      ["a sb_secret_ key as the read key", { ...ENV, SUPABASE_READ_KEY: "sb_secret_abcdef" }, /secret key/],
    ] as [string, Record<string, string>, RegExp][]) {
      const r = await run(chain, truth, { env });
      check(r.code === EXIT.refused && reasonRe.test(r.text) && r.readers() === 0 && r.rpc.calls.length === 0, `refused (exit 2) before any client or RPC call: ${label}`);
      check(!r.text.includes("service-key-value") && !r.text.includes(jwt("service_role")), `the refusal does not print the key (${label})`);
    }
    check(privilegedKeyReason(ENV) === null && privilegedKeyReason({ ...ENV, SUPABASE_SERVICE_ROLE_KEY: "" }) === null, "the public key passes; an empty service-role variable is not a key");
    const missing = await run(chain, truth, { env: { SOLANA_RPC_URL: ENV.SOLANA_RPC_URL } });
    check(missing.code === EXIT.refused && /SUPABASE_URL and SUPABASE_READ_KEY/.test(missing.text), "no Supabase URL / read key: exit 2");
    const bad = await run(chain, truth, { env: { ...ENV, SOLANA_RPC_URL: "https://rpc.example.org/v2/SECRETRPCKEY" } });
    check(bad.code === EXIT.refused && bad.text.includes("rpc_not_alchemy") && bad.text.includes("rpc.example.org") && !bad.text.includes("SECRETRPCKEY") && bad.rpc.calls.length === 0, "a non-Alchemy RPC: exit 2 with the reason code and host, never the URL or its key");
    const wrongNet = await run(chain, truth, { env: { ...ENV, SOLANA_RPC_URL: "https://eth-sepolia.g.alchemy.com/v2/SECRETRPCKEY" } });
    check(wrongNet.code === EXIT.refused && wrongNet.text.includes("rpc_wrong_network") && !wrongNet.text.includes("SECRETRPCKEY"), "another network's Alchemy endpoint: rpc_wrong_network");
    const none = await run(chain, truth, { env: { SUPABASE_URL: ENV.SUPABASE_URL, SUPABASE_READ_KEY: ENV.SUPABASE_READ_KEY } });
    check(none.code === EXIT.refused && none.text.includes("rpc_missing"), "no RPC URL: rpc_missing");
    for (const argv of [["--max-cu=0"], ["--max-cu=abc"], [`--max-cu=${DAILY_CU_CAP + 1}`], ["--from-slot=-1"], ["--nope"], ["--report="]]) {
      check("error" in parseArgs(argv), `argument refused: ${argv[0]}`);
    }
    check(JSON.stringify(parseArgs(["--max-cu=500", "--from-slot=7", "--report=r.json"])) === JSON.stringify({ maxCu: 500, fromSlot: 7, report: "r.json" }), "arguments parsed");
  }

  // ── the reconciliation ──────────────────────────────────────────────────
  {
    const forged = await run(chain, [...truth, { ...clone(truth[0]), signature: sig(200), id: 500 }]);
    check(forged.code === EXIT.mismatch && /FORGED 1 · ALTERED 0 · MISSING 0/.test(forged.text) && forged.text.includes(`FORGED  solana-devnet|${sig(200)}|`), "a row the chain does not produce: FORGED, exit 1");

    const missing = await run(chain, truth.slice(1));
    check(missing.code === EXIT.mismatch && /FORGED 0 · ALTERED 0 · MISSING 1/.test(missing.text) && missing.text.includes(`MISSING solana-devnet|${truth[0].signature as string}|`), "a deleted row: MISSING, exit 1");

    const payIndex = truth.findIndex((r) => r.kind === "charge_paid" || r.amount !== null);
    check(payIndex >= 0, "a stored row with an amount exists to alter");
    const tampered = clone(truth);
    tampered[payIndex].amount = String(BigInt(String(tampered[payIndex].amount)) + 1n);
    tampered[0].kind = "transfer";
    const nestedIdx = tampered.findIndex((r, i) => i !== 0 && i !== payIndex && Object.keys(r.details as object).length > 0);
    (tampered[nestedIdx].details as Record<string, unknown>).forged_extra = "yes";
    const altered = await run(chain, tampered);
    check(altered.code === EXIT.mismatch && /FORGED 0 · ALTERED 3 · MISSING 0/.test(altered.text), `three altered rows: ALTERED 3, exit 1 (${altered.out.filter((l) => l.startsWith("ALTERED")).length} lines)`);
    check(altered.out.some((l) => l.startsWith("ALTERED") && l.endsWith(": amount")) && altered.out.some((l) => l.startsWith("ALTERED") && l.endsWith(": kind")) && altered.out.some((l) => l.startsWith("ALTERED") && l.endsWith(": details")), "ALTERED lists the differing fields (amount, kind, details)");
    check(altered.reports.length === 0, "no report file without --report");

    // The database's own formats are not alarms: key order, timestamptz text, numbers.
    const formatted = truth.map((r) => ({
      ...r,
      block_time: new Date(String(r.block_time)).toISOString().replace("Z", "+00:00"),
      amount: typeof r.amount === "string" && r.amount.length < 15 ? Number(r.amount) : r.amount,
      details: Object.fromEntries(Object.entries(r.details as object).reverse()),
      slot: String(r.slot),
    }));
    const same = await run(chain, formatted);
    check(same.code === EXIT.ok, `key order, "+00:00" timestamps, numeric amounts and string slots are not differences (exit ${same.code})`);

    const report = await run(chain, truth, { argv: ["--report=out.json"] });
    const json = JSON.parse(report.reports[0]?.json ?? "{}") as { clean?: boolean; derived?: number; forged?: unknown[]; perKind?: Record<string, number> };
    check(report.reports[0]?.path === "out.json" && json.clean === true && json.derived === live.length && Array.isArray(json.forged) && !!json.perKind, "--report writes the JSON summary");
  }

  // ── lineage: classified as the live indexer does ───────────────────────────
  {
    // The database knows nothing of the agent: the second record's previous expiry comes from the same run.
    const r = await run(chain, truth, { limitsFromStored: false });
    check(r.code === EXIT.ok && !r.db.calls.includes("WRITE:insert"), "agent_added → agent_limits_changed in one run: identical to the live indexer, with an empty lineage in the database");
    const agentOnly = chain.filter((c) => c.slot >= 102 && c.slot <= 102);
    const fromSlot = await run(agentOnly, truth.filter((x) => Number(x.slot) >= 102), { argv: ["--from-slot=102"], limitsFromStored: true });
    check(fromSlot.db.calls.includes("maybeSingle"), "starting mid-history, an agent never seen in the run is looked up in wallet_records (SELECT only)");
    check(!fromSlot.db.calls.some((c) => c.startsWith("WRITE:")), "…and still no write");
  }

  // ── from-slot ───────────────────────────────────────────────────────────
  {
    const r = await run(chain, truth, { argv: ["--from-slot=104"] });
    const expected = live.filter((x) => x.slot >= 104).length;
    check(r.code === EXIT.ok && r.out.filter((l) => l.startsWith("solana-devnet ")).length === expected, `--from-slot=104: only the ${expected} later records are derived and compared`);
    check(r.db.calls.includes("gte"), "…and the stored rows are read from that slot");
  }

  // ── the whole history over several cycles ───────────────────────────────
  {
    const long: ChainTx[] = Array.from({ length: 230 }, (_, i) => txAt("create_wallet", 1000 + i, sig(i + 1)));
    const longLive = asStored(await liveRows(long));
    const r = await run(long, longLive);
    check(r.code === EXIT.ok && r.rpc.count("getTransaction") === 230, `230 signatures read over ${r.rpc.count("getSignaturesForAddress")} listings (3 cycles of up to 100): ${longLive.length} records, exit ${r.code}`);
    check(/derived 230 record\(s\) from 230 signature\(s\)/.test(r.text), "the totals say 230 records from 230 signatures");
    const lastListing = r.rpc.calls.filter((c) => c.method === "getSignaturesForAddress").pop();
    check(!!(lastListing?.params[1] as { until?: string }).until, "the run ends on a fresh listing (with `until`) that finds nothing new");
  }

  // ── the CU stop ─────────────────────────────────────────────────────────
  {
    const r = await run(chain, truth, { argv: ["--max-cu=100"] });
    const used = Number(/CU used: (\d+) of 100 /.exec(r.text)?.[1]);
    check(r.code === EXIT.budget && /--max-cu 100 reached/.test(r.text), "--max-cu reached: exit 4");
    check(used >= 100 && used <= 140, `the stop is at the budget: ${used} CU used of 100 (at most one call over)`);
    check(!r.text.includes("FORGED") && !r.db.calls.includes("range"), "an incomplete history is not compared (it would show every row as MISSING)");
    check(r.rpc.count("getTransaction") <= 3, `no RPC call after the stop (${r.rpc.count("getTransaction")} getTransaction)`);
  }

  // ── the program guard ───────────────────────────────────────────────────
  {
    const r = await run(chain, truth, { guard: openGuard(false) });
    check(r.code === EXIT.guard && r.text.includes("unknown") && r.text.includes("binary not in the vendored list"), "a guard that is not open: exit 3 with its status and reason");
    check(r.rpc.count("getSignaturesForAddress") === 0 && r.rpc.count("getTransaction") === 0 && r.db.calls.length === 0, "nothing is listed, fetched or read");
  }

  check(readManifest().program === fixtures.program, "the fixtures are for the vendored program");
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
