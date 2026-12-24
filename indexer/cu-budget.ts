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
 * Other chains are never affected.
 *
 * The count is shared: every replica adds its charges to `indexer_cu_usage`
 * (migration 018) every few seconds through `indexer_cu_add`, which increments
 * atomically and returns the day's total across all replicas. A meter's
 * `used` is that shared total plus what this replica has not sent yet, so a
 * restart or another replica continues the same day's count. Without the
 * migration (or the database) the meter keeps counting in memory and retries.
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
  /** The day's CU across all replicas (shared count + this replica's unsent charges). */
  used: number;
  /** used / budget × 100, one decimal; null when the guard is off. */
  percent: number | null;
  paused: boolean;
  /** What paused it: the chain's daily budget, or the Register's monthly allocation. */
  pausedBy: "day" | "month" | null;
  /** When a paused chain resumes (next UTC midnight, or the 1st of next month for the monthly allocation). */
  resumesAt: string | null;
  /** True when the last exchange with the shared counter worked; false = in memory only. */
  persisted: boolean;
  /** This replica's requests today, per method. */
  calls: number;
  byMethod: Record<string, { calls: number; cu: number }>;
};

/** The Register's monthly allocation (cu-plan.ts) and its use, all chains and replicas. */
export type MonthSnapshot = { month: string; allocation: number; used: number; percent: number | null; paused: boolean; resumesAt: string | null };

/** One delta of the shared counter (a row of indexer_cu_usage). */
export type CuRow = { network: string; day: string; method: string; calls: number; cu: number };

/** A Supabase error of the shared counter as a short message: a missing table or function means migration 018. */
export function cuStoreError(error: { code?: string; message?: string }): Error {
  const missing = ["PGRST202", "42883", "42P01", "PGRST205"].includes(error.code ?? "");
  return new Error(missing ? "migration 018 (indexer_cu_usage) not applied" : `indexer_cu_usage: ${error.message ?? "unknown error"}`);
}

/** The shared, persisted counter (db.ts, migration 018). */
export type CuStore = {
  /** Adds the deltas and returns every network's totals for `day` and its calendar month, all replicas included. */
  add(day: string, rows: CuRow[]): Promise<{ network: string; dayCu: number; monthCu: number }[]>;
  /** The day's rows, per network and method (for /health). */
  read(day: string): Promise<CuRow[]>;
};

export type CuMeter = {
  readonly network: string;
  /** Charges one request per method (a batch body lists several). Throws BudgetPausedError when paused. */
  charge(methods: string | string[]): void;
  paused(): boolean;
  /** Milliseconds until the chain may resume (next UTC day). */
  msUntilResume(): number;
  snapshot(): BudgetSnapshot;
  /** Unsent deltas, removed from the meter (the registry sends them). */
  takePending(): CuRow[];
  /** Puts deltas back after a failed send. */
  restorePending(rows: CuRow[]): void;
  /** The shared total of `day` after a send (all replicas). */
  setShared(day: string, dayCu: number, persisted: boolean): void;
};

type Log = { warn(message: string): void; error(message: string): void; info(message: string): void };

const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const nextUtcMidnight = (ms: number) => (Math.floor(ms / DAY_MS) + 1) * DAY_MS;
const utcMonth = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const nextUtcMonth = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};
const unknownWarned = new Set<string>();
const defaultLog: Log = {
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
  info: (m) => console.log(m),
};

