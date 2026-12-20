import type { SharedEvmRpc } from "./chain-rpc";
import { createAdaptivePoll } from "./profiles";
import { isBudgetPaused, waitIfPaused, type CuMeter } from "./cu-budget";

/**
 * One loop per chain: every Register source on the chain runs in the same
 * tick, on the chain's adaptive schedule (profiles.ts).
 *
 * On an EVM chain the tick first reads the head once and prefetches the logs
 * of every source's next range in ONE eth_getLogs (chain-rpc.ts); then each
 * source runs its own cycle, served from that prefetch. When the sources' next
 * ranges do not fit in one request (a source far behind), there is no prefetch
 * and each source fetches its own ranges, as before, until they line up again.
 *
 * A source that throws is logged and skipped for that tick; it never stops the
 * others. The tick counts as failed only when every source failed, so one
 * broken source does not pin the whole chain to its fastest interval.
 */

export type Plan = { from: number; to: number; addresses: string[] };

export type ChainParticipant = {
  label: string;
  /** The source's next eth_getLogs request for this head, or null when it has nothing to read. */
  plan?(head: number): Plan | null;
  /** `failed`: the source already logged its own error (e.g. the Sepolia v1 batch). */
  cycle(): Promise<{ found: number; upToDate: boolean; failed?: boolean }>;
  /** Re-reads the source's cursor from the database (run each time the indexer lease is taken). */
  start?(): Promise<void>;
};

export type TickResult = { found: number; upToDate: boolean; failed: boolean };

export function createChainTick(deps: {
  network: string;
  participants: ChainParticipant[];
  /** Shared EVM RPC (null on Solana). */
  rpc?: SharedEvmRpc | null;
  /** Largest range one eth_getLogs may cover (the profile's maxBlockRange). */
  maxBlockRange?: number;
}): () => Promise<TickResult> {
  const { network, participants, rpc } = deps;

  async function prefetch(): Promise<void> {
    if (!rpc) return;
    const head = await rpc.getBlockNumber();
    const plans = participants.map((p) => p.plan?.(head) ?? null).filter((p): p is Plan => p !== null && p.from <= p.to);
    if (plans.length === 0) return;
    const from = Math.min(...plans.map((p) => p.from));
    const to = Math.max(...plans.map((p) => p.to));
    if (deps.maxBlockRange && to - from + 1 + rpc.overlapBlocks > deps.maxBlockRange) return;
    await rpc.prefetch([...new Set(plans.flatMap((p) => p.addresses))], from, to);
  }

  return async function tick(): Promise<TickResult> {
    rpc?.tick();
    try {
      await prefetch();
    } catch (error) {
      // The sources then fetch their own ranges (and classify the error themselves).
      if (!isBudgetPaused(error)) console.warn(`[indexer] ${network}: shared head/getLogs failed (${(error as Error).message ?? error}); each source reads its own range this tick`);
    }
    let found = 0;
    let upToDate = true;
    let ok = 0;
    for (const p of participants) {
      try {
        const r = await p.cycle();
        found += r.found;
        upToDate &&= r.upToDate;
        if (!r.failed) ok++;
      } catch (error) {
        if (isBudgetPaused(error)) console.warn(`[indexer] ${p.label}: ${(error as Error).message}`);
        else console.error(`[indexer] ${p.label}: cycle error, retrying in the next tick:`, error);
      }
    }
    return { found, upToDate, failed: participants.length > 0 && ok === 0 };
  };
}

export type ChainLoopOptions = {
  shouldStop?: () => boolean;
  /** The chain's daily CU meter (cu-budget.ts): no tick while it is spent. */
  meter?: CuMeter;
  /** False while another instance holds the indexer lease (lease.ts): stand by, no RPC at all. */
  isActive?: () => boolean;
  /** The lease generation: when it changes, `resume` runs before the next tick. */
  generation?: () => number;
  /** Re-reads every source's cursor (another instance may have moved them while this one stood by). */
  resume?: () => Promise<void>;
  /** How often a standby instance looks at the lease again (5 s). */
  standbyMs?: number;
};

/**
 * Runs a chain's tick forever on its adaptive schedule. Never throws.
 *
 * - Only the lease holder ticks (`isActive`); the other instances stand by.
 * - Each time the lease is (re)taken, the sources re-read their cursors first.
 * - While the chain's CU budget is spent (cu-budget.ts) it does not tick at
 *   all, and resumes when the budget allows again.
 */
export async function runChainLoop(
  schedule: { pollIntervalMs: number; idleMaxMs: number },
  tick: () => Promise<TickResult>,
  sleep: (ms: number) => Promise<void>,
  options: ChainLoopOptions = {},
): Promise<void> {
  const { shouldStop = () => false, meter, isActive, generation, resume } = options;
  const standbyMs = options.standbyMs ?? 5_000;
  const poll = createAdaptivePoll(schedule);
  let resumedAt: number | undefined;
  while (!shouldStop()) {
    if (isActive && !isActive()) {
      await sleep(standbyMs);
      continue;
    }
    if (generation && resume) {
      const g = generation();
      if (g !== resumedAt) {
        try {
          await resume();
          resumedAt = g;
        } catch (error) {
          console.error(`[indexer] could not re-read the cursors, retrying in ${standbyMs / 1000} s:`, (error as Error).message);
          await sleep(standbyMs);
          continue;
        }
      }
    }
    if (await waitIfPaused(meter, sleep)) continue;
    const wait = poll.next(await tick());
    if (wait > 0) await sleep(wait);
  }
}
