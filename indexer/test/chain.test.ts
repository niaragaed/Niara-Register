/**
 * One chain, many sources (chain-rpc.ts, chain-loop.ts) and the Solana cursor
 * (solana-cursor.ts), with in-memory RPCs and databases only:
 *
 * - one eth_blockNumber and one eth_getLogs per chain per tick, shared by the
 *   v1 signature source, the v2 source and the Sepolia v1 batch;
 * - sources far apart: no shared request, each catches up on its own, then
 *   they line up again;
 * - a failing source does not stop the others;
 * - Solana: `until` = the last processed signature, empty idle pages, paging
 *   with `before` when a page is full, the slot guard when `until` is unknown,
 *   and the signature stored with the checkpoint.
 */
import { ethers } from "ethers";
import { REGISTRO_ASSINATURAS_ABI } from "../abi";
import type { NewSignature } from "../db";
import { createEvmSignatureIndexer } from "../evm-signatures";
import { createEvmV2Indexer } from "../v2";
import { createIndexer } from "../indexer";
import { createSharedEvmRpc, type BaseEvmRpc, type EvmLogsFilter } from "../chain-rpc";
import { createChainTick, type ChainParticipant } from "../chain-loop";
import { listNewSignatures, newestOf, type SignatureInfo, type SignaturePageOptions } from "../solana-cursor";
import { createSolanaSettlementSource } from "../exchange-solana";
import type { ExchangeDb } from "../exchange-db";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

const SIG = "0x1111111111111111111111111111111111111111";
const V2 = "0x2222222222222222222222222222222222222222";
const V3 = "0x3333333333333333333333333333333333333333";
const ETR = "0x4444444444444444444444444444444444444444";
const ORCH = "0x5555555555555555555555555555555555555555";
const SEP_SIG = "0x6666666666666666666666666666666666666666";
const PERSON = "0x4369000000000000000000000000000000035dc0";
const iface = new ethers.Interface(REGISTRO_ASSINATURAS_ABI);
const backoff = { attempts: 3, baseMs: 1, capMs: 1 };
const sleep = async () => {};

// ── a fake chain ────────────────────────────────────────────────────────────────

type FakeChain = {
  head: number;
  logs: ethers.Log[];
  calls: { blockNumber: number; getLogs: number; ranges: string[] };
  maxRange: number;
  failGetLogs: number;
  document(address: string, block: number, name: string): void;
  rpc: BaseEvmRpc;
};

function fakeChain(): FakeChain {
  const logs: ethers.Log[] = [];
  let seq = 0;
  const calls = { blockNumber: 0, getLogs: 0, ranges: [] as string[] };
  const chain: FakeChain = {
    head: 1000,
    logs,
    calls,
    maxRange: 10_000,
    failGetLogs: 0,
    document(address: string, block: number, name: string) {
      const { topics, data } = iface.encodeEventLog("DocumentoRegistrado", [ethers.id(name), PERSON, name, "ata", 1_700_000_000 + block]);
      logs.push({
        address,
        blockNumber: block,
        blockHash: ethers.id(`block-${block}`),
        index: logs.filter((l) => l.blockNumber === block).length,
        transactionHash: ethers.zeroPadValue(ethers.toBeHex(++seq), 32),
        topics,
        data,
      } as unknown as ethers.Log);
    },
    rpc: {
      async getBlockNumber() {
        calls.blockNumber++;
        return chain.head;
      },
      async getLogs(f: EvmLogsFilter) {
        calls.getLogs++;
        calls.ranges.push(`${f.fromBlock}-${f.toBlock}:${f.address.length}`);
        if (chain.failGetLogs > 0) {
          chain.failGetLogs--;
          throw new TypeError("fetch failed");
        }
        if (f.toBlock - f.fromBlock + 1 > chain.maxRange) throw new Error(`Log response size exceeded. You can make eth_getLogs requests with up to a ${chain.maxRange} block range.`);
        const wanted = new Set(f.address.map((a) => a.toLowerCase()));
        return logs.filter((l) => wanted.has(l.address.toLowerCase()) && l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock);
      },
      async getBlock() {
        return { timestamp: 1_700_000_000 };
      },
    },
  };
  return chain;
}

