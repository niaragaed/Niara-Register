/**
 * Daily Alchemy compute-unit (CU) budget, per chain.
 *
 * Every JSON-RPC request the indexer sends is charged here, before it goes
 * out, at Alchemy's published price for its method
 * (https://www.alchemy.com/docs/reference/compute-unit-costs). Each chain has
 * its own meter, shared by every source on that chain in this process (the
 * Register sources, the Exchange settlement source, the API's head reader):
 *
 *   used ≥ 80% of the budget → one warning line
 *   used ≥ 100%              → the chain is paused: its loops stop polling and
 *                              any request still issued throws BudgetPausedError
 *                              without reaching the network
 *   next UTC day             → the counter resets and the chain resumes
 *
 * Other chains are never affected. The counter is in memory: a restart starts
 * the day at zero again, and with several replicas each counts its own calls
 * (docs/alchemy-usage.md, E).
 */

/** CU per call, from Alchemy's compute-unit cost table: every method the indexer sends, plus eth_subscribe (compared in docs/alchemy-usage.md, F). */
export const CU_COST: Readonly<Record<string, number>> = {
  // EVM
  eth_getLogs: 60,
  eth_blockNumber: 10,
  eth_getBlockByNumber: 20,
  eth_call: 26,
  eth_chainId: 0,
  eth_subscribe: 10,
  // Solana
  getSignaturesForAddress: 40,
  getTransaction: 40,
  getSlot: 20,
  getAccountInfo: 10,
};

/** Charged for a method missing from the table (Alchemy's most common price), with one warning. */
export const UNKNOWN_METHOD_CU = 26;

const MARKER = "CU budget spent";

export class BudgetPausedError extends Error {
  readonly budgetPaused = true;
  constructor(
    readonly network: string,
    readonly resumesAt: string,
  ) {
    // Deliberately free of "rate limit" / "compute units": isRateLimit must not retry it.
    super(`${network}: daily ${MARKER}, polling paused until ${resumesAt}`);
    this.name = "BudgetPausedError";
  }
}

/** True for a BudgetPausedError, also when a library wrapped it (cause chain or message). */
export function isBudgetPaused(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; e && depth < 5; depth++) {
    if (e instanceof BudgetPausedError || (e as { budgetPaused?: unknown }).budgetPaused === true) return true;
    if (String((e as { message?: unknown }).message ?? "").includes(MARKER)) return true;
    const cause = (e as { cause?: unknown }).cause;
    if (cause === e) break;
    e = cause;
  }
  return false;
}

export type BudgetSnapshot = {
  network: string;
  /** UTC day the counter covers (YYYY-MM-DD). */
  day: string;
  /** CU per day; 0 = guard off. */
  budget: number;
  used: number;
  /** used / budget × 100, one decimal; null when the guard is off. */
  percent: number | null;
  paused: boolean;
  /** Next UTC midnight, when a paused chain resumes. */
  resumesAt: string | null;
  calls: number;
  byMethod: Record<string, { calls: number; cu: number }>;
};

export type CuMeter = {
  readonly network: string;
  /** Charges one request per method (a batch body lists several). Throws BudgetPausedError when paused. */
  charge(methods: string | string[]): void;
  paused(): boolean;
  /** Milliseconds until the next UTC day. */
  msUntilResume(): number;
  snapshot(): BudgetSnapshot;
};

type Log = { warn(message: string): void; error(message: string): void; info(message: string): void };

const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const nextUtcMidnight = (ms: number) => (Math.floor(ms / DAY_MS) + 1) * DAY_MS;
const unknownWarned = new Set<string>();

