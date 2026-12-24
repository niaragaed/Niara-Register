/**
 * Wallet dry run: re-derives every Wallet record from the chain, from slot 0,
 * and compares the result with wallet_records. Read-only by construction.
 *
 * What it proves: the indexer's own Wallet code (decoder, classifier, source),
 * run over the whole program history, produces exactly the rows the public
 * mirror holds:
 *   - FORGED   a row in the database that the chain does not produce;
 *   - ALTERED  a row whose fields differ from what the chain says (fields listed);
 *   - MISSING  a row the chain produces that is not in the database.
 * Exit 0 means all three are zero.
 *
 * Read-only by construction:
 *   - The Supabase client is built only from SUPABASE_URL + SUPABASE_READ_KEY
 *     (the public / publishable key), like verify-integrity.ts. The script
 *     refuses to start when SUPABASE_SERVICE_ROLE_KEY (or any variable named
 *     like a service-role key) is set, or when the read key is itself a
 *     service-role key.
 *   - The WalletDb given to the source is local to this file: saveRecords and
 *     saveCursor keep their data in memory; readCursor / readLastSignature
 *     answer "no checkpoint", so the whole history is read; the only database
 *     call is a SELECT on wallet_records. No lease, no registro_checkpoints,
 *     no CU store.
 *
 * RPC: Alchemy only, through the indexer's rpc-guard, from SOLANA_RPC_URL. On
 * a refusal it prints the reason code and the host, never the URL. Every call
 * is charged on the indexer's own CU meter (in memory); the run stops at
 * --max-cu.
 *
 * Environment: the script never loads .env into process.env. It reads, from
 * the shell, SUPABASE_URL, SUPABASE_READ_KEY, SOLANA_RPC_URL and the WALLET_*
 * variables. Only when SOLANA_RPC_URL is not set in the shell, it is taken from
 * indexer/.env (parsed, nothing else from that file is used), so a .env that
 * also holds the indexer's service-role key can stay where it is.
 *
 * Agent lineage (agent_renewed vs agent_limits_changed needs the agent's
 * previous limits): from slot 0 the run itself holds every earlier record, so
 * the database is never asked; with --from-slot=N only rows strictly before
 * slot N are read, never a row the run is about to re-derive.
 *
 * USAGE (from indexer/):
 *   SUPABASE_URL=https://<project>.supabase.co \
 *   SUPABASE_READ_KEY=<publishable key> \
 *   SOLANA_RPC_URL=https://solana-devnet.g.alchemy.com/v2/<key> \
 *   npx tsx scripts/wallet-dry-run.ts [--max-cu=1000000] [--from-slot=N] [--report=report.json]
 *
 * Exit codes: 0 everything matches; 1 FORGED / ALTERED / MISSING found;
 * 2 refused to start (unsafe key, missing or refused configuration);
 * 3 the program guard is not open; 4 --max-cu reached (incomplete, nothing
 * compared); 5 unexpected error.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { parse as parseDotenv } from "dotenv";
import { createCuMeter, isBudgetPaused, meteredJsonRpc } from "../cu-budget";
import { createJsonRpc, type JsonRpc } from "../exchange-rpc";
import { checkAlchemyRpc } from "../rpc-guard";
import type { AgentLimits, WalletRecordRow } from "../wallet-classify";
import { loadWalletConfig } from "../wallet-config";
import { AGENT_LIMIT_KINDS, walletTableError, type WalletDb } from "../wallet-db";
import type { ProgramGuard } from "../wallet-guard";
import { createWalletSolanaSource } from "../wallet-solana";

export const EXIT = { ok: 0, mismatch: 1, refused: 2, guard: 3, budget: 4, error: 5 } as const;

export const DEFAULT_MAX_CU = 1_000_000;
/** Solana devnet's daily CU cap: the ceiling for --max-cu. */
export const DAILY_CU_CAP = 5_000_000;
/** getTransaction calls per cycle: larger than the live tick, the loop runs until the history is done. */
const TX_PER_CYCLE = 100;
const PAGE = 1000;

// ── read-only database access ──────────────────────────────────────────────────

