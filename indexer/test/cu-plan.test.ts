/**
 * Budgets from the monthly envelope (cu-plan.ts) and the monthly allocation
 * guard (cu-budget.ts registry), with an injected clock and an in-memory
 * store; no database, no RPC:
 *
 * - the envelope arithmetic: 50M − 5M − 15M − 5M = 25M CU per month for the Register;
 * - the busy-day projection per chain and the daily budgets derived from it;
 * - a busy testnet day (an event every 5 s on every source) does not warn and does not pause;
 * - the monthly allocation: warning at 80%, every Register chain paused at 100%, resumed next month;
 * - a pace warning when the month runs far ahead of its pro-rata line;
 * - overrides.
 */
import { BUSY_EVENT_INTERVAL_S, busyDay, derivedDailyBudget, describeEnvelope, envelope } from "../cu-plan";
import { createBudgetRegistry, createCuMeter, type CuRow, type CuStore } from "../cu-budget";
import { chainProfile, NETWORK_FAMILY, type IndexedNetwork } from "../profiles";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

function memoryStore(): CuStore & { rows: Map<string, CuRow> } {
  const rows = new Map<string, CuRow>();
  return {
    rows,
    async add(day, delta) {
      for (const d of delta) {
        const key = `${d.network}|${d.day}|${d.method}`;
        const row = rows.get(key) ?? { ...d, calls: 0, cu: 0 };
        row.calls += d.calls;
        row.cu += d.cu;
        rows.set(key, row);
      }
      const totals = new Map<string, { network: string; dayCu: number; monthCu: number }>();
      for (const r of rows.values()) {
        if (r.day.slice(0, 7) !== day.slice(0, 7) || r.day > day) continue;
        const t = totals.get(r.network) ?? { network: r.network, dayCu: 0, monthCu: 0 };
        t.monthCu += r.cu;
        if (r.day === day) t.dayCu += r.cu;
        totals.set(r.network, t);
      }
      return [...totals.values()];
    },
    async read(day) {
      return [...rows.values()].filter((r) => r.day === day);
    },
  };
}

function capture() {
  const lines: string[] = [];
  return { lines, log: { warn: (m: string) => lines.push(`warn ${m}`), error: (m: string) => lines.push(`error ${m}`), info: (m: string) => lines.push(`info ${m}`) } };
}

