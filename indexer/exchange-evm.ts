import type { EvmExchangeConfig, SettlementContract } from "./exchange-config";
import type { ExchangeDb, SettlementRow } from "./exchange-db";
import {
  decodeErc20Decimals,
  decodeErc20Symbol,
  decodeEvmSettlements,
  FEE_RECORDED_TOPIC,
  lotsAndPrice,
  SETTLED_TOPIC,
  type RawLog,
} from "./exchange-decode";
import type { JsonRpc } from "./exchange-rpc";
import { createChunkController, fetchAdaptive } from "./chunking";
import { isRateLimit, withBackoff, type BackoffOptions } from "./rate-limit";

/**
 * One EVM network's Exchange settlement source.
 *
 * Each cycle scans from the stored cursor up to the safe head: the RPC's
 * `finalized` block, or latest − confirmations where the tag is not supported
 * (or the network is configured for depth). One eth_getLogs per range covers
 * `Settled` from every NiaraSettlement of the network that still needs those
 * blocks and the CashbackDistributor's `FeeRecorded` (topic0 OR filter, one
 * address array). The cursors are saved after each range, so a stop in the
 * middle resumes there.
 *
 * Several settlement contracts (cfg.settlements: the retired one and its
 * redeploy, R2): each has its own checkpoint, `exchange-<network>@<address>`
 * = the last block read from it, and is read only between its start block and
 * its optional end block. The network cursor (`exchange-<network>`, what the
 * API's lag and a rollback read) is the lowest checkpoint among the contracts
 * still being read, so every block below it was read for every contract. A
 * contract added later than its start block is read from its start block in
 * the same ranges (only it and the distributor are asked for blocks the others
 * already covered): no gap at the switch, and the unique
 * (network, tx_hash, log_index) key keeps a re-read from duplicating a row.
 *
 * Backfill throughput: one cycle keeps fetching ranges until the cursor is
 * within the finality depth of the head, `cycleBudgetMs` is spent, or the
 * optional `maxRangesPerCycle` cap is reached (not one range per poll).
 *
 * Adaptive ranges (chunking.ts): the range doubles after a run of successes up
 * to maxBlockRange, and is halved (never below minBlockRange) when the RPC
 * refuses it: block-range cap, too many results, response size or a provider
 * timeout. Every N ranges the source logs the cursor, the head, blocks/s and
 * an ETA.
 */

/** Doublings happen after this many consecutive successful ranges. */
const GROW_AFTER = 3;

/** registro_checkpoints.fonte of one settlement contract of a network. */
export function contractSource(source: string, address: string): string {
  return `${source}@${address.toLowerCase()}`;
}

/** Safe head: the RPC's `finalized` block, or latest − confirmations. Shared with the API's lag figure. */
export async function readSafeHead(
  cfg: Pick<EvmExchangeConfig, "finality" | "confirmations" | "network">,
  rpc: JsonRpc,
  net: <T>(fn: () => Promise<T>, context: string) => Promise<T> = (fn) => fn(),
  onNoFinalizedTag?: () => void,
): Promise<number> {
  if (cfg.finality === "finalized") {
    try {
      const block = await net(() => rpc<{ number: string } | null>("eth_getBlockByNumber", ["finalized", false]), "finalized block");
      if (block?.number) return Number(BigInt(block.number));
    } catch (error) {
      if (isRateLimit(error)) throw error;
    }
    onNoFinalizedTag?.();
  }
  const latest = Number(BigInt(await net(() => rpc<string>("eth_blockNumber", []), "eth_blockNumber")));
  return latest - cfg.confirmations;
}