function memoryDb() {
  const checkpoints = new Map<string, number>();
  const rows = new Map<string, unknown>();
  return {
    checkpoints,
    rows,
    async saveSignature(a: NewSignature) {
      rows.set(`${a.rede}|${a.hash_sha256}`, a);
    },
    async saveSignatureV2(r: { rede: string; tx_hash: string; log_index: number }) {
      rows.set(`v2|${r.tx_hash}|${r.log_index}`, r);
    },
    async saveEtrEvent(r: { tx_hash: string; log_index: number }) {
      rows.set(`etr|${r.tx_hash}|${r.log_index}`, r);
    },
    readCheckpoint: async (s: string, fb: number) => checkpoints.get(s) ?? fb,
    async saveCheckpoints(ss: string[], b: number) {
      for (const s of ss) checkpoints.set(s, b);
    },
  };
}

function participant(label: string, idx: { cycle(): Promise<{ saved: number; upToDate: boolean }>; plan(h: number): ReturnType<ChainParticipant["plan"] & {}> }): ChainParticipant {
  return {
    label,
    plan: (h) => idx.plan(h),
    cycle: async () => {
      const r = await idx.cycle();
      return { found: r.saved, upToDate: r.upToDate };
    },
  };
}

(async () => {
  // ── 1. HyperEVM-like chain: v1 signatures + v2, one tick = 1 head + 1 getLogs ──
  {
    const chain = fakeChain();
    const db = memoryDb();
    const shared = createSharedEvmRpc(chain.rpc);
    const v1 = createEvmSignatureIndexer({
      network: "hyperevm-testnet",
      source: "hyperevm-testnet-assinaturas",
      rpc: shared,
      db,
      address: SIG,
      deployBlock: 900,
      chunk: 10_000,
      maxChunksPerCycle: 20,
      confirmations: 2,
      backoff,
      sleep,
    });
    const v2 = createEvmV2Indexer({
      network: "hyperevm-testnet",
      source: "hyperevm-testnet-v2",
      rpc: shared,
      db,
      registry: V2,
      registryV3: V3,
      etr: ETR,
      deployBlock: 900,
      chunk: 10_000,
      maxChunksPerCycle: 20,
      confirmations: 2,
      backoff,
      sleep,
    });
    await v1.start();
    await v2.start();
    const tick = createChainTick({ network: "hyperevm-testnet", participants: [participant("v1", v1), participant("v2", v2)], rpc: shared, maxBlockRange: 10_000 });

    chain.document(SIG, 950, "a");
    chain.document(SIG, 997, "b");
    const r1 = await tick();
    check(chain.calls.blockNumber === 1 && chain.calls.getLogs === 1, `tick 1: 1 eth_blockNumber + 1 eth_getLogs for 2 sources (${chain.calls.blockNumber}/${chain.calls.getLogs})`);
    check(chain.calls.ranges[0] === "900-998:4", `the shared request covers both sources' ranges and all 4 addresses (${chain.calls.ranges[0]})`);
    check(r1.found === 2 && r1.upToDate && v1.checkpoint === 998 && v2.checkpoint === 998, "both sources at head − 2, the 2 documents saved");

    for (let i = 0; i < 5; i++) {
      chain.head += 300; // an idle tick at 5 min on a ~1 block/s chain
      await tick();
    }
    check(chain.calls.blockNumber === 6 && chain.calls.getLogs === 6, `5 idle ticks: still 1 + 1 per tick (${chain.calls.blockNumber}/${chain.calls.getLogs})`);
    check(shared.stats.served === 12, `every source request answered from the prefetch (${shared.stats.served})`);

    const before = chain.calls.getLogs;
    await tick();
    check(chain.calls.getLogs === before && chain.calls.blockNumber === 7, "no new block: the head read only, no eth_getLogs");

    // A source far behind: no shared request, each catches up alone, then they line up.
    db.checkpoints.set("hyperevm-testnet-v2", 0);
    const late = createEvmV2Indexer({
      network: "hyperevm-testnet",
      source: "hyperevm-testnet-v2",
      rpc: shared,
      db,
      registry: V2,
      etr: ETR,
      deployBlock: 1,
      chunk: 10_000,
      maxChunksPerCycle: 20,
      confirmations: 2,
      backoff,
      sleep,
    });
    await late.start();
    const tick2 = createChainTick({ network: "hyperevm-testnet", participants: [participant("v1", v1), participant("v2", late)], rpc: shared, maxBlockRange: 10_000 });
    chain.head += 30;
    chain.calls.ranges.length = 0;
    await tick2();
    check(late.checkpoint === chain.head - 2 && v1.checkpoint === chain.head - 2, `the lagging source caught up in 10,000-block ranges (${chain.calls.ranges.join(" ")})`);
    check(chain.calls.ranges.every((r) => Number(r.split(/[-:]/)[1]) - Number(r.split(/[-:]/)[0]) + 1 <= 10_000), "no request above the range cap");
    const n = chain.calls.getLogs;
    chain.head += 30;
    await tick2();
    check(chain.calls.getLogs === n + 1, "lined up again: back to one eth_getLogs per tick");

    // One failing source does not stop the other, and the tick is not "failed".
    const broken: ChainParticipant = { label: "broken", cycle: async () => { throw new Error("boom"); } };
    const tick3 = createChainTick({ network: "hyperevm-testnet", participants: [broken, participant("v1", v1)], rpc: shared, maxBlockRange: 10_000 });
    chain.head += 30;
    chain.document(SIG, chain.head - 5, "after-broken");
    const r3 = await tick3();
    check(!r3.failed && r3.found === 1, "a throwing source is skipped; the other still saves, the tick is not failed");
    const r4 = await createChainTick({ network: "x", participants: [broken] })();
    check(r4.failed, "the tick is failed only when every source failed");

    // A shared request refused: each source falls back to its own adaptive ranges.
    chain.head += 50;
    chain.failGetLogs = 1;
    const r5 = await tick();
    check(!r5.failed && v1.checkpoint === chain.head - 2, "shared eth_getLogs failed: the sources read their own range the same tick");
  }

  // ── 2. Sepolia: the v1 batch (orchestrator + signatures) and sepolia-v2 share one request ──
  {
    const chain = fakeChain();
    const db = {
      ...memoryDb(),
      loadOfferings: async () => [],
      saveLedgerEntry: async () => {},
      saveOffering: async () => {},
      saveBackfill: async () => {},
    };
    const shared = createSharedEvmRpc(chain.rpc);
    const tokens = {
      currencyDecimals: async () => 6,
      currencySymbol: async () => "BRL",
      offeringCurrency: async () => ORCH,
      shareTokenDecimals: async () => 0,
      metadata: async () => ({ name: null, symbol: null, company: null }),
    };
    const v1 = createIndexer({
      rpc: shared,
      tokens: tokens as never,
      db: db as never,
      cfg: {
        blockRangeChunk: 10_000,
        backlogChunksPerCycle: 5,
        backlogIntervalMs: 0,
        backoff,
        startBlock: 899,
        startBlockSignatures: 899,
        startBlockOrchestrator: 900,
        orchestratorAddress: ORCH,
        signatureRegistryAddress: SEP_SIG,
        confirmations: 5,
      },
      sleep,
    });
    const v2 = createEvmV2Indexer({ network: "sepolia", source: "sepolia-v2", rpc: shared, db, registry: V2, etr: ETR, deployBlock: 900, chunk: 10_000, maxChunksPerCycle: 20, confirmations: 5, backoff, sleep });
    await v1.start();
    await v2.start();
    chain.document(SEP_SIG, 990, "sepolia-doc");
    const tick = createChainTick({
      network: "sepolia",
      participants: [
        { label: "v1", plan: (h) => v1.plan(h), cycle: async () => v1.cycle() },
        participant("v2", v2),
      ],
      rpc: shared,
      maxBlockRange: 10_000,
    });
    const r = await tick();
    check(chain.calls.blockNumber === 1 && chain.calls.getLogs === 1, `Sepolia: v1 batch + v2 = 1 eth_blockNumber + 1 eth_getLogs (${chain.calls.blockNumber}/${chain.calls.getLogs})`);
    check(r.found === 1 && v1.checkpoints.assinaturas === 995, "v1 batch: the document saved, checkpoint at head − 5 (confirmations from the profile)");
  }

  // ── 3. Solana cursor: until, idle, paging, slot guard ────────────────────────
  {
    // 2,500 signatures in slots 1..2500, newest first, like getSignaturesForAddress.
    const all: SignatureInfo[] = Array.from({ length: 2500 }, (_, i) => ({ signature: `s${i + 1}`, slot: i + 1, err: null }));
    const seen: SignaturePageOptions[] = [];
    const node = async (o: SignaturePageOptions) => {
      seen.push(o);
      let list = [...all].reverse();
      if (o.before) list = list.slice(list.findIndex((s) => s.signature === o.before) + 1);
      if (o.until) list = list.slice(0, list.findIndex((s) => s.signature === o.until));
      return list.slice(0, o.limit);
    };
    const first = await listNewSignatures(node, { slot: 0, lastSignature: null });
    check(first.length === 2500 && first[0].slot === 1 && first[2499].slot === 2500, "first run: every signature, oldest first");
    check(seen.length === 3 && seen[1].before === "s1501" && seen[2].before === "s501", "paged with `before` while pages are full (1000, 1000, 500)");
    const newest = newestOf(first)!;
    check(newest.signature === "s2500" && newest.slot === 2500, "the newest signature and slot are the next cursor");

    seen.length = 0;
    const idle = await listNewSignatures(node, { slot: newest.slot, lastSignature: newest.signature });
    check(idle.length === 0 && seen.length === 1 && seen[0].until === "s2500", "idle poll: one call with until = last processed, empty page");

    all.push({ signature: "s2501", slot: 2501, err: null }, { signature: "s2502", slot: 2501, err: { InstructionError: [] } });
    seen.length = 0;
    const next = await listNewSignatures(node, { slot: newest.slot, lastSignature: newest.signature });
    check(next.map((s) => s.signature).join(",") === "s2501,s2502" && seen.length === 1, "two new transactions (one failed on-chain): one call, oldest first");

    // A node that ignores `until`: the slot guard still stops at the cursor.
    const deaf = async (o: SignaturePageOptions) => node({ ...o, until: undefined });
    const guarded = await listNewSignatures(deaf, { slot: 2500, lastSignature: "s2500" });
    check(guarded.length === 2, "until ignored by the node: the slot guard stops at the checkpoint, nothing re-read");
    const noSig = await listNewSignatures(node, { slot: 2499, lastSignature: null });
    check(noSig.length === 3 && noSig[0].signature === "s2500", "no stored signature (before migration 017): the slot cursor alone");
  }

  // ── 4. Exchange Solana source: passes until and stores the signature ────────
  {
    const params: Record<string, unknown>[] = [];
    const saves: [number, string | undefined][] = [];
    const sigs = [{ signature: "x2", slot: 600, err: { failed: true } }, { signature: "x1", slot: 590, err: { failed: true } }];
    const rpc = async <T,>(method: string, p: unknown[]): Promise<T> => {
      if (method === "getSlot") return 1000 as T;
      if (method === "getSignaturesForAddress") {
        const o = p[1] as Record<string, unknown>;
        params.push(o);
        return (o.until === "x2" ? [] : sigs) as T;
      }
      throw new Error(`unexpected ${method}`);
    };
    let stored: string | null = null;
    let cursor = 500;
    const db: ExchangeDb = {
      saveSettlements: async () => {},
      readCursor: async () => cursor,
      readLastSignature: async () => stored,
      async saveCursor(_s, v, sig) {
        saves.push([v, sig]);
        cursor = v;
        if (sig !== undefined) stored = sig;
      },
    };
    const cfg = { kind: "solana" as const, network: "solana-devnet" as const, source: "exchange-solana-devnet", enabled: true, missing: [], rpcRefusal: null, rpcVariable: "EXCHANGE_SOLANA_RPC_URL", rpcUrl: "mock://", programId: "11111111111111111111111111111111", startSlot: 1, pollIntervalMs: 1, idleMaxMs: 1 };
    const src = createSolanaSettlementSource({ cfg, rpc, db, backoff, sleep });
    await src.start();
    await src.cycle();
    check(params[0].until === undefined && params[0].commitment === "finalized", "Exchange Solana, first run: no until yet");
    check(saves.some(([v, s]) => v === 600 && s === "x2"), "the newest signature is stored with its slot");
    check(saves.some(([v, s]) => v === 850 && s === undefined) && stored === "x2", "the quiet-slot advance keeps the stored signature");
    const restarted = createSolanaSettlementSource({ cfg, rpc, db, backoff, sleep });
    await restarted.start();
    await restarted.cycle();
    check(params[1].until === "x2", "after a restart the next poll asks only for signatures newer than x2");
  }

  console.log(failures === 0 ? "\nchain: all checks passed" : `\nchain: ${failures} FAILURE(S)`);
  if (failures) process.exit(1);
})();
