import type { ethers } from "ethers";

/**
 * One EVM chain's RPC, shared by every Register source on that chain (the
 * Sepolia v1 batch and sepolia-v2; <network>-assinaturas and <network>-v2), so
 * a tick costs one eth_blockNumber and one eth_getLogs for the whole chain
 * instead of one of each per source.
 *
 * - `tick()` starts a tick: forgets the head and the prefetched logs.
 * - `getBlockNumber()` reads the head once per tick; every source gets the
 *   same value (a failed read is not remembered, so a retry asks again).
 * - `prefetch(addresses, from, to)` runs ONE eth_getLogs for the union of the
 *   sources' addresses over the union of their next ranges (chain-loop.ts plans it).
 * - `getLogs(filter)` answers from the prefetched logs when the filter's range
 *   and addresses are inside them (no RPC call), and asks the node otherwise
 *   (a lagging source catching up, a new offering's backfill).
 *
 * Sources keep their own logic, checkpoints and adaptive ranges unchanged:
 * the sharing is invisible to them.
 *
 * Overlap window (`overlapBlocks`): every request also re-reads that many
 * blocks below its start, in the same call (no extra CU). From that part only
 * the logs not delivered before (or now in another block) go back to the
 * source, whose writes are idempotent anyway; logs it already handled are not
 * handed back, so they cause no second write and do not count as new events.
 * A node behind the one that gave the head can return a range without its
 * newest logs; the next tick's overlap reads them, so they are not lost.
 *
 * Reorg detection: logs seen in the last few overlap windows are remembered
 * (transaction + content → block hash). When a later read of the same blocks
 * returns one of them under another block hash, the chain reorganised below
 * the cursor: it is logged and counted (`stats.reorgs`).
 * A remembered log that is simply absent is logged as "not returned again"
 * (a reorg that dropped it, or a lagging node) and counted apart. Rows are
 * never deleted on one node's word: the confirmation depth keeps this rare,
 * and the log line names the transactions to check.
 */

export type EvmLogsFilter = { address: string[]; fromBlock: number; toBlock: number };

export type BaseEvmRpc = {
  getBlockNumber(): Promise<number>;
  getLogs(filter: EvmLogsFilter): Promise<ethers.Log[]>;
  getBlock(block: number): Promise<{ timestamp: number } | null>;
};

export type ReorgStats = { reorgs: number; missing: number; lastReorg: { at: string; block: number; transactions: string[] } | null };

export type SharedEvmRpc = BaseEvmRpc & {
  tick(): void;
  prefetch(addresses: string[], from: number, to: number): Promise<void>;
  /** Blocks re-read below every request (0 = none). */
  readonly overlapBlocks: number;
  /** RPC calls actually sent, getLogs answered from the prefetch, and reorgs seen, since start. */
  readonly stats: { blockNumber: number; getLogs: number; getBlock: number; served: number } & ReorgStats;
};

