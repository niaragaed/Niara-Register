/**
 * Shared CU counter (cu-budget.ts registry + CuStore), with an in-memory store
 * that follows indexer_cu_add (migration 018): atomic increments per
 * (network, day, method), the day's and the month's totals of every network
 * returned after each add. Injected clock; no database, no RPC.
 *
 * - another replica continues the same day's count, and pauses on the shared total;
 * - a restart continues the day's count;
 * - a flush in flight never double-counts charges made meanwhile;
 * - an unreachable store keeps counting in memory and sends everything once when back;
 * - deltas from before midnight go to their own day;
 * - /health reads the table (all replicas, per method), memory as the fallback;
 * - a missing migration is reported as such.
 */
import { createBudgetRegistry, cuStoreError, type CuRow, type CuStore } from "../cu-budget";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

function memoryStore() {
  const rows = new Map<string, CuRow>();
  let failing: Error | null = null;
  let gate: Promise<void> | null = null;
  let adds = 0;
  const store: CuStore & { rows: typeof rows; fail(e: Error | null): void; hold(p: Promise<void> | null): void; readonly adds: number } = {
    rows,
    fail(e) {
      failing = e;
    },
    hold(p) {
      gate = p;
    },
    get adds() {
      return adds;
    },
    async add(day, delta) {
      if (failing) throw failing;
      if (gate) await gate;
      adds++;
      for (const d of delta) {
        const key = `${d.network}|${d.day}|${d.method}`;
        const row = rows.get(key) ?? { network: d.network, day: d.day, method: d.method, calls: 0, cu: 0 };
        row.calls += d.calls;
        row.cu += d.cu;
        rows.set(key, row);
      }
      const month = day.slice(0, 7);
      const totals = new Map<string, { network: string; dayCu: number; monthCu: number }>();
      for (const r of rows.values()) {
        if (r.day.slice(0, 7) !== month || r.day > day) continue;
        const t = totals.get(r.network) ?? { network: r.network, dayCu: 0, monthCu: 0 };
        t.monthCu += r.cu;
        if (r.day === day) t.dayCu += r.cu;
        totals.set(r.network, t);
      }
      return [...totals.values()];
    },
    async read(day) {
      if (failing) throw failing;
      return [...rows.values()].filter((r) => r.day === day).map((r) => ({ ...r }));
    },
  };
  return store;
}

const quiet = { warn: () => {}, error: () => {}, info: () => {} };

function capture() {
  const lines: string[] = [];
  return { lines, log: { warn: (m: string) => lines.push(`warn ${m}`), error: (m: string) => lines.push(`error ${m}`), info: (m: string) => lines.push(`info ${m}`) } };
}