export function createEvmSettlementSource(deps: {
  cfg: EvmExchangeConfig;
  rpc: JsonRpc;
  db: ExchangeDb;
  backoff: Omit<BackoffOptions, "sleep">;
  sleep: (ms: number) => Promise<void>;
  /** Clock in ms; injectable for the time budget and the blocks/s figure. */
  now?: () => number;
}) {
  const { cfg, rpc, db } = deps;
  const now = deps.now ?? Date.now;
  const options: BackoffOptions = { ...deps.backoff, sleep: deps.sleep };
  const net = <T,>(fn: () => Promise<T>, context: string) => withBackoff(fn, `exchange ${cfg.network}: ${context}`, options);
  const hex = (n: number) => `0x${n.toString(16)}`;

  /** Network cursor: every contract has been read up to here (or is retired below it). */
  let cursor = 0;
  /** Per contract: the last block read from it. */
  const covered = new Map<string, number>();
  const contracts = cfg.settlements;
  let lastHead = 0;
  const controller = createChunkController({ min: cfg.minBlockRange, max: cfg.maxBlockRange, growAfter: GROW_AFTER });
  let chunks = 0;
  let progressAt = { time: 0, block: 0 };
  let warnedNoFinalizedTag = false;
  const tokens = new Map<string, { symbol: string | null; decimals: number }>();

  const coveredOf = (c: SettlementContract) => covered.get(c.address)!;
  /** Still to be read: open-ended, or not yet read up to its end block. */
  const pending = () => contracts.filter((c) => c.endBlock === null || coveredOf(c) < c.endBlock);
  function networkCursor(): number {
    const open = pending();
    if (open.length > 0) return Math.min(...open.map(coveredOf));
    return Math.max(...contracts.map(coveredOf));
  }
  /** Contracts that still need some block of [from, to]: nothing at or below their checkpoint is asked again. */
  const neededIn = (to: number) => contracts.filter((c) => coveredOf(c) < Math.min(to, c.endBlock ?? Infinity));

  /**
   * Reads every checkpoint. A contract without one: the pre-R2 address
   * (EXCHANGE_<P>_SETTLEMENT) resumes from the network cursor, which covered
   * exactly that address; any other starts at its start block.
   */
  async function start(): Promise<void> {
    const stored = await db.readCursor(cfg.source, Number.NaN);
    const hasNetwork = !Number.isNaN(stored);
    covered.clear();
    for (const c of contracts) {
      const own = await db.readCursor(contractSource(cfg.source, c.address), Number.NaN);
      let value = c.startBlock - 1;
      if (!Number.isNaN(own)) value = own;
      else if (hasNetwork && c.address === cfg.legacySettlement) value = stored;
      value = Math.max(value, c.startBlock - 1);
      covered.set(c.address, value);
      if (Number.isNaN(own) && hasNetwork && value < stored) {
        console.log(`[exchange] ${cfg.network}: contract ${c.address} has no checkpoint yet: read from block ${c.startBlock} (${stored - value} blocks below the network cursor)`);
      }
    }
    cursor = networkCursor();
  }

  async function saveCursors(read: SettlementContract[]): Promise<void> {
    const cursors = [{ source: cfg.source, value: cursor }, ...read.map((c) => ({ source: contractSource(cfg.source, c.address), value: coveredOf(c) }))];
    if (db.saveCursors) await db.saveCursors(cursors);
    else for (const c of cursors) await db.saveCursor(c.source, c.value);
  }

  function safeHead(): Promise<number> {
    return readSafeHead(cfg, rpc, net, () => {
      if (warnedNoFinalizedTag) return;
      console.warn(`[exchange] ${cfg.network}: the RPC did not return a finalized block; using latest − ${cfg.confirmations}`);
      warnedNoFinalizedTag = true;
    });
  }
  async function token(address: string): Promise<{ symbol: string | null; decimals: number }> {
    const cached = tokens.get(address);
    if (cached) return cached;
    const call = (data: string) => net(() => rpc<string>("eth_call", [{ to: address, data }, "latest"]), `eth_call ${address.slice(0, 10)}`);
    const decimals = decodeErc20Decimals(await call("0x313ce567"));
    let symbol: string | null = null;
    try {
      symbol = decodeErc20Symbol(await call("0x95d89b41"));
    } catch (error) {
      if (isRateLimit(error)) throw error;
    }
    const meta = { symbol, decimals };
    tokens.set(address, meta);
    return meta;
  }

  async function blockTime(block: number): Promise<string> {
    const b = await net(() => rpc<{ timestamp: string } | null>("eth_getBlockByNumber", [hex(block), false]), `block ${block}`);
    if (!b?.timestamp) throw new Error(`block ${block} not found`);
    return new Date(Number(BigInt(b.timestamp)) * 1000).toISOString();
  }

  async function rowsFor(logs: RawLog[], read: SettlementContract[]): Promise<SettlementRow[]> {
    const decoded = decodeEvmSettlements(logs, {
      network: cfg.network,
      settlements: read.map((c) => c.address),
      cashbackDistributor: cfg.cashbackDistributor,
    });
    const times = new Map<number, string>();
    const rows: SettlementRow[] = [];
    for (const s of decoded) {
      if (!times.has(s.blockNumber)) times.set(s.blockNumber, await blockTime(s.blockNumber));
      const asset = await token(s.asset);
      const payment = await token(s.payment);
      const { lots, price } = lotsAndPrice(s.baseQuantity, s.notional, asset.decimals);
      rows.push({
        network: cfg.network,
        tx_hash: s.txHash,
        log_index: s.logIndex,
        block_number: s.blockNumber,
        slot: null,
        block_time: times.get(s.blockNumber)!,
        match_id: s.matchId,
        contract_address: s.contract,
        asset_address: s.asset,
        asset_symbol: asset.symbol,
        asset_decimals: asset.decimals,
        payment_address: s.payment,
        payment_symbol: payment.symbol,
        payment_decimals: payment.decimals,
        base_quantity: s.baseQuantity.toString(),
        lots,
        price,
        notional: s.notional.toString(),
        fee: s.fee.toString(),
        cashback: s.cashback.toString(),
        buyer: s.buyer,
        seller: s.seller,
      });
    }
    return rows;
  }

  function logProgress(head: number): void {
    const t = now();
    const elapsedS = (t - progressAt.time) / 1000;
    const rate = elapsedS > 0 ? (cursor - progressAt.block) / elapsedS : 0;
    const remaining = Math.max(0, head - cursor);
    const eta = rate > 0 ? formatDuration(remaining / rate) : "unknown";
    console.log(
      `[exchange] ${cfg.network}: progress — block ${cursor} of ${head} (${remaining} behind), ${rate.toFixed(0)} blocks/s, range ${controller.size}, ETA ${eta}`,
    );
    progressAt = { time: t, block: cursor };
  }

  /**
   * Throws on error; every range already done stays saved in the cursor.
   * Keeps fetching ranges until the safe head, the time budget or the optional
   * range cap, whichever comes first.
   */
  async function cycle(): Promise<{ saved: number; upToDate: boolean }> {
    const startedAt = now();
    const open = pending();
    // Every contract retired and read up to its end block: nothing left to ask the RPC.
    if (open.length === 0) return { saved: 0, upToDate: true };
    const head = await safeHead();
    lastHead = head;
    // Only retired contracts left: no block after the last end block is needed.
    const limit = open.every((c) => c.endBlock !== null) ? Math.min(head, Math.max(...open.map((c) => c.endBlock!))) : head;
    if (progressAt.time === 0) progressAt = { time: startedAt, block: cursor };
    let saved = 0;
    for (let i = 0; cursor < limit && i < cfg.maxRangesPerCycle; i++) {
      if (i > 0 && now() - startedAt >= cfg.cycleBudgetMs) break;
      if (i > 0 && cfg.rangeIntervalMs) await deps.sleep(cfg.rangeIntervalMs);
      const { to, result: logs } = await fetchAdaptive(
        cursor + 1,
        limit,
        (from, toBlock) =>
          net(
            () =>
              rpc<RawLog[]>("eth_getLogs", [
                {
                  fromBlock: hex(from),
                  toBlock: hex(toBlock),
                  // One call for every contract that needs these blocks: the CU cost does not grow with the list.
                  address: [...neededIn(toBlock).map((c) => c.address), cfg.cashbackDistributor],
                  topics: [[SETTLED_TOPIC, FEE_RECORDED_TOPIC]],
                },
              ]),
            `eth_getLogs ${from}–${toBlock}`,
          ),
        { controller, timeoutBackoff: { baseMs: deps.backoff.baseMs, capMs: deps.backoff.capMs }, sleep: deps.sleep, label: `exchange ${cfg.network}: eth_getLogs` },
      );
      const read = neededIn(to);
      // A Settled only inside its contract's window and above its checkpoint (already stored below it).
      const window = new Map(read.map((c) => [c.address, c]));
      const fresh = logs.filter((l) => {
        const c = window.get(l.address.toLowerCase());
        if (!c) return l.address.toLowerCase() === cfg.cashbackDistributor;
        const block = Number(BigInt(l.blockNumber));
        return block > coveredOf(c) && block >= c.startBlock && block <= (c.endBlock ?? Infinity);
      });
      const rows = await rowsFor(fresh, read);
      await db.saveSettlements(rows);
      for (const c of read) covered.set(c.address, Math.max(coveredOf(c), Math.min(to, c.endBlock ?? to)));
      cursor = networkCursor();
      await saveCursors(read);
      saved += rows.length;
      for (const r of rows) {
        console.log(`[exchange] ${cfg.network}: settlement ${r.match_id} — ${r.lots} ${r.asset_symbol ?? r.asset_address} — block ${r.block_number} — ${r.tx_hash}`);
      }
      if (cfg.progressEveryChunks > 0 && ++chunks % cfg.progressEveryChunks === 0 && cursor < limit) logProgress(limit);
    }
    return { saved, upToDate: cursor >= limit };
  }

  return {
    start,
    cycle,
    get cursor() {
      return cursor;
    },
    /** Last block read from each settlement contract. */
    get contracts(): { address: string; covered: number }[] {
      return contracts.map((c) => ({ address: c.address, covered: coveredOf(c) }));
    },
    get range() {
      return controller.size;
    },
    /** Safe head seen by the last cycle (0 before the first). */
    get head() {
      return lastHead;
    },
  };
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "unknown";
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}min`;
  if (seconds < 172800) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}