type DbResult = { data: unknown; error: { code?: string; message?: string } | null };
/** The part of a Supabase query builder this script uses: SELECTs only. */
export type ReadQuery = PromiseLike<DbResult> & {
  select(columns: string): ReadQuery;
  eq(column: string, value: unknown): ReadQuery;
  in(column: string, values: unknown[]): ReadQuery;
  gte(column: string, value: unknown): ReadQuery;
  lt(column: string, value: unknown): ReadQuery;
  order(column: string, options?: { ascending?: boolean }): ReadQuery;
  range(from: number, to: number): ReadQuery;
  limit(count: number): ReadQuery;
  maybeSingle(): PromiseLike<DbResult>;
};
export type ReadClient = { from(table: string): ReadQuery };

export type DbRow = Record<string, unknown>;

/** A key that must never reach this script: a service-role key, by variable name or by what the key says. */
export function privilegedKeyReason(env: Record<string, string | undefined>): string | null {
  for (const [name, value] of Object.entries(env)) {
    if (value && /service[_-]?role/i.test(name)) return `${name} is set`;
  }
  const key = env.SUPABASE_READ_KEY ?? "";
  if (key.startsWith("sb_secret_")) return "SUPABASE_READ_KEY is a secret key (sb_secret_…), not the public key";
  const payload = key.split(".")[1];
  if (key.split(".").length === 3 && payload) {
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { role?: unknown };
      if (claims.role === "service_role") return "SUPABASE_READ_KEY is a service_role key, not the public key";
    } catch {
      // Not a readable JWT: the database decides whether it is a valid key.
    }
  }
  return null;
}

/**
 * The read-only WalletDb the source runs on: nothing is written anywhere.
 *
 * previousAgentLimits never reads a row at or after `fromSlot`: the table
 * already holds the records this run re-derives, and reading them would make
 * the check circular (a later update could turn agent_limits_changed into
 * agent_renewed or back). From slot 0 every earlier record is in this run and
 * the source's own cache answers, so the database is not asked at all.
 */
export function createDryRunDb(reader: ReadClient, opts: { fromSlot: number }) {
  const rows = new Map<string, WalletRecordRow>();
  const cursor = { slot: -1, signature: null as string | null };
  const db: WalletDb = {
    async readCursor(_source, fallback) {
      return fallback;
    },
    async readLastSignature() {
      return null;
    },
    async saveCursor(_source, slot, signature) {
      cursor.slot = slot;
      cursor.signature = signature ?? null;
    },
    async saveRecords(batch) {
      for (const r of batch) {
        const key = recordKey(r);
        if (!rows.has(key)) rows.set(key, r); // first wins, like insert-or-ignore
      }
    },
    async previousAgentLimits(network, wallet, agent) {
      if (opts.fromSlot <= 0) return null;
      const { data, error } = await reader
        .from("wallet_records")
        .select("details")
        .eq("network", network)
        .eq("wallet", wallet)
        .eq("agent", agent)
        .in("kind", AGENT_LIMIT_KINDS)
        .lt("slot", opts.fromSlot)
        .order("slot", { ascending: false })
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw walletTableError(error);
      const limits = (data as { details?: { limits?: AgentLimits } } | null)?.details?.limits;
      return limits ?? null;
    },
  };
  return { db, rows, cursor };
}

/** Every wallet_records row of the network from `fromSlot`, read with the public key, in pages. */
export async function readStoredRecords(reader: ReadClient, network: string, fromSlot: number): Promise<DbRow[]> {
  const all: DbRow[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = reader.from("wallet_records").select("*").eq("network", network);
    if (fromSlot > 0) q = q.gte("slot", fromSlot);
    const { data, error } = await q.order("slot", { ascending: true }).order("id", { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw walletTableError(error);
    const page = (data as DbRow[] | null) ?? [];
    all.push(...page);
    if (page.length < PAGE) return all;
  }
}

// ── reconciliation ───────────────────────────────────────────────────────────

/** The unique key of wallet_records: these fields identify a row, every other field is compared. */
export const KEY_FIELDS = ["network", "signature", "ix_index", "inner_index"] as const;
type KeyField = (typeof KEY_FIELDS)[number];

export const recordKey = (r: object) => {
  const k = r as Record<string, unknown>;
  return KEY_FIELDS.map((f) => String(k[f])).join("|");
};

/** Sorted-key JSON, so jsonb's key order does not matter. */
export function canonical(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, walk(x)]));
    return v ?? null;
  };
  return JSON.stringify(walk(JSON.parse(JSON.stringify(value ?? null))));
}

