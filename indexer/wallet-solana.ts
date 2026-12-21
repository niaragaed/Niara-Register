import { PublicKey } from "@solana/web3.js";
import { decodeSolanaMint } from "./exchange-decode";
import type { JsonRpc } from "./exchange-rpc";
import { withBackoff, type BackoffOptions } from "./rate-limit";
import { listNewSignatures, type SignatureInfo } from "./solana-cursor";
import { classifyTransaction, type AgentLimits, type WalletRecordRow } from "./wallet-classify";
import type { WalletSourceConfig } from "./wallet-config";
import type { WalletDb } from "./wallet-db";
import { createWalletDecoder, type RawWalletTransaction } from "./wallet-decode";
import { createProgramGuard, type ProgramGuard } from "./wallet-guard";

/**
 * Niara Wallet source on Solana: every successful transaction of the program,
 * one record per invocation (wallet-decode.ts, wallet-classify.ts), in
 * wallet_records. It runs in the Solana chain loop (chain-loop.ts), so it has
 * the network profile's schedule, the Register lease and the chain's CU meter
 * and daily / monthly budget guard, like the other Solana sources.
 *
 * Each tick:
 * 1. The program guard (wallet-guard.ts): at most every WALLET_PROGRAM_CHECK_MS
 *    a 45-byte read of the ProgramData header; an unknown or unreadable
 *    program pauses this source only (nothing is listed, the cursor stays).
 * 2. When no listed backlog is left: getSignaturesForAddress(program) at
 *    commitment "finalized", pages of WALLET_SOLANA_SIGNATURE_LIMIT, with
 *    `until` = the newest signature processed (solana-cursor.ts), so an idle
 *    tick costs one 40-CU call.
 * 3. Oldest first, at most WALLET_SOLANA_MAX_TX_PER_TICK getTransaction calls
 *    (a slot is always finished, so the slot cursor stays exact); the rest of
 *    the listed backlog waits in memory for the next ticks instead of being
 *    listed again. Failed transactions are skipped without a getTransaction:
 *    they moved no money and changed no state, so there is nothing true to
 *    record about them.
 * 4. The records of a transaction are written (insert-or-ignore), then the
 *    cursor (slot + signature) once its slot is complete. A restart re-reads
 *    at most the transactions of one slot, and writes nothing twice.
 *
 * Token symbol and decimals: decimals from the transaction's own token
 * balances when it moved the token (or from the owners' TransferToken
 * action); otherwise, and for the symbol, the mint (getAccountInfo, Token-2022
 * metadata extension) or its Metaplex metadata account: two 10-CU reads per
 * new mint per process.
 */

const METADATA_PROGRAM = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/** Metaplex Token Metadata account: key, update authority, mint, then name and symbol (Borsh strings, NUL-padded). */
export function decodeMetaplexSymbol(data: Buffer): string | null {
  try {
    let o = 1 + 32 + 32;
    const nameLen = data.readUInt32LE(o);
    o += 4 + nameLen;
    const symLen = data.readUInt32LE(o);
    o += 4;
    const symbol = data.subarray(o, o + symLen).toString("utf8").replace(/\0+$/g, "").trim();
    return symbol || null;
  } catch {
    return null;
  }
}