export function createCuMeter(options: {
  network: string;
  dailyBudget: number;
  /** Fraction of the budget that triggers the warning (0.8). */
  warnAt?: number;
  now?: () => number;
  log?: Log;
}): CuMeter {
  const { network } = options;
  const budget = Math.max(0, options.dailyBudget);
  const warnAt = options.warnAt ?? 0.8;
  const now = options.now ?? Date.now;
  const log: Log = options.log ?? {
    warn: (m) => console.warn(m),
    error: (m) => console.error(m),
    info: (m) => console.log(m),
  };

  let day = utcDay(now());
  let used = 0;
  let calls = 0;
  let warned = false;
  let isPaused = false;
  let byMethod: Record<string, { calls: number; cu: number }> = {};

  function rollover(): void {
    const today = utcDay(now());
    if (today === day) return;
    if (isPaused) log.info(`[budget] ${network}: new UTC day ${today}, polling resumed (spent ${used} of ${budget} CU on ${day})`);
    day = today;
    used = 0;
    calls = 0;
    warned = false;
    isPaused = false;
    byMethod = {};
  }

  function resumesAt(): string {
    return new Date(nextUtcMidnight(now())).toISOString();
  }

  function chargeOne(method: string): void {
    let cost = CU_COST[method];
    if (cost === undefined) {
      cost = UNKNOWN_METHOD_CU;
      if (!unknownWarned.has(method)) {
        unknownWarned.add(method);
        log.warn(`[budget] ${method} is not in the CU table; counted as ${UNKNOWN_METHOD_CU} CU`);
      }
    }
    used += cost;
    calls++;
    const m = (byMethod[method] ??= { calls: 0, cu: 0 });
    m.calls++;
    m.cu += cost;
    if (budget === 0) return;
    if (!warned && used >= budget * warnAt) {
      warned = true;
      log.warn(`[budget] ${network}: ${used} of ${budget} CU spent today (${Math.round((used / budget) * 100)}%) — polling pauses at 100%`);
    }
    if (used >= budget) {
      isPaused = true;
      log.error(`[budget] ${network}: daily CU budget reached (${used} of ${budget}) — polling paused until ${resumesAt()}; other chains are not affected`);
    }
  }

  return {
    network,
    charge(methods) {
      rollover();
      if (isPaused) throw new BudgetPausedError(network, resumesAt());
      for (const method of Array.isArray(methods) ? methods : [methods]) chargeOne(method);
    },
    paused() {
      rollover();
      return isPaused;
    },
    msUntilResume() {
      return Math.max(0, nextUtcMidnight(now()) - now());
    },
    snapshot() {
      rollover();
      return {
        network,
        day,
        budget,
        used,
        percent: budget > 0 ? Math.round((used / budget) * 1000) / 10 : null,
        paused: isPaused,
        resumesAt: isPaused ? resumesAt() : null,
        calls,
        byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, { ...v }])),
      };
    },
  };
}

/** Method names in a JSON-RPC request body (one, or several for a batch). */
export function rpcMethods(body: unknown): string[] {
  let text: string;
  if (typeof body === "string") text = body;
  else if (body instanceof Uint8Array) text = new TextDecoder().decode(body);
  else return ["(unreadable request)"];
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const methods = list.map((r) => (r && typeof (r as { method?: unknown }).method === "string" ? (r as { method: string }).method : "(no method)"));
    return methods.length > 0 ? methods : ["(empty batch)"];
  } catch {
    return ["(unreadable request)"];
  }
}

/** A fetch that charges the meter first (for @solana/web3.js Connection's `fetch` option). */
export function meteredFetch(meter: CuMeter, fetchImpl: typeof fetch = fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    try {
      meter.charge(rpcMethods(init?.body));
    } catch (error) {
      return Promise.reject(error);
    }
    return fetchImpl(input, init);
  }) as typeof fetch;
}

/** A JsonRpc (exchange-rpc.ts) that charges the meter first. */
export function meteredJsonRpc<R extends <T = unknown>(method: string, params: unknown[]) => Promise<T>>(meter: CuMeter, rpc: R): R {
  return (async (method: string, params: unknown[]) => {
    meter.charge(method);
    return rpc(method, params);
  }) as R;
}

/** One meter per chain for this process, sized from the network profile. */
export function createBudgetRegistry(budgetFor: (network: string) => number, options: { now?: () => number; log?: Log } = {}) {
  const meters = new Map<string, CuMeter>();
  return {
    meter(network: string): CuMeter {
      let m = meters.get(network);
      if (!m) {
        m = createCuMeter({ network, dailyBudget: budgetFor(network), now: options.now, log: options.log });
        meters.set(network, m);
      }
      return m;
    },
    snapshots(): BudgetSnapshot[] {
      return [...meters.values()].map((m) => m.snapshot());
    },
  };
}

export type BudgetRegistry = ReturnType<typeof createBudgetRegistry>;

/**
 * Waits out a paused chain: returns true (after sleeping up to `maxSleepMs`,
 * so shutdown and the UTC rollover are seen) when the caller should skip this
 * tick, false when the chain is open.
 */
export async function waitIfPaused(meter: CuMeter | undefined, sleep: (ms: number) => Promise<void>, maxSleepMs = 600_000): Promise<boolean> {
  if (!meter || !meter.paused()) return false;
  await sleep(Math.max(1_000, Math.min(meter.msUntilResume(), maxSleepMs)));
  return true;
}