const plain = (v: unknown) => (v === undefined ? null : v);
const asNumber = (v: unknown) => (v === null || v === undefined ? null : Number(v));
/** numeric(78,0) reaches the client as a string or, for small values, a number. */
function sameAmount(derived: string | null, stored: unknown): boolean {
  if (derived === null || stored === null || stored === undefined) return derived === null && (stored ?? null) === null;
  return typeof stored === "number" ? Number(derived) === stored : String(stored) === derived;
}

type Comparator = (derived: WalletRecordRow, stored: DbRow) => boolean;

/**
 * The compared fields: every field of WalletRecordRow but the key (the
 * database's own id / indexed_at are not row fields). `satisfies` makes tsc
 * fail when a field is added to WalletRecordRow without a comparison here.
 */
const COMPARE = {
  slot: (d, s) => asNumber(d.slot) === asNumber(s.slot),
  block_time: (d, s) => Date.parse(d.block_time) === Date.parse(String(s.block_time)),
  testnet: (d, s) => d.testnet === s.testnet,
  program_id: (d, s) => d.program_id === s.program_id,
  instruction: (d, s) => d.instruction === s.instruction,
  action: (d, s) => plain(d.action) === plain(s.action),
  kind: (d, s) => d.kind === s.kind,
  categories: (d, s) => canonical(d.categories) === canonical(s.categories),
  wallet: (d, s) => plain(d.wallet) === plain(s.wallet),
  from_address: (d, s) => plain(d.from_address) === plain(s.from_address),
  to_address: (d, s) => plain(d.to_address) === plain(s.to_address),
  agent: (d, s) => plain(d.agent) === plain(s.agent),
  by_agent: (d, s) => d.by_agent === s.by_agent,
  mint: (d, s) => plain(d.mint) === plain(s.mint),
  amount: (d, s) => sameAmount(d.amount, s.amount),
  decimals: (d, s) => asNumber(d.decimals) === asNumber(s.decimals),
  symbol: (d, s) => plain(d.symbol) === plain(s.symbol),
  reference: (d, s) => plain(d.reference) === plain(s.reference),
  details: (d, s) => canonical(d.details) === canonical(s.details),
  args: (d, s) => canonical(d.args) === canonical(s.args),
  accounts: (d, s) => canonical(d.accounts) === canonical(s.accounts),
  events: (d, s) => canonical(d.events) === canonical(s.events),
} satisfies Record<Exclude<keyof WalletRecordRow, KeyField>, Comparator>;

export type Reconciliation = {
  forged: string[];
  altered: { key: string; fields: string[] }[];
  missing: string[];
};

export function reconcile(derived: Map<string, WalletRecordRow>, stored: DbRow[]): Reconciliation {
  const out: Reconciliation = { forged: [], altered: [], missing: [] };
  const seen = new Set<string>();
  for (const s of stored) {
    const key = recordKey(s);
    seen.add(key);
    const d = derived.get(key);
    if (!d) {
      out.forged.push(key);
      continue;
    }
    const fields = Object.entries(COMPARE).filter(([, same]) => !same(d, s)).map(([f]) => f);
    if (fields.length > 0) out.altered.push({ key, fields });
  }
  for (const key of derived.keys()) if (!seen.has(key)) out.missing.push(key);
  return out;
}

// ── arguments ────────────────────────────────────────────────────────────────

export type Args = { maxCu: number; fromSlot: number; report: string | null };

export function parseArgs(argv: string[]): Args | { error: string } {
  const args: Args = { maxCu: DEFAULT_MAX_CU, fromSlot: 0, report: null };
  for (const a of argv) {
    const [flag, value] = a.split(/=(.*)/s, 2);
    if (flag === "--max-cu" || flag === "--from-slot") {
      const n = Number(value);
      if (value === undefined || value === "" || !Number.isInteger(n) || n < (flag === "--max-cu" ? 1 : 0)) return { error: `${flag} needs ${flag === "--max-cu" ? "a positive" : "a non-negative"} integer` };
      if (flag === "--max-cu") {
        if (n > DAILY_CU_CAP) return { error: `--max-cu ${n} is above the ${DAILY_CU_CAP} CU daily cap` };
        args.maxCu = n;
      } else args.fromSlot = n;
    } else if (flag === "--report") {
      if (!value) return { error: "--report needs a file name" };
      args.report = value;
    } else return { error: `unknown argument ${a}` };
  }
  return args;
}

// ── the run ──────────────────────────────────────────────────────────────────

type Env = Record<string, string | undefined>;

