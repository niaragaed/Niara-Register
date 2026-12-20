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
 */

export type EvmLogsFilter = { address: string[]; fromBlock: number; toBlock: number };

export type BaseEvmRpc = {
  getBlockNumber(): Promise<number>;
  getLogs(filter: EvmLogsFilter): Promise<ethers.Log[]>;
  getBlock(block: number): Promise<{ timestamp: number } | null>;
};

export type SharedEvmRpc = BaseEvmRpc & {
  tick(): void;
  prefetch(addresses: string[], from: number, to: number): Promise<void>;
  /** RPC calls actually sent and getLogs answered from the prefetch, since start. */
  readonly stats: { blockNumber: number; getLogs: number; getBlock: number; served: number };
};

export function createSharedEvmRpc(raw: BaseEvmRpc): SharedEvmRpc {
  let head: Promise<number> | null = null;
  let cache: { from: number; to: number; addresses: Set<string>; logs: ethers.Log[] } | null = null;
  const stats = { blockNumber: 0, getLogs: 0, getBlock: 0, served: 0 };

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
      stats.getLogs++;
      const logs = await raw.getLogs({ address: [...set], fromBlock: from, toBlock: to });
      cache = { from, to, addresses: set, logs };
    },
    async getLogs(filter) {
      if (covers(filter)) {
        stats.served++;
        const wanted = new Set(filter.address.map((a) => a.toLowerCase()));
        return cache!.logs.filter(
          (l) => wanted.has(l.address.toLowerCase()) && l.blockNumber >= filter.fromBlock && l.blockNumber <= filter.toBlock,
        );
      }
      stats.getLogs++;
      return raw.getLogs(filter);
    },
    getBlock(block) {
      stats.getBlock++;
      return raw.getBlock(block);
    },
  };
}