export function createSharedEvmRpc(
  raw: BaseEvmRpc,
  options: { network?: string; overlapBlocks?: number; maxBlockRange?: number; now?: () => Date } = {},
): SharedEvmRpc {
  const label = options.network ?? "evm";
  const overlap = Math.max(0, Math.floor(options.overlapBlocks ?? 0));
  const maxRange = options.maxBlockRange ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? (() => new Date());
  let head: Promise<number> | null = null;
  let cache: { from: number; to: number; addresses: Set<string>; logs: ethers.Log[]; novel: Set<string> } | null = null;
  const stats = { blockNumber: 0, getLogs: 0, getBlock: 0, served: 0, reorgs: 0, missing: 0, lastReorg: null as ReorgStats["lastReorg"] };
  /** identity → where it was seen; only logs in recent blocks. */
  const seen = new Map<string, { block: number; blockHash: string; address: string; tx: string }>();

  const identity = (l: ethers.Log) => `${l.transactionHash}|${l.address.toLowerCase()}|${l.topics.join(",")}|${l.data}`;

  /** The start of a request with the overlap below it, unless that would exceed the range cap. */
  function widen(from: number, to: number): number {
    const wide = Math.max(0, from - overlap);
    return to - wide + 1 <= maxRange ? wide : from;
  }

  /**
   * Compares a fresh read of [from, to] (for `addresses`) with what was seen
   * there before, then remembers it. Returns the identities that are new or
   * moved to another block.
   */
  function audit(addresses: Set<string>, from: number, to: number, logs: ethers.Log[]): Set<string> {
    const novel = new Set<string>();
    if (overlap === 0) return novel;
    for (const l of logs) {
      const before = seen.get(identity(l));
      if (!before || (l.blockHash && before.blockHash && before.blockHash !== l.blockHash)) novel.add(identity(l));
    }
    const fresh = new Map(logs.map((l) => [identity(l), l]));
    const moved: string[] = [];
    const gone: string[] = [];
    let lowest = Number.POSITIVE_INFINITY;
    for (const [id, old] of seen) {
      if (old.block < from || old.block > to || !addresses.has(old.address)) continue;
      const latest = fresh.get(id);
      if (!latest) {
        gone.push(old.tx);
        seen.delete(id);
      } else if (latest.blockHash && old.blockHash && latest.blockHash !== old.blockHash) {
        moved.push(old.tx);
        lowest = Math.min(lowest, old.block);
      }
    }
    if (moved.length > 0) {
      stats.reorgs++;
      stats.lastReorg = { at: now().toISOString(), block: lowest, transactions: [...new Set(moved)] };
      console.warn(`[indexer] ${label}: REORG below the cursor at block ${lowest}: ${moved.length} log(s) now in another block (${[...new Set(moved)].join(", ")}); rows are idempotent, check these transactions`);
    }
    if (gone.length > 0) {
      stats.missing += gone.length;
      console.warn(`[indexer] ${label}: ${gone.length} log(s) seen before were not returned again in ${from}–${to} (a reorg that dropped them, or a lagging node): ${[...new Set(gone)].join(", ")}`);
    }
    for (const l of logs) seen.set(identity(l), { block: l.blockNumber, blockHash: l.blockHash ?? "", address: l.address.toLowerCase(), tx: l.transactionHash });
    const keepFrom = to - 4 * overlap;
    for (const [id, v] of seen) if (v.block < keepFrom) seen.delete(id);
    return novel;
  }

  async function fetchLogs(addresses: string[], from: number, to: number): Promise<{ logs: ethers.Log[]; novel: Set<string> }> {
    stats.getLogs++;
    const logs = await raw.getLogs({ address: addresses, fromBlock: from, toBlock: to });
    return { logs, novel: audit(new Set(addresses.map((a) => a.toLowerCase())), from, to, logs) };
  }

  /** The logs of [from, to] for `addresses`, plus the new or moved ones of the overlap below `from`. */
  function deliver(logs: ethers.Log[], novel: Set<string>, addresses: string[], start: number, from: number, to: number): ethers.Log[] {
    const wanted = new Set(addresses.map((a) => a.toLowerCase()));
    return logs.filter(
      (l) => wanted.has(l.address.toLowerCase()) && l.blockNumber >= start && l.blockNumber <= to && (l.blockNumber >= from || novel.has(identity(l))),
    );
  }

  function covers(filter: EvmLogsFilter): boolean {
    return (
      cache !== null &&
      filter.fromBlock >= cache.from &&
      filter.toBlock <= cache.to &&
      filter.address.every((a) => cache!.addresses.has(a.toLowerCase()))
    );
  }

  return {
    stats,
    overlapBlocks: overlap,
    tick() {
      head = null;
      cache = null;
    },
    getBlockNumber() {
      if (!head) {
        stats.blockNumber++;
        head = raw.getBlockNumber().catch((error) => {
          head = null;
          throw error;
        });
      }
      return head;
    },
    async prefetch(addresses, from, to) {
      cache = null;
      if (from > to || addresses.length === 0) return;
      const set = new Set(addresses.map((a) => a.toLowerCase()));
      const start = widen(from, to);
      const { logs, novel } = await fetchLogs([...set], start, to);
      cache = { from: start, to, addresses: set, logs, novel };
    },
    async getLogs(filter) {
      const start = widen(filter.fromBlock, filter.toBlock);
      if (covers({ ...filter, fromBlock: start })) {
        stats.served++;
        return deliver(cache!.logs, cache!.novel, filter.address, start, filter.fromBlock, filter.toBlock);
      }
      const { logs, novel } = await fetchLogs(filter.address, start, filter.toBlock);
      return deliver(logs, novel, filter.address, start, filter.fromBlock, filter.toBlock);
    },
    getBlock(block) {
      stats.getBlock++;
      return raw.getBlock(block);
    },
  };
}