export type DryRunDeps = {
  /** The real environment (the shell): checked for service-role keys, then only the variables below are taken from it. */
  env: Env;
  /** indexer/.env, parsed; only SOLANA_RPC_URL is used, and only when the shell does not set it. */
  readDotenv(): Record<string, string>;
  argv: string[];
  out(line: string): void;
  err(line: string): void;
  createRpc(url: string): JsonRpc;
  createReader(url: string, key: string): ReadClient;
  writeReport(path: string, json: string): void;
  sleep(ms: number): Promise<void>;
  /** Tests only: a program guard in place of the real one. */
  guard?: ProgramGuard;
  backoff?: { attempts: number; baseMs: number; capMs: number };
};

const sortRows = (a: WalletRecordRow, b: WalletRecordRow) => a.slot - b.slot || a.signature.localeCompare(b.signature) || a.ix_index - b.ix_index || a.inner_index - b.inner_index;

/**
 * The only variables the run sees, built one by one: SUPABASE_URL and
 * SUPABASE_READ_KEY from the shell, the WALLET_* variables from the shell, and
 * SOLANA_RPC_URL from the shell or, when it is not set there, from .env. Never
 * the whole environment, never anything else from .env.
 */
export function dryRunEnv(shell: Env, readDotenv: () => Record<string, string>): Env {
  const env: Env = { SUPABASE_URL: shell.SUPABASE_URL, SUPABASE_READ_KEY: shell.SUPABASE_READ_KEY };
  for (const [name, value] of Object.entries(shell)) if (name.startsWith("WALLET_")) env[name] = value;
  env.SOLANA_RPC_URL = shell.SOLANA_RPC_URL || readDotenv().SOLANA_RPC_URL || undefined;
  return env;
}

