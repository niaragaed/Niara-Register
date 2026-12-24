/**
 * Shutdown sequence (shutdown.ts), without signals or a real exit:
 *
 * - every step runs, each outcome is logged, then the process exits 0;
 * - a step that rejects or throws does not stop the others;
 * - a step that hangs is abandoned at the time limit;
 * - a second signal does not start a second run.
 *
 * And the steps index.ts gives it report the truth: the lease (lease.ts,
 * exchange-db.ts) and the CU counter (cu-budget.ts) fail when nothing was
 * freed or sent.
 */
import { createShutdown, type ShutdownStep } from "../shutdown";
import { createLease } from "../lease";
import { createExchangeDb } from "../exchange-db";
import { createBudgetRegistry, type CuStore } from "../cu-budget";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

function harness(steps: ShutdownStep[], timeoutMs = 1_000) {
  const lines: string[] = [];
  const exits: number[] = [];
  const shutdown = createShutdown({
    steps,
    timeoutMs,
    exit: (code) => void exits.push(code),
    log: { info: (l) => void lines.push(`info ${l}`), error: (l) => void lines.push(`error ${l}`) },
  });
  return { shutdown, lines, exits, has: (re: RegExp) => lines.some((l) => re.test(l)) };
}

const rejection = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

async function main() {
  // ── every step runs ───────────────────────────────────────────────────────────
  {
    const ran: string[] = [];
    const h = harness(["a", "b", "c"].map((name) => ({ name, run: async () => void ran.push(name) })));
    await h.shutdown("SIGTERM");
    check(ran.join() === "a,b,c", `all steps ran (${ran.join()})`);
    check(h.has(/^info \[indexer\] shutting down \(SIGTERM\)/), "the signal is logged");
    check(["a", "b", "c"].every((n) => h.has(new RegExp(`^info \\[indexer\\] shutdown: ${n} done`))), "each step's outcome is logged");
    check(h.exits.join() === "0", "exits once, with 0");
  }

  // ── a failing step does not block the others ────────────────────────────────────
  {
    const ran: string[] = [];
    const h = harness([
      { name: "rejects", run: () => Promise.reject(new Error("database unreachable")) },
      {
        name: "throws",
        run: () => {
          throw new Error("synchronous failure");
        },
      },
      { name: "last", run: async () => void ran.push("last") },
    ]);
    await h.shutdown("SIGTERM");
    check(ran.join() === "last" && h.has(/shutdown: last done/), "the step after two failures still ran");
    check(h.has(/^error .*rejects failed: database unreachable/), "the rejection is logged with its message");
    check(h.has(/^error .*throws failed: synchronous failure/), "the synchronous throw too");
    check(h.exits.join() === "0", "still exits 0");
  }

  // ── a hung step is bounded ──────────────────────────────────────────────────────
  {
    const h = harness([{ name: "hangs", run: () => new Promise<void>(() => {}) }, { name: "quick", run: async () => {} }], 100);
    const t0 = Date.now();
    await h.shutdown("SIGTERM");
    const took = Date.now() - t0;
    check(took >= 90 && took < 1_000, `the hung step was abandoned at the limit (${took} ms, limit 100)`);
    check(h.has(/^error .*hangs not finished after 100 ms/) && h.has(/quick done/), "the hung step and the finished one are both logged");
    check(h.exits.join() === "0", "exits 0 after the limit");
  }

  // ── a second signal is ignored ──────────────────────────────────────────────────
  {
    let runs = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const h = harness([{ name: "once", run: () => (runs++, gate) }]);
    const first = h.shutdown("SIGTERM");
    const second = h.shutdown("SIGINT");
    check(h.exits.length === 0, "no exit while the first run is still working");
    open();
    await Promise.all([first, second]);
    await h.shutdown("SIGTERM");
    check(runs === 1 && h.exits.join() === "0", `one run and one exit for three signals (${runs} run, ${h.exits.length} exit)`);
    check(h.has(/SIGINT ignored/), "the ignored signal is logged");
  }

  // ── lease: the outcome of the release is the real one ─────────────────────────────
  const leaseOf = (store: Parameters<typeof createLease>[0]["store"]) =>
    createLease({ name: "register-indexer", holder: "A", ttlSeconds: 90, store, sleep: async () => {}, label: "[test]" });
  {
    const lease = leaseOf({ tryLease: async () => true, releaseLease: () => Promise.reject(new Error("release refused")) });
    await lease.renew();
    check((await rejection(lease.stop())) === "release refused", "lease.stop() rejects when the row was not freed");
    check(!lease.isHeld(), "and the lease is not held any more");
  }
  {
    // A renewal in flight at SIGTERM: releasing before it lands would let it re-take the row.
    const calls: string[] = [];
    let land!: () => void;
    const lease = leaseOf({
      tryLease: () => new Promise<boolean>((r) => (land = () => (calls.push("taken"), r(true)))),
      releaseLease: async () => void calls.push("released"),
    });
    const renewal = lease.renew();
    const stopping = lease.stop();
    land();
    await Promise.all([renewal, stopping]);
    check(calls.join() === "taken,released", `the release comes after the renewal in flight (${calls.join()})`);
  }
  {
    const supabase = { rpc: async () => ({ data: null, error: { message: "permission denied" } }) };
    const db = createExchangeDb(supabase as unknown as Parameters<typeof createExchangeDb>[0], { dryRun: false });
    check(/permission denied/.test((await rejection(db.releaseLease("register-indexer", "A"))) ?? ""), "releaseLease() reports a database error");
  }

  // ── CU counter: the last flush ───────────────────────────────────────────────────
  const quiet = { info() {}, warn() {}, error() {} };
  {
    const store = { add: () => Promise.reject(new Error("table unreachable")) } as unknown as CuStore;
    const budgets = createBudgetRegistry(() => 0, { store, log: quiet });
    budgets.meter("sepolia").charge("eth_getLogs");
    check(/table unreachable/.test((await rejection(budgets.stop())) ?? ""), "budgets.stop() rejects when the last flush was not saved");
    check((await rejection(createBudgetRegistry(() => 0, { log: quiet }).stop())) === null, "without a store (dry run) there is nothing to flush and it resolves");
  }
  {
    let sent = 0;
    const gates: (() => void)[] = [];
    const store = {
      add: async (_day: string, rows: { cu: number }[]) => {
        sent += rows.reduce((s, r) => s + r.cu, 0);
        if (gates.length === 0) await new Promise<void>((r) => gates.push(r));
        return [];
      },
    } as unknown as CuStore;
    const budgets = createBudgetRegistry(() => 0, { store, log: quiet });
    budgets.meter("sepolia").charge("eth_getLogs"); // 60, in the periodic flush
    const periodic = budgets.flush();
    budgets.meter("sepolia").charge("eth_getLogs"); // 60 more while it is in flight
    const stopping = budgets.stop();
    gates[0]();
    await Promise.all([periodic, stopping]);
    check(sent === 120, `CU charged during a flush in flight are sent too (${sent} of 120)`);
  }

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

void main();
