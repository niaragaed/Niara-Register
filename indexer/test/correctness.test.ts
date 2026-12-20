/**
 * No missed and no duplicated events (chain-rpc.ts overlap and reorg audit,
 * chain-loop.ts schedule, solana-cursor.ts), with in-memory chains and
 * databases only:
 *
 * - restart in the middle of a range: resumes from the checkpoint, nothing lost, nothing twice;
 * - a node that lags behind the head: the overlap window reads the missed log on the next tick;
 * - a reorg below the cursor: detected and counted, no duplicate row; a dropped log is reported;
 * - idle backoff, then a burst, through the real chain loop;
 * - a refused range: split down to the provider's stated limit, no gap;
 * - Solana pagination with `until` across pages and a restart.
 */
import { ethers } from "ethers";
import { REGISTRO_ASSINATURAS_ABI } from "../abi";
import type { NewSignature } from "../db";
import { createEvmSignatureIndexer } from "../evm-signatures";
import { createSharedEvmRpc, type BaseEvmRpc, type EvmLogsFilter } from "../chain-rpc";
import { createChainTick, runChainLoop, type ChainParticipant } from "../chain-loop";
import { listNewSignatures, newestOf, type SignatureInfo, type SignaturePageOptions } from "../solana-cursor";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

const CONTRACT = "0x1111111111111111111111111111111111111111";
const PERSON = "0x4369000000000000000000000000000000035dc0";
const iface = new ethers.Interface(REGISTRO_ASSINATURAS_ABI);
const backoff = { attempts: 3, baseMs: 1, capMs: 1 };
const sleep = async () => {};

type Chain = {
  head: number;
  /** Highest block the node serving eth_getLogs knows (a lagging node), or null. */
  logsHead: number | null;
  maxRange: number;
  logs: ethers.Log[];
  requests: EvmLogsFilter[];
  add(block: number, name: string): ethers.Log;
  rpc: BaseEvmRpc;
};

function chain(head: number): Chain {
  let seq = 0;
  const c: Chain = {
    head,
    logsHead: null,
    maxRange: 10_000,
    logs: [],
    requests: [],
    add(block, name) {
      const { topics, data } = iface.encodeEventLog("DocumentoRegistrado", [ethers.id(name), PERSON, name, "ata", 1_700_000_000 + block]);
      const log = {
        address: CONTRACT,
        blockNumber: block,
        blockHash: ethers.id(`block-${block}-a`),
        index: 0,
        transactionHash: ethers.zeroPadValue(ethers.toBeHex(++seq), 32),
        topics,
        data,
      } as unknown as ethers.Log;
      c.logs.push(log);
      return log;
    },
    rpc: {
      getBlockNumber: async () => c.head,
      async getLogs(f) {
        c.requests.push(f);
        if (f.toBlock - f.fromBlock + 1 > c.maxRange) {
          throw new Error(`Log response size exceeded. You can make eth_getLogs requests with up to a ${c.maxRange} block range.`);
        }
        const top = Math.min(f.toBlock, c.logsHead ?? f.toBlock);
        return c.logs.filter((l) => f.address.includes(l.address.toLowerCase()) && l.blockNumber >= f.fromBlock && l.blockNumber <= top);
      },
      getBlock: async () => ({ timestamp: 1 }),
    },
  };
  return c;
}

/** Insert-or-ignore on (rede, hash_sha256), like the real upsert. */
function memoryDb() {
  const rows = new Map<string, NewSignature>();
  const checkpoints = new Map<string, number>();
  let attempts = 0;
  let failOn = -1;
  return {
    rows,
    checkpoints,
    get attempts() {
      return attempts;
    },
    failOnAttempt(n: number) {
      failOn = n;
    },
    async saveSignature(a: NewSignature) {
      if (++attempts === failOn) throw new Error("connection reset (simulated crash mid-range)");
      const k = `${a.rede}|${a.hash_sha256}`;
      if (!rows.has(k)) rows.set(k, a);
    },
    readCheckpoint: async (s: string, fb: number) => checkpoints.get(s) ?? fb,
    async saveCheckpoints(ss: string[], b: number) {
      for (const s of ss) checkpoints.set(s, b);
    },
  };
}