/** Returns the process exit code. */
export async function runWalletDryRun(deps: DryRunDeps): Promise<number> {
  const { out, err } = deps;
  const refuse = (message: string) => {
    err(`[wallet-dry-run] refused: ${message}`);
    return EXIT.refused;
  };

  // On the real environment: a service-role key exported in the shell refuses the run.
  const unsafe = privilegedKeyReason(deps.env);
  if (unsafe) return refuse(`${unsafe}. This check is read-only and must run with the public key only: unset it and use SUPABASE_READ_KEY.`);
  const env = dryRunEnv(deps.env, deps.readDotenv);
  const parsed = parseArgs(deps.argv);
  if ("error" in parsed) return refuse(parsed.error);
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_READ_KEY;
  if (!url || !key) return refuse("SUPABASE_URL and SUPABASE_READ_KEY (the public key) are required");

  let cfg;
  try {
    cfg = loadWalletConfig(env)[0];
  } catch (error) {
    return refuse((error as Error).message);
  }
  const refusal = checkAlchemyRpc(cfg.network, cfg.rpcUrl);
  if (refusal) return refuse(`${refusal.reason} variable=${cfg.rpcVariable} host=${refusal.host ?? "-"} (the Wallet reads ${cfg.network} through its Alchemy endpoint only)`);

  const reader = deps.createReader(url, key);
  const { db, rows } = createDryRunDb(reader, { fromSlot: parsed.fromSlot });
  // A fixed clock: the meter never rolls over to a new day in the middle of the run.
  const startedAt = Date.now();
  const meter = createCuMeter({ network: cfg.network, dailyBudget: parsed.maxCu, now: () => startedAt, log: { info: out, warn: err, error: err } });
  const source = createWalletSolanaSource({
    cfg: { ...cfg, startSlot: parsed.fromSlot, maxTransactionsPerTick: TX_PER_CYCLE },
    rpc: meteredJsonRpc(meter, deps.createRpc(cfg.rpcUrl)),
    db,
    backoff: deps.backoff ?? { attempts: 6, baseMs: 1_000, capMs: 30_000 },
    sleep: deps.sleep,
    guard: deps.guard,
    log: { info: out, warn: err, error: err },
  });

  const cuLine = () => {
    const s = meter.snapshot();
    const by = Object.entries(s.byMethod).map(([m, v]) => `${m} ${v.calls}×`).join(", ");
    return `CU used: ${s.used} of ${parsed.maxCu} (${by || "no call"})`;
  };

  let signatures = 0;
  try {
    out(`[wallet-dry-run] ${cfg.network}: program ${cfg.address}, from slot ${parsed.fromSlot}, up to ${parsed.maxCu} CU — read-only, nothing is written`);
    await source.start({ guard: true });
    const stopOnGuard = () => {
      const g = source.guard.state;
      err(`[wallet-dry-run] the program guard is not open: ${g.status}${g.reason ? ` — ${g.reason}` : ""}${g.sha256 ? ` (sha256 ${g.sha256})` : ""}`);
      out(cuLine());
      return EXIT.guard;
    };
    if (!source.guard.open) return stopOnGuard();
    for (;;) {
      const r = await source.cycle();
      if (r.paused) return stopOnGuard();
      signatures += r.transactions;
      if (r.transactions === 0 && r.pending === 0) break; // a fresh listing found nothing new
      out(`[wallet-dry-run] ${signatures} signature(s) read, ${rows.size} record(s) derived, checkpoint slot ${source.checkpoint}`);
    }
  } catch (error) {
    if (isBudgetPaused(error)) {
      err(`[wallet-dry-run] --max-cu ${parsed.maxCu} reached before the history was complete: nothing was compared`);
      out(cuLine());
      return EXIT.budget;
    }
    err(`[wallet-dry-run] failed: ${(error as Error).message}`);
    out(cuLine());
    return EXIT.error;
  }

  let result: Reconciliation;
  let stored: DbRow[];
  try {
    stored = await readStoredRecords(reader, cfg.network, parsed.fromSlot);
    result = reconcile(rows, stored);
  } catch (error) {
    err(`[wallet-dry-run] could not read wallet_records: ${(error as Error).message}`);
    out(cuLine());
    return EXIT.error;
  }

  const derived = [...rows.values()].sort(sortRows);
  for (const r of derived) {
    out(`${r.network} ${r.signature}#${r.ix_index}/${r.inner_index} ${r.kind} [${r.categories.join(",")}] wallet=${r.wallet ?? "-"}${r.agent ? ` agent=${r.agent}` : ""}`);
  }
  const perKind: Record<string, number> = {};
  for (const r of derived) perKind[r.kind] = (perKind[r.kind] ?? 0) + 1;

  out("");
  out(`derived ${derived.length} record(s) from ${signatures} signature(s); wallet_records holds ${stored.length}${parsed.fromSlot > 0 ? ` from slot ${parsed.fromSlot}` : ""}`);
  out(`records per kind: ${Object.entries(perKind).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`);
  for (const key of result.forged) out(`FORGED  ${key} (in the database, not derived from the chain)`);
  for (const a of result.altered) out(`ALTERED ${a.key}: ${a.fields.join(", ")}`);
  for (const key of result.missing) out(`MISSING ${key} (derived from the chain, not in the database)`);
  out(`FORGED ${result.forged.length} · ALTERED ${result.altered.length} · MISSING ${result.missing.length}`);
  out(cuLine());

  const clean = result.forged.length === 0 && result.altered.length === 0 && result.missing.length === 0;
  out(clean ? "RESULT: the database matches the chain" : "RESULT: MISMATCH");
  if (parsed.report) {
    deps.writeReport(
      parsed.report,
      JSON.stringify({ network: cfg.network, program: cfg.address, fromSlot: parsed.fromSlot, signatures, derived: derived.length, stored: stored.length, perKind, ...result, cu: meter.snapshot().used, clean }, null, 2),
    );
    out(`report written to ${parsed.report}`);
  }
  return clean ? EXIT.ok : EXIT.mismatch;
}

// ── entry point ──────────────────────────────────────────────────────────────

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(entry) === norm(fileURLToPath(import.meta.url));
}

if (isMain()) {
  (async () => {
    // The mask for keys in log lines, only when run as a command. .env is not loaded: see readDotenv.
    await import("../safe-log");
    const dotenvPath = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");
    const code = await runWalletDryRun({
      env: process.env,
      readDotenv: () => (existsSync(dotenvPath) ? parseDotenv(readFileSync(dotenvPath)) : {}),
      argv: process.argv.slice(2),
      out: (l) => console.log(l),
      err: (l) => console.error(l),
      createRpc: (url) => createJsonRpc(url),
      createReader: (url, key) => createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) as unknown as ReadClient,
      writeReport: (path, json) => writeFileSync(path, json),
      sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    });
    process.exit(code);
  })().catch((error) => {
    console.error("[wallet-dry-run] failed:", (error as Error).message);
    process.exit(EXIT.error);
  });
}