export function createWalletSolanaSource(deps: {
  cfg: WalletSourceConfig;
  rpc: JsonRpc;
  db: WalletDb;
  backoff: Omit<BackoffOptions, "sleep">;
  sleep: (ms: number) => Promise<void>;
  guard?: ProgramGuard;
  now?: () => number;
  log?: { info(m: string): void; warn(m: string): void; error(m: string): void };
}) {
  const { cfg, rpc, db } = deps;
  const log = deps.log ?? { info: (m: string) => console.log(m), warn: (m: string) => console.warn(m), error: (m: string) => console.error(m) };
  const options: BackoffOptions = { ...deps.backoff, sleep: deps.sleep };
  const net = <T,>(fn: () => Promise<T>, context: string) => withBackoff(fn, `wallet ${cfg.network}: ${context}`, options);
  const decoder = createWalletDecoder();
  const guard = deps.guard ?? createProgramGuard({ network: cfg.network, programId: cfg.address, rpc: (m, p) => net(() => rpc(m, p), m), intervalMs: cfg.guardIntervalMs, now: deps.now, log });

  let cursor = 0;
  let lastSignature: string | null = null;
  /** Listed, not yet processed (oldest first). */
  let backlog: SignatureInfo[] = [];
  let pausedLogged = false;
  const mints = new Map<string, { decimals: number | null; symbol: string | null }>();
  const limits = new Map<string, AgentLimits>();

  /**
   * Reads the cursor and, unless `guard: false`, checks the deployed program.
   * The chain loop calls it each time this replica takes the indexer lease;
   * at boot the entry point reads only the cursor, so a standby replica sends
   * no request.
   */
  async function start(opts: { guard?: boolean } = {}): Promise<void> {
    cursor = await db.readCursor(cfg.source, cfg.startSlot - 1);
    lastSignature = (await db.readLastSignature?.(cfg.source)) ?? null;
    backlog = [];
    if (opts.guard !== false) await guard.check();
  }

  async function mint(address: string): Promise<{ decimals: number | null; symbol: string | null }> {
    const cached = mints.get(address);
    if (cached) return cached;
    const info = await net(() => rpc<{ value: { owner: string } | null }>("getAccountInfo", [address, { encoding: "jsonParsed", commitment: "finalized" }]), `getAccountInfo ${address.slice(0, 8)}`);
    let meta: { decimals: number | null; symbol: string | null } = { decimals: null, symbol: null };
    try {
      meta = decodeSolanaMint(info?.value);
    } catch {
      // Not a mint the RPC parses: amounts stay in base units.
    }
    if (!meta.symbol && info?.value?.owner === SPL_TOKEN) {
      const pda = PublicKey.findProgramAddressSync([Buffer.from("metadata"), new PublicKey(METADATA_PROGRAM).toBuffer(), new PublicKey(address).toBuffer()], new PublicKey(METADATA_PROGRAM))[0].toBase58();
      const md = await net(() => rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [pda, { encoding: "base64", commitment: "finalized" }]), `getAccountInfo metadata ${address.slice(0, 8)}`);
      if (md?.value) meta = { ...meta, symbol: decodeMetaplexSymbol(Buffer.from(md.value.data[0], "base64")) };
    }
    mints.set(address, meta);
    return meta;
  }

  async function recordsOf(signature: string): Promise<WalletRecordRow[]> {
    const tx = await net(
      () => rpc<RawWalletTransaction | null>("getTransaction", [signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }]),
      `getTransaction ${signature.slice(0, 8)}`,
    );
    if (!tx) throw new Error(`transaction ${signature} not returned at finalized commitment`);
    if (tx.meta?.err) return [];
    if (tx.blockTime == null) throw new Error(`transaction ${signature} has no block time`);
    const decoded = decoder.decodeTransaction(tx);
    if (decoded.logEventsDropped) log.warn(`[wallet] ${cfg.network}: ${signature}: log frames do not line up with the instructions; its emit! events were not attributed`);
    const rows = await classifyTransaction(
      decoded,
      {
        network: cfg.network,
        previousLimits: async (wallet, agent) => limits.get(`${wallet}:${agent}`) ?? db.previousAgentLimits(cfg.network, wallet, agent),
      },
      cfg.address,
    );
    for (const r of rows) {
      if (r.mint && (r.decimals === null || r.symbol === null)) {
        const m = await mint(r.mint);
        r.decimals ??= m.decimals;
        r.symbol ??= m.symbol;
      }
      if (r.wallet && r.agent && (r.kind === "agent_added" || r.kind === "agent_limits_changed" || r.kind === "agent_renewed") && r.details.limits) {
        limits.set(`${r.wallet}:${r.agent}`, r.details.limits as unknown as AgentLimits);
      }
    }
    return rows;
  }

  /** Throws on error; the cursor only covers slots fully processed. */
  async function cycle(): Promise<{ transactions: number; saved: number; pending: number; paused: boolean }> {
    await guard.maybeRecheck();
    if (!guard.open) {
      if (!pausedLogged) log.warn(`[wallet] ${cfg.network}: source paused by the program guard (${guard.state.status}: ${guard.state.reason ?? "-"}) — cursor slot ${cursor}`);
      pausedLogged = true;
      return { transactions: 0, saved: 0, pending: backlog.length, paused: true };
    }
    if (pausedLogged) log.info(`[wallet] ${cfg.network}: program guard open again — resuming from slot ${cursor}`);
    pausedLogged = false;

    if (backlog.length === 0) {
      backlog = await listNewSignatures(
        (o) => net(() => rpc<SignatureInfo[]>("getSignaturesForAddress", [cfg.address, { ...o, commitment: "finalized" }]), "getSignaturesForAddress"),
        { slot: cursor, lastSignature },
        cfg.signatureLimit,
      );
    }

    let fetched = 0;
    let processed = 0;
    let saved = 0;
    while (processed < backlog.length) {
      const s = backlog[processed];
      // Stop at a slot boundary once the per-tick allowance is used.
      if (fetched >= cfg.maxTransactionsPerTick && (processed === 0 || backlog[processed - 1].slot !== s.slot)) break;
      if (!s.err) {
        fetched++;
        const rows = await recordsOf(s.signature);
        await db.saveRecords(rows);
        saved += rows.length;
      }
      processed++;
      const slotDone = processed === backlog.length || backlog[processed].slot > s.slot;
      if (slotDone && s.slot > cursor) {
        await db.saveCursor(cfg.source, s.slot, s.signature);
        cursor = s.slot;
        lastSignature = s.signature;
      }
    }
    backlog = backlog.slice(processed);
    return { transactions: processed, saved, pending: backlog.length, paused: false };
  }

  return {
    start,
    cycle,
    guard,
    get checkpoint() {
      return cursor;
    },
    get pending() {
      return backlog.length;
    },
  };
}

export type WalletSolanaSource = ReturnType<typeof createWalletSolanaSource>;