async function main() {
  // ── two replicas share the day's count ──────────────────────────────────────────
  {
    const t = Date.parse("2026-12-20T10:00:00Z");
    const store = memoryStore();
    const a = createBudgetRegistry(() => 1_000, { store, now: () => t, log: quiet });
    const { lines, log } = capture();
    const b = createBudgetRegistry(() => 1_000, { store, now: () => t, log });
    for (let i = 0; i < 10; i++) a.meter("hyperevm-testnet").charge("eth_getLogs"); // 600
    check(a.meter("hyperevm-testnet").snapshot().used === 600 && store.rows.size === 0, "A counts 600 CU before its first flush");
    await a.flush();
    check([...store.rows.values()].reduce((s, r) => s + r.cu, 0) === 600, "A's flush adds 600 CU to the shared table");
    await b.flush();
    check(b.meter("hyperevm-testnet").snapshot().used === 600, "B reads A's 600 CU for the same day");
    check(lines.some((l) => /600 of 1000 CU/.test(l)) === false, "600 of 1000: no warning on B");
    for (let i = 0; i < 4; i++) b.meter("hyperevm-testnet").charge("eth_getLogs"); // shared 600 + 240
    check(b.meter("hyperevm-testnet").snapshot().used === 840 && lines.some((l) => /^warn .*840 of 1000 CU spent today/.test(l)), "B warns at 80% of the shared total (840)");
    for (let i = 0; i < 3; i++) b.meter("hyperevm-testnet").charge("eth_getLogs"); // 1020
    check(b.meter("hyperevm-testnet").paused(), "B pauses at 100% of the shared total");
    await b.flush();
    await a.flush();
    check(a.meter("hyperevm-testnet").paused() && a.meter("hyperevm-testnet").snapshot().used === 1020, "A pauses too after reading B's spend (1020)");
    check(!a.meter("sepolia").paused(), "another chain is unaffected");
    check(a.monthUsed("hyperevm-testnet") === 1020, "month total returned with the day's");
  }

  // ── a restart continues the day's count ───────────────────────────────────────────
  {
    const t = Date.parse("2026-12-20T10:00:00Z");
    const store = memoryStore();
    const before = createBudgetRegistry(() => 1_000, { store, now: () => t, log: quiet });
    for (let i = 0; i < 5; i++) before.meter("sepolia").charge(["eth_blockNumber", "eth_getLogs"]); // 350
    await before.stop(); // SIGTERM: final flush
    const after = createBudgetRegistry(() => 1_000, { store, now: () => t, log: quiet });
    after.meter("sepolia");
    await after.flush(); // startup read
    check(after.meter("sepolia").snapshot().used === 350, "after a restart the day continues at 350 CU, not 0");
    check(after.meter("sepolia").snapshot().persisted, "snapshot says persisted");
  }

  // ── a flush in flight never double-counts ─────────────────────────────────────────
  {
    const t = Date.parse("2026-12-20T10:00:00Z");
    const store = memoryStore();
    const r = createBudgetRegistry(() => 0, { store, now: () => t, log: quiet });
    r.meter("base-sepolia").charge("eth_getLogs"); // 60
    let open!: () => void;
    store.hold(new Promise<void>((ok) => (open = ok)));
    const f1 = r.flush();
    const f2 = r.flush();
    check(f1 === f2, "concurrent flushes share one request");
    r.meter("base-sepolia").charge("eth_getLogs"); // 60 while the add is in flight
    check(r.meter("base-sepolia").snapshot().used === 120, "used = 120 while the add is in flight");
    open();
    store.hold(null);
    await f1;
    check(r.meter("base-sepolia").snapshot().used === 120, "after the add: still 120 (60 shared + 60 unsent)");
    await r.flush();
    check(r.meter("base-sepolia").snapshot().used === 120 && [...store.rows.values()][0].cu === 120, "after the next flush: 120 in the table, 120 used");
  }

  // ── an unreachable store: memory, then everything sent once ───────────────────────────
  {
    const t = Date.parse("2026-12-20T10:00:00Z");
    const store = memoryStore();
    const { lines, log } = capture();
    const r = createBudgetRegistry(() => 1_000, { store, now: () => t, log });
    store.fail(new Error("connect ECONNREFUSED"));
    r.meter("tempo-testnet").charge("eth_getLogs");
    check((await r.flush()) === false, "flush reports the failure");
    await r.flush();
    check(lines.filter((l) => /shared CU counter not reachable/.test(l)).length === 1, "the failure is logged once");
    check(r.meter("tempo-testnet").snapshot().used === 60 && !r.meter("tempo-testnet").snapshot().persisted, "still counting in memory (60), persisted false");
    r.meter("tempo-testnet").charge("eth_getLogs");
    store.fail(null);
    await r.flush();
    check([...store.rows.values()].reduce((s, x) => s + x.cu, 0) === 120 && r.meter("tempo-testnet").snapshot().used === 120, "back: the 120 CU are sent once, no loss, no double count");
    check(lines.some((l) => /reachable again/.test(l)), "recovery logged");
  }

  // ── midnight: deltas keep their own day ──────────────────────────────────────────
  {
    let t = Date.parse("2026-12-20T23:59:59Z");
    const store = memoryStore();
    const r = createBudgetRegistry(() => 1_000, { store, now: () => t, log: quiet });
    r.meter("solana-devnet").charge("getSignaturesForAddress"); // 40 on the 20th
    t = Date.parse("2026-12-21T00:00:01Z");
    r.meter("solana-devnet").charge("getSlot"); // 20 on the 21st
    await r.flush();
    const byDay = (d: string) => [...store.rows.values()].filter((x) => x.day === d).reduce((s, x) => s + x.cu, 0);
    check(byDay("2026-12-20") === 40 && byDay("2026-12-21") === 20, "the 40 CU before midnight go to Dec 20, the 20 after to Dec 21");
    check(r.meter("solana-devnet").snapshot().used === 20, "today's used is 20");
    check(r.monthUsed("solana-devnet") === 60, "the month counts both days");
  }

  // ── /health reads the table ─────────────────────────────────────────────────────
  {
    const t = Date.parse("2026-12-20T10:00:00Z");
    const store = memoryStore();
    const a = createBudgetRegistry(() => 1_000, { store, now: () => t, log: quiet });
    const b = createBudgetRegistry(() => 1_000, { store, now: () => t, log: quiet });
    a.meter("hyperevm-testnet").charge("eth_getLogs");
    b.meter("hyperevm-testnet").charge("eth_getBlockByNumber");
    await a.flush();
    const h = await b.health();
    const chain = h.chains.find((c) => c.network === "hyperevm-testnet");
    check(h.source === "database" && chain?.used === 80, "/health: source database, 80 CU from both replicas");
    check(chain?.byMethod.eth_getLogs?.cu === 60 && chain?.byMethod.eth_getBlockByNumber?.cu === 20, "/health: per-method CU from the table");
    store.fail(new Error("down"));
    const m = await b.health();
    check(m.source === "memory" && m.chains.length === 1, "/health falls back to memory when the table cannot be read");
  }

  // ── missing migration ──────────────────────────────────────────────────────────
  {
    check(/migration 018/.test(cuStoreError({ code: "PGRST202", message: "Could not find the function public.indexer_cu_add" }).message), "PGRST202 → 'migration 018 (indexer_cu_usage) not applied'");
    check(/migration 018/.test(cuStoreError({ code: "42P01", message: "relation does not exist" }).message), "42P01 → migration 018");
    check(cuStoreError({ code: "500", message: "boom" }).message === "indexer_cu_usage: boom", "other errors keep their message");
  }

  console.log(failures === 0 ? "\nall shared CU counter tests passed" : `\n${failures} failure(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