export function createCuMeter(options: {
  network: string;
  dailyBudget: number;
  /** Fraction of the budget that triggers the warning (0.8). */
  warnAt?: number;
  now?: () => number;
  log?: Log;
  /** Keep unsent deltas of past days (true when a store will send them). */
  keepPastDays?: boolean;
  /** The registry's monthly allocation guard: the resume time (ISO) while it is spent, else null. */
  monthPause?: () => string | null;
}): CuMeter {
  const { network } = options;
  const budget = Math.max(0, options.dailyBudget);
  const warnAt = options.warnAt ?? 0.8;
  const now = options.now ?? Date.now;
  const log: Log = options.log ?? defaultLog;

  let day = utcDay(now());
  /** The day's total in the shared counter at the last send (all replicas). */
  let shared = 0;
  let persisted = false;
  /** Unsent deltas, by day and method. */
  let pending = new Map<string, CuRow>();
  /** Deltas being sent (counted until the send settles). */
  let inflight: CuRow[] = [];
  /** This replica's requests today. */
  let calls = 0;
  let byMethod: Record<string, { calls: number; cu: number }> = {};
  let warned = false;
  let isPaused = false;

  const pendingToday = () => {
    let cu = 0;
    for (const r of pending.values()) if (r.day === day) cu += r.cu;
    for (const r of inflight) if (r.day === day) cu += r.cu;
    return cu;
  };
  const used = () => shared + pendingToday();

  function rollover(): void {
    const today = utcDay(now());
    if (today === day) return;
    if (isPaused) log.info(`[budget] ${network}: new UTC day ${today}, polling resumed (spent ${used()} of ${budget} CU on ${day})`);
    if (!options.keepPastDays) pending = new Map();
    day = today;
    shared = 0;
    calls = 0;
    byMethod = {};
    warned = false;
    isPaused = false;
  }

  function resumesAt(): string {
    return new Date(nextUtcMidnight(now())).toISOString();
  }

  /** Warning at warnAt, pause at 100%, each logged once a day. */
  function evaluate(): void {
    if (budget === 0) return;
    const u = used();
    if (!warned && u >= budget * warnAt) {
      warned = true;
      log.warn(`[budget] ${network}: ${u} of ${budget} CU spent today (${Math.round((u / budget) * 100)}%) — polling pauses at 100%`);
    }
    if (!isPaused && u >= budget) {
      isPaused = true;
      log.error(`[budget] ${network}: daily CU budget reached (${u} of ${budget}) — polling paused until ${resumesAt()}; other chains are not affected`);
    }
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
    const key = `${day}|${method}`;
    const row = pending.get(key) ?? { network, day, method, calls: 0, cu: 0 };
    row.calls++;
    row.cu += cost;
    pending.set(key, row);
    calls++;
    const m = (byMethod[method] ??= { calls: 0, cu: 0 });
    m.calls++;
    m.cu += cost;
  }

  return {
    network,
    charge(methods) {
      rollover();
      const month = options.monthPause?.() ?? null;
      if (month) throw new BudgetPausedError(network, month);
      if (isPaused) throw new BudgetPausedError(network, resumesAt());
      for (const method of Array.isArray(methods) ? methods : [methods]) chargeOne(method);
      evaluate();
    },
    paused() {
      rollover();
      return isPaused || !!options.monthPause?.();
    },
    msUntilResume() {
      const month = options.monthPause?.();
      return Math.max(0, (month ? Date.parse(month) : nextUtcMidnight(now())) - now());
    },
    snapshot() {
      rollover();
      const u = used();
      return {
        network,
        day,
        budget,
        used: u,
        percent: budget > 0 ? Math.round((u / budget) * 1000) / 10 : null,
        paused: isPaused || !!options.monthPause?.(),
        pausedBy: options.monthPause?.() ? "month" : isPaused ? "day" : null,
        resumesAt: options.monthPause?.() ?? (isPaused ? resumesAt() : null),
        persisted,
        calls,
        byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, { ...v }])),
      };
    },
    takePending() {
      const rows = [...pending.values()];
      pending = new Map();
      inflight = rows;
      return rows;
    },
    restorePending(rows) {
      inflight = [];
      for (const r of rows) {
        const key = `${r.day}|${r.method}`;
        const row = pending.get(key) ?? { ...r, calls: 0, cu: 0 };
        row.calls += r.calls;
        row.cu += r.cu;
        pending.set(key, row);
      }
    },
    setShared(forDay, dayCu, ok) {
      rollover();
      persisted = ok;
      // A successful send: the in-flight deltas are now part of the shared total.
      if (ok) inflight = [];
      if (forDay !== day) return;
      shared = dayCu;
      evaluate();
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

/**
 * One meter per chain for this process, sized from the network profile, and
 * the link to the shared counter: `flush()` sends every meter's unsent deltas
 * in one call and brings back the day's totals of all replicas.
 */
export function createBudgetRegistry(
  budgetFor: (network: string) => number,
  options: {
    now?: () => number;
    log?: Log;
    store?: CuStore;
    sleep?: (ms: number) => Promise<void>;
    /** The Register's monthly CU allocation, all chains and replicas (cu-plan.ts); 0 or absent = no monthly guard. */
    monthlyAllocation?: number;
  } = {},
) {
  const { store } = options;
  const allocation = Math.max(0, options.monthlyAllocation ?? 0);
  const now = options.now ?? Date.now;
  const log: Log = options.log ?? defaultLog;
  const meters = new Map<string, CuMeter>();
  const monthUsed = new Map<string, number>();
  /** The day's shared totals at the last flush, for meters created afterwards. */
  let lastTotals: { day: string; byNetwork: Map<string, number> } | null = null;
  let failing: string | null = null;
  /** Monthly guard state, for the UTC month in `month`. */
  let month = utcMonth(now());
  let monthWarned = false;
  let monthPaused = false;
  let paceWarnedOn = "";

  function rollMonth(): void {
    const current = utcMonth(now());
    if (current === month) return;
    if (monthPaused) log.info(`[budget] new UTC month ${current}: Register polling resumed`);
    month = current;
    monthWarned = false;
    monthPaused = false;
    monthUsed.clear();
  }

  /** Resume time while the monthly allocation is spent, else null. */
  function monthPause(): string | null {
    rollMonth();
    return monthPaused ? new Date(nextUtcMonth(now())).toISOString() : null;
  }

  /** The month's CU across chains and replicas: the shared totals plus what is not sent yet. */
  function monthTotal(): number {
    let total = 0;
    for (const v of monthUsed.values()) total += v;
    for (const m of meters.values()) {
      const s = m.snapshot();
      // used = shared day total + unsent; only the unsent part is not in monthUsed yet.
      total += Math.max(0, s.used - (lastTotals?.day === s.day ? (lastTotals.byNetwork.get(s.network) ?? 0) : 0));
    }
    return total;
  }

  /** Monthly allocation: warning at 80%, pause at 100%, and a warning when far ahead of the pro-rata line. */
  function evaluateMonth(): void {
    if (allocation === 0) return;
    rollMonth();
    const used = monthTotal();
    const fmt = (n: number) => n.toLocaleString("en-US");
    if (!monthWarned && used >= allocation * 0.8) {
      monthWarned = true;
      log.warn(`[budget] Register: ${fmt(used)} of ${fmt(allocation)} CU of the monthly allocation spent (${Math.round((used / allocation) * 100)}%) — every Register chain pauses at 100%`);
    }
    if (!monthPaused && used >= allocation) {
      monthPaused = true;
      log.error(`[budget] Register: monthly CU allocation reached (${fmt(used)} of ${fmt(allocation)}) — every Register chain paused until ${new Date(nextUtcMonth(now())).toISOString()}`);
    }
    const start = Date.parse(`${month}-01T00:00:00Z`);
    const elapsed = (now() - start) / (nextUtcMonth(now()) - start);
    const proRata = allocation * elapsed;
    const today = utcDay(now());
    if (!monthPaused && paceWarnedOn !== today && used > allocation * 0.1 && used > proRata * 1.5) {
      paceWarnedOn = today;
      log.warn(`[budget] Register: ${fmt(used)} CU spent this month, ${(used / proRata).toFixed(1)}× the pro-rata ${fmt(Math.round(proRata))} of the ${fmt(allocation)} allocation — at this pace the month runs out early`);
    }
  }
  let stopped = false;
  let inflight: Promise<boolean> | null = null;

  function meter(network: string): CuMeter {
    let m = meters.get(network);
    if (!m) {
      m = createCuMeter({ network, dailyBudget: budgetFor(network), now, log, keepPastDays: !!store, monthPause });
      meters.set(network, m);
      if (lastTotals) m.setShared(lastTotals.day, lastTotals.byNetwork.get(network) ?? 0, true);
    }
    return m;
  }

  async function send(): Promise<boolean> {
    if (!store) return false;
    const taken = [...meters.values()].map((m) => ({ m, rows: m.takePending() }));
    const rows = taken.flatMap((t) => t.rows);
    const day = utcDay(now());
    try {
      const totals = await store.add(day, rows);
      const byNetwork = new Map(totals.map((t) => [t.network, t]));
      rollMonth();
      monthUsed.clear();
      for (const t of totals) monthUsed.set(t.network, t.monthCu);
      lastTotals = { day, byNetwork: new Map(totals.map((t) => [t.network, t.dayCu])) };
      for (const m of meters.values()) m.setShared(day, byNetwork.get(m.network)?.dayCu ?? 0, true);
      if (failing) log.info(`[budget] shared CU counter reachable again; ${rows.length} pending row(s) sent`);
      failing = null;
      evaluateMonth();
      return true;
    } catch (error) {
      for (const t of taken) t.m.restorePending(t.rows);
      for (const m of meters.values()) m.setShared("", 0, false);
      const message = (error as Error).message ?? String(error);
      if (failing !== message) {
        log.warn(`[budget] shared CU counter not reachable (${message}); counting in memory on this replica and retrying`);
        failing = message;
      }
      return false;
    }
  }

  function monthSnapshot(): MonthSnapshot {
    const resumesAt = monthPause();
    const used = monthTotal();
    return { month, allocation, used, percent: allocation > 0 ? Math.round((used / allocation) * 1000) / 10 : null, paused: !!resumesAt, resumesAt };
  }

  /** Sends the unsent deltas and refreshes the shared totals. Concurrent calls share one request. */
  function flush(): Promise<boolean> {
    if (!inflight) inflight = send().finally(() => (inflight = null));
    return inflight;
  }

  return {
    meter,
    flush,
    /** Flushes every `intervalMs` until stop(). */
    async run(intervalMs = 10_000): Promise<void> {
      const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      while (!stopped) {
        await flush();
        if (!stopped) await sleep(intervalMs);
      }
    },
    /** Stops the periodic flush and sends what is left. Rejects if it could not be saved. */
    async stop(): Promise<void> {
      stopped = true;
      // A flush in flight does not carry what was charged after it started.
      await inflight;
      if (!(await flush()) && store) throw new Error(`last CU flush not saved: ${failing}`);
    },
    snapshots(): BudgetSnapshot[] {
      return [...meters.values()].map((m) => m.snapshot());
    },
    /** This calendar month's CU per network across all replicas, as of the last flush (null if never read). */
    monthUsed(network: string): number | null {
      return monthUsed.get(network) ?? null;
    },
    /** The Register's monthly allocation and how much of it is spent (all chains, all replicas). */
    month: monthSnapshot,
    /**
     * For /health: the day's counters read from the shared table (all
     * replicas, per method), with each chain's budget and pause state. Falls
     * back to this replica's memory when the table cannot be read.
     */
    async health(): Promise<{
      source: "database" | "memory";
      day: string;
      month: MonthSnapshot;
      chains: (BudgetSnapshot & { monthUsed: number | null })[];
    }> {
      const day = utcDay(now());
      const local = new Map([...meters.values()].map((m) => [m.network, m.snapshot()]));
      let rows: CuRow[] | null = null;
      if (store) {
        try {
          await flush();
          rows = await store.read(day);
        } catch {
          rows = null;
        }
      }
      const monthNow = monthSnapshot();
      if (!rows) return { source: "memory", day, month: monthNow, chains: [...local.values()].map((s) => ({ ...s, monthUsed: monthUsed.get(s.network) ?? null })) };
      const networks = new Set([...local.keys(), ...rows.map((r) => r.network)]);
      const chains = [...networks].sort().map((network) => {
        const mine = rows!.filter((r) => r.network === network);
        const snap = local.get(network);
        const budget = snap?.budget ?? budgetFor(network);
        const usedDb = mine.reduce((a, r) => a + r.cu, 0);
        const used = Math.max(usedDb, snap?.used ?? 0);
        return {
          network,
          day,
          budget,
          used,
          percent: budget > 0 ? Math.round((used / budget) * 1000) / 10 : null,
          paused: snap?.paused ?? false,
          pausedBy: snap?.pausedBy ?? null,
          resumesAt: snap?.resumesAt ?? null,
          persisted: true,
          calls: mine.reduce((a, r) => a + r.calls, 0),
          byMethod: Object.fromEntries(mine.map((r) => [r.method, { calls: r.calls, cu: r.cu }])),
          monthUsed: monthUsed.get(network) ?? null,
        };
      });
      return { source: "database", day, month: monthNow, chains };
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