async function main() {
  // ── envelope arithmetic ─────────────────────────────────────────────────────────
  {
    const e = envelope({});
    check(e.envelope === 50_000_000 && e.wallet === 5_000_000 && e.exchangeEngine === 15_000_000 && e.safety === 5_000_000 && e.allocation === 25_000_000, "50M − Wallet 5M − Exchange engine 15M − safety 5M = 25M CU/month for the Register");
    check(/Register allocation 25M CU\/month/.test(describeEnvelope({})), "startup line shows the arithmetic");
    check(envelope({ CU_RESERVE_EXCHANGE_ENGINE: "20000000" }).allocation === 20_000_000, "CU_RESERVE_EXCHANGE_ENGINE override");
    let threw = false;
    try {
      envelope({ CU_RESERVE_WALLET: "50000000" });
    } catch {
      threw = true;
    }
    check(threw, "reserves that leave nothing for the Register are refused at startup");
  }

  // ── busy-day projection and daily budgets ───────────────────────────────────────────
  {
    check(BUSY_EVENT_INTERVAL_S === 5, "busy day: one event every 5 s on every source");
    const eth = busyDay("ethereum", 30_000);
    const hyper = busyDay("hyperevm", 30_000);
    const sol = busyDay("solana", 30_000);
    check(eth.ticks === 2_880 && eth.events === 17_280 && eth.total === 547_200, `Sepolia busy day: 2,880 × 70 + 17,280 × 20 = 547,200 CU (${eth.total})`);
    check(hyper.total === 1_123_200, `HyperEVM busy day (Register + Exchange): 2,880 × 150 + 17,280 × 40 = 1,123,200 CU (${hyper.total})`);
    check(sol.total === 3_572_640, `Solana busy day (Register + Wallet + Exchange): 2,880 × 220 + 17,280 × 170 + 1,440 (Wallet program guard) = 3,572,640 CU (${sol.total})`);
    check(derivedDailyBudget("ethereum", 30_000, {}) === 850_000, "Sepolia daily budget: 1.5 × 547,200 → 850k");
    for (const f of ["base", "robinhood", "hyperevm", "tempo"] as const) check(derivedDailyBudget(f, 30_000, {}) === 1_700_000, `${f} daily budget: 1.5 × 1,123,200 → 1.7M`);
    check(derivedDailyBudget("solana", 30_000, {}) === 5_000_000, "Solana daily budget: min(1.5 × 3,572,640, 25M / 5) → 5M (the cap binds)");
    check(derivedDailyBudget("base", 4_000, {}) === 5_000_000, "mainnet (4 s polling): capped at allocation / 5 = 5M");
    check(derivedDailyBudget("hyperevm", 30_000, { CU_RESERVE_EXCHANGE_ENGINE: "40000000", CU_RESERVE_SAFETY: "0" }) === 1_000_000, "a smaller allocation (5M) caps the daily budget at 1M");
    check(chainProfile("tempo-testnet", { PROFILE_TEMPO_DAILY_CU_BUDGET: "123" }).dailyCuBudget === 123, "PROFILE_<FAMILY>_DAILY_CU_BUDGET still overrides");

    const all = (Object.keys(NETWORK_FAMILY) as IndexedNetwork[]).map((n) => busyDay(NETWORK_FAMILY[n], 30_000).total);
    const sum = all.reduce((a, b) => a + b, 0);
    check(sum === 547_200 + 4 * 1_123_200 + 3_572_640, `every chain busy at once: ${sum.toLocaleString("en-US")} CU/day`);
  }

  // ── a busy testnet day neither warns nor pauses ────────────────────────────────────
  {
    for (const [network, family, tick, event, fixed] of [
      ["hyperevm-testnet", "hyperevm", ["eth_blockNumber", "eth_getLogs", "eth_getBlockByNumber", "eth_getLogs"], ["eth_getBlockByNumber", "eth_getBlockByNumber"], []],
      // Solana: solana, solana-v2, pmes-solana, the Wallet source, then the Exchange (getSlot + its listing);
      // per event both Register sources' getTransaction, the PDA read, the Exchange's and the Wallet's getTransaction;
      // the Wallet program guard's header read every 10 min.
      [
        "solana-devnet",
        "solana",
        ["getSignaturesForAddress", "getSignaturesForAddress", "getSignaturesForAddress", "getSignaturesForAddress", "getSlot", "getSignaturesForAddress"],
        ["getTransaction", "getTransaction", "getAccountInfo", "getTransaction", "getTransaction"],
        Array.from({ length: 144 }, () => "getAccountInfo"),
      ],
      ["sepolia", "ethereum", ["eth_blockNumber", "eth_getLogs"], ["eth_getBlockByNumber"], []],
    ] as const) {
      const { lines, log } = capture();
      const budget = chainProfile(network, {}).dailyCuBudget;
      const meter = createCuMeter({ network, dailyBudget: budget, now: () => Date.parse("2026-12-20T12:00:00Z"), log });
      const day = busyDay(family, 30_000);
      for (let i = 0; i < day.ticks; i++) meter.charge([...tick]);
      for (let i = 0; i < day.events; i++) meter.charge([...event]);
      for (const m of fixed) meter.charge(m);
      const s = meter.snapshot();
      check(s.used === day.total && !s.paused && lines.length === 0, `${network}: a busy day spends ${s.used.toLocaleString("en-US")} of ${budget.toLocaleString("en-US")} CU (${s.percent}%), no warning, no pause`);
    }
  }

  // ── the monthly allocation guard ─────────────────────────────────────────────────
  {
    let t = Date.parse("2026-12-10T12:00:00Z");
    const store = memoryStore();
    const { lines, log } = capture();
    const r = createBudgetRegistry(() => 0, { store, now: () => t, log, monthlyAllocation: 10_000 });
    // 7,800 on Dec 10 (behind the pace limit? pro-rata on Dec 10 12:00 = 3,064; 7,800 > 1.5 × 3,064 → pace warning)
    for (let i = 0; i < 130; i++) r.meter("hyperevm-testnet").charge("eth_getLogs");
    await r.flush();
    check(lines.some((l) => /^warn .*pro-rata/.test(l)), "pace warning: 7,800 CU by Dec 10 is far ahead of the pro-rata line");
    check(!lines.some((l) => /monthly allocation spent/.test(l)), "78%: no 80% warning yet");
    for (let i = 0; i < 5; i++) r.meter("sepolia").charge("eth_getLogs"); // 8,100
    await r.flush();
    check(lines.some((l) => /^warn \[budget\] Register: 8,100 of 10,000 CU of the monthly allocation spent \(81%\)/.test(l)), "80%: one warning with the Register total across chains");
    for (let i = 0; i < 40; i++) r.meter("solana-devnet").charge("getSignaturesForAddress"); // 9,700
    await r.flush();
    check(!r.meter("hyperevm-testnet").paused(), "97%: still polling");
    r.meter("base-sepolia").charge(["eth_getLogs", "eth_getLogs", "eth_getLogs", "eth_getLogs", "eth_getLogs"]); // 10,000
    await r.flush();
    check(lines.some((l) => /^error \[budget\] Register: monthly CU allocation reached .*until 2027-01-01T00:00:00\.000Z/.test(l)), "100%: every Register chain paused until 2027-01-01");
    check(["hyperevm-testnet", "sepolia", "solana-devnet", "base-sepolia"].every((n) => r.meter(n).paused()), "every chain is paused, including chains with no daily budget");
    let thrown = false;
    try {
      r.meter("sepolia").charge("eth_blockNumber");
    } catch {
      thrown = true;
    }
    check(thrown, "a request while the month is spent is refused");
    const snap = r.meter("sepolia").snapshot();
    check(snap.pausedBy === "month" && snap.resumesAt === "2027-01-01T00:00:00.000Z", "snapshot: pausedBy month, resumes on the 1st");
    check(r.month().paused && r.month().used === 10_000 && r.month().percent === 100, "month(): 10,000 of 10,000, paused");
    t = Date.parse("2027-01-01T00:00:05Z");
    check(!r.meter("sepolia").paused(), "new UTC month: polling resumes");
    await r.flush();
    check(r.month().used === 0 && lines.some((l) => /new UTC month 2027-01/.test(l)), "the month starts at 0 and the resume is logged");
  }

  console.log(failures === 0 ? "\nall CU plan tests passed" : `\n${failures} failure(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