function source(rpc: BaseEvmRpc, db: ReturnType<typeof memoryDb>, chunk = 10_000) {
  return createEvmSignatureIndexer({
    network: "hyperevm-testnet",
    source: "hyperevm-testnet-assinaturas",
    rpc,
    db,
    address: CONTRACT,
    deployBlock: 1000,
    chunk,
    maxChunksPerCycle: 20,
    confirmations: 2,
    backoff,
    sleep,
  });
}

function asParticipant(idx: ReturnType<typeof source>): ChainParticipant {
  return {
    label: "hyperevm-testnet",
    plan: (h) => idx.plan(h),
    cycle: async () => {
      const r = await idx.cycle();
      return { found: r.saved, upToDate: r.upToDate };
    },
  };
}

(async () => {
  // ── 1. restart in the middle of a range ─────────────────────────────────────
  {
    const c = chain(1500);
    const db = memoryDb();
    for (const b of [1100, 1200, 1300]) c.add(b, `doc-${b}`);
    db.failOnAttempt(2); // the process dies while writing the second row of the range
    const first = source(c.rpc, db);
    await first.start();
    let threw = false;
    try {
      await first.cycle();
    } catch {
      threw = true;
    }
    check(threw && db.checkpoints.get("hyperevm-testnet-assinaturas") === undefined, "crash mid-range: the checkpoint did not move past the unwritten rows");
    const restarted = source(c.rpc, db); // a new process
    await restarted.start();
    const r = await restarted.cycle();
    check(restarted.checkpoint === 1498 && r.upToDate, "restart: resumes from the stored checkpoint up to head − 2");
    check(db.rows.size === 3, `all 3 documents present after the restart (${db.rows.size})`);
    check(c.requests.every((f) => f.fromBlock === 1000), "the restart re-read only the unfinished range (from the checkpoint), no rescan from genesis");
    const again = await restarted.cycle();
    check(again.saved === 0 && db.rows.size === 3, "nothing written twice");
  }

  // ── 2. a lagging node: the overlap reads the missed log on the next tick ─────
  for (const overlap of [0, 60]) {
    const c = chain(2000);
    const db = memoryDb();
    const shared = createSharedEvmRpc(c.rpc, { network: "hyperevm-testnet", overlapBlocks: overlap, maxBlockRange: 10_000 });
    const idx = source(shared, db);
    await idx.start();
    const tick = createChainTick({ network: "hyperevm-testnet", participants: [asParticipant(idx)], rpc: shared, maxBlockRange: 10_000 });
    await tick();
    c.add(2010, "late");
    c.head = 2030;
    c.logsHead = 2005; // the eth_getLogs node is 25 blocks behind the head node
    await tick();
    const advanced = idx.checkpoint === 2028;
    c.logsHead = null; // it catches up
    c.head = 2060;
    await tick();
    const got = [...db.rows.values()].some((r) => r.documento_nome === "late");
    if (overlap === 0) check(advanced && !got, "without overlap: the log the lagging node left out is lost (the failure mode)");
    else check(advanced && got, "with a 60-block overlap: the same log is read on the next tick, not lost");
  }

  // ── 3. reorg below the cursor ───────────────────────────────────────────────
  {
    const c = chain(3000);
    const db = memoryDb();
    const shared = createSharedEvmRpc(c.rpc, { network: "hyperevm-testnet", overlapBlocks: 60, maxBlockRange: 10_000, now: () => new Date("2026-12-20T00:00:00Z") });
    const idx = source(shared, db);
    await idx.start();
    const tick = createChainTick({ network: "hyperevm-testnet", participants: [asParticipant(idx)], rpc: shared, maxBlockRange: 10_000 });
    const moved = c.add(2990, "reorged");
    const dropped = c.add(2991, "dropped");
    await tick();
    check(db.rows.size === 2, "two documents saved before the reorg");
    (moved as { blockHash: string }).blockHash = ethers.id("block-2990-b"); // the same transaction, now in a sibling block
    c.logs.splice(c.logs.indexOf(dropped), 1);
    c.head = 3020;
    await tick();
    check(shared.stats.reorgs === 1 && shared.stats.lastReorg?.block === 2990, "the reorg is detected at block 2990 and counted");
    check(shared.stats.lastReorg?.transactions[0] === moved.transactionHash, "the log line names the moved transaction");
    check(shared.stats.missing === 1, "the log that disappeared is reported as not returned again");
    check(db.rows.size === 2 && db.attempts === 3, `no duplicate row: the moved log re-upserted onto the same key (${db.rows.size} rows, ${db.attempts} writes)`);
    c.head = 3200;
    await tick();
    check(shared.stats.reorgs === 1, "outside the overlap window nothing is re-checked, no repeated alert");
    const writes = db.attempts;
    c.add(3195, "fresh");
    c.head = 3215; // 3195 is now inside the next tick's overlap
    const r1 = await tick();
    c.head = 3230;
    const r2 = await tick();
    check(r1.found === 1 && r2.found === 0 && db.attempts === writes + 1, "a log already delivered is not handed back from the overlap: one write, and it does not reset the idle backoff");
  }

  // ── 4. idle backoff, then a burst, through the chain loop ───────────────────
  {
    const found = [0, 0, 0, 0, 0, 0, 2, 0, 0];
    const waits: number[] = [];
    let i = 0;
    await runChainLoop(
      { pollIntervalMs: 30_000, idleMaxMs: 300_000 },
      async () => ({ found: found[i++] ?? 0, upToDate: true, failed: false }),
      async (ms) => {
        waits.push(ms);
      },
      { shouldStop: () => i >= found.length },
    );
    check(waits.join(",") === "30000,60000,120000,240000,300000,300000,30000,30000,60000", `idle 30 s → 5 min, a burst back to 30 s (${waits.join(",")})`);
    const ticksPerDayIdle = 86_400_000 / 300_000;
    check(ticksPerDayIdle === 288, "idle steady state: 288 ticks/day per chain (F1 projection)");
  }

  // ── 5. a refused range is split down to the provider's limit, no gap ────────
  {
    const c = chain(10_000);
    c.maxRange = 2000; // a provider tighter than the profile's 10,000
    const db = memoryDb();
    for (const b of [1000, 2999, 3000, 9997]) c.add(b, `r-${b}`);
    const shared = createSharedEvmRpc(c.rpc, { network: "hyperevm-testnet", overlapBlocks: 0, maxBlockRange: 10_000 });
    const idx = source(shared, db);
    await idx.start();
    const r = await createChainTick({ network: "hyperevm-testnet", participants: [asParticipant(idx)], rpc: shared, maxBlockRange: 10_000 })();
    const ok = c.requests.filter((f) => f.toBlock - f.fromBlock + 1 <= 2000);
    const contiguous = ok.every((f, k) => k === 0 || f.fromBlock === ok[k - 1].toBlock + 1);
    check(!r.failed && idx.checkpoint === 9998, `refused at 9,000 blocks: split to the stated 2,000 and finished (${ok.length} ranges)`);
    check(contiguous && ok[0].fromBlock === 1000 && ok[ok.length - 1].toBlock === 9998, "the accepted ranges are contiguous: no gap");
    check(db.rows.size === 4 && db.attempts === 4, "every event once");
  }

  // ── 6. Solana pagination with until, across pages and a restart ─────────────
  {
    const ledger: SignatureInfo[] = Array.from({ length: 10 }, (_, k) => ({ signature: `t${k + 1}`, slot: 100 + k, err: null }));
    const calls: SignaturePageOptions[] = [];
    const node = async (o: SignaturePageOptions) => {
      calls.push(o);
      let list = [...ledger].reverse();
      if (o.before) list = list.slice(list.findIndex((s) => s.signature === o.before) + 1);
      if (o.until) list = list.slice(0, list.findIndex((s) => s.signature === o.until));
      return list.slice(0, o.limit);
    };
    const run1 = await listNewSignatures(node, { slot: 0, lastSignature: null }, 4);
    const cursor = newestOf(run1)!;
    ledger.push(...Array.from({ length: 9 }, (_, k) => ({ signature: `t${k + 11}`, slot: 110 + k, err: null })));
    calls.length = 0;
    const run2 = await listNewSignatures(node, { slot: cursor.slot, lastSignature: cursor.signature }, 4); // after a restart
    check(run2.length === 9 && run2[0].signature === "t11" && run2[8].signature === "t19", "9 new signatures over 3 pages, oldest first");
    check(calls.length === 3 && calls.every((o) => o.until === "t10") && calls[1].before === "t16" && calls[2].before === "t12", "every page carries until = t10, and before pages down");
    const all = [...run1, ...run2].map((s) => s.signature);
    check(new Set(all).size === 19 && all.length === 19, "across the restart: 19 signatures, none twice, none missed");
  }

  console.log(failures === 0 ? "\ncorrectness: all checks passed" : `\ncorrectness: ${failures} FAILURE(S)`);
  if (failures) process.exit(1);
})();
