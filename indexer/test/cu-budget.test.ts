/**
 * Daily CU budget (cu-budget.ts), with an injected clock, in-memory loops and
 * a local mock HTTP server on 127.0.0.1 (never a real RPC):
 *
 * - CU counted per method from the official table, batches included;
 * - one warning at 80%, the chain paused at 100%, and a paused request never sent;
 * - only that chain pauses; the others keep polling;
 * - resumed on the next UTC day;
 * - wired into ethers (preflightFunc), @solana/web3.js (fetch) and the Exchange JsonRpc;
 * - a paused chain does not shrink the eth_getLogs range, and is never retried as a rate limit;
 * - /health fields.
 */
import { ethers } from "ethers";
import { Connection } from "@solana/web3.js";
import { createServer, type Server } from "node:http";
import {
  BudgetPausedError,
  CU_COST,
  UNKNOWN_METHOD_CU,
  createBudgetRegistry,
  createCuMeter,
  isBudgetPaused,
  meteredFetch,
  meteredJsonRpc,
  rpcMethods,
} from "../cu-budget";
import { runChainLoop, type TickResult } from "../chain-loop";
import { createChunkController, fetchAdaptive } from "../chunking";
import { isRateLimit, withBackoff } from "../rate-limit";
import { createApiHandler } from "../exchange-api";
import { loadExchangeConfig } from "../exchange-config";
import { chainProfile, PROFILES } from "../profiles";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

function captureLog() {
  const lines: { level: string; text: string }[] = [];
  return {
    lines,
    log: {
      warn: (text: string) => lines.push({ level: "warn", text }),
      error: (text: string) => lines.push({ level: "error", text }),
      info: (text: string) => lines.push({ level: "info", text }),
    },
  };
}

function throwsPaused(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof BudgetPausedError && isBudgetPaused(error);
  }
}

const DEC_20 = Date.parse("2026-12-20T10:00:00Z");

async function main() {
  // ── the CU table ───────────────────────────────────────────────────────────
  {
    check(
      CU_COST.eth_getLogs === 60 && CU_COST.eth_blockNumber === 10 && CU_COST.eth_getBlockByNumber === 20 && CU_COST.eth_call === 26 && CU_COST.eth_chainId === 0,
      "EVM CU costs match Alchemy's table (getLogs 60, blockNumber 10, getBlockByNumber 20, call 26, chainId 0)",
    );
    check(
      CU_COST.getSignaturesForAddress === 40 && CU_COST.getTransaction === 40 && CU_COST.getSlot === 20 && CU_COST.getAccountInfo === 10,
      "Solana CU costs match Alchemy's table (getSignaturesForAddress 40, getTransaction 40, getSlot 20, getAccountInfo 10)",
    );
    check(rpcMethods('{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}').join() === "eth_blockNumber", "rpcMethods: one request");
    check(
      rpcMethods(new TextEncoder().encode('[{"method":"eth_blockNumber"},{"method":"eth_getLogs"}]')).join() === "eth_blockNumber,eth_getLogs",
      "rpcMethods: a batch body (bytes) lists every method",
    );
    check(rpcMethods("not json")[0] === "(unreadable request)", "rpcMethods: an unreadable body is still charged");
  }

  // ── warn at 80%, pause at 100%, resume next UTC day ────────────────────────────
  {
    let now = DEC_20;
    const { lines, log } = captureLog();
    const meter = createCuMeter({ network: "hyperevm-testnet", dailyBudget: 1_000, now: () => now, log });
    for (let i = 0; i < 13; i++) meter.charge("eth_getLogs"); // 780
    check(lines.length === 0 && !meter.paused(), "below 80%: no log line, not paused");
    meter.charge("eth_blockNumber"); // 790
    meter.charge("eth_blockNumber"); // 800
    check(lines.length === 1 && lines[0].level === "warn" && /800 of 1000 CU.*80%/.test(lines[0].text), "80%: one warning line with used/budget");
    meter.charge("eth_blockNumber"); // 810
    check(lines.length === 1, "the warning is not repeated");
    for (let i = 0; i < 3; i++) meter.charge("eth_getLogs"); // 990
    check(!meter.paused(), "990 of 1000: still polling");
    meter.charge("eth_blockNumber"); // 1000
    check(meter.paused(), "100%: paused");
    const pauseLine = lines.find((l) => l.level === "error");
    check(!!pauseLine && /paused until 2026-12-21T00:00:00\.000Z/.test(pauseLine.text) && /other chains are not affected/.test(pauseLine.text), "pause line names the resume time (next UTC midnight)");
    check(throwsPaused(() => meter.charge("eth_blockNumber")), "a request while paused throws BudgetPausedError");
    check(meter.snapshot().used === 1000, "the refused request is not counted");
    check(meter.msUntilResume() === 14 * 3600_000, "msUntilResume: 14 h from 10:00 UTC");

    const snap = meter.snapshot();
    check(
      snap.network === "hyperevm-testnet" && snap.day === "2026-12-20" && snap.budget === 1000 && snap.percent === 100 && snap.paused && snap.resumesAt === "2026-12-21T00:00:00.000Z",
      "snapshot: network, day, budget, percent, paused, resumesAt",
    );
    check(snap.byMethod.eth_getLogs.calls === 16 && snap.byMethod.eth_getLogs.cu === 960 && snap.byMethod.eth_blockNumber.cu === 40 && snap.calls === 20, "snapshot: calls and CU per method");

    now = Date.parse("2026-12-20T23:59:59Z");
    check(meter.paused(), "still paused at 23:59:59 UTC");
    now = Date.parse("2026-12-21T00:00:00Z");
    check(!meter.paused(), "next UTC day: resumed");
    check(lines.some((l) => l.level === "info" && /new UTC day 2026-12-21, polling resumed/.test(l.text)), "resume line logged");
    const fresh = meter.snapshot();
    check(fresh.used === 0 && fresh.day === "2026-12-21" && Object.keys(fresh.byMethod).length === 0, "the counter starts the new day at zero");
    meter.charge("eth_getLogs");
    check(meter.snapshot().used === 60, "requests go out again");
  }

  // ── budget 0, unknown methods ────────────────────────────────────────────────
  {
    const { lines, log } = captureLog();
    const off = createCuMeter({ network: "sepolia", dailyBudget: 0, now: () => DEC_20, log });
    for (let i = 0; i < 100; i++) off.charge("eth_getLogs");
    check(!off.paused() && off.snapshot().used === 6000 && off.snapshot().percent === null && lines.length === 0, "budget 0: counted, never paused, no lines");
    off.charge("eth_somethingNew");
    off.charge("eth_somethingNew");
    check(off.snapshot().byMethod.eth_somethingNew.cu === 2 * UNKNOWN_METHOD_CU, `unknown method charged ${UNKNOWN_METHOD_CU} CU`);
    check(lines.filter((l) => /not in the CU table/.test(l.text)).length === 1, "unknown method: warned once");
  }

  // ── isolation: only the spent chain pauses ───────────────────────────────────────
  {
    let now = DEC_20;
    const { log } = captureLog();
    const budgets = createBudgetRegistry((n) => (n === "hyperevm-testnet" ? 100 : 1_000), { now: () => now, log });
    check(budgets.meter("hyperevm-testnet") === budgets.meter("hyperevm-testnet"), "one meter per chain, shared by its sources");

    const ticks: Record<string, number> = { "hyperevm-testnet": 0, sepolia: 0 };
    const loops = ["hyperevm-testnet", "sepolia"].map((network) => {
      const meter = budgets.meter(network);
      let rounds = 0;
      const tick = async (): Promise<TickResult> => {
        ticks[network]++;
        try {
          meter.charge(["eth_blockNumber", "eth_getLogs"]); // 70 CU per tick
        } catch {
          return { found: 0, upToDate: true, failed: true };
        }
        return { found: 0, upToDate: true, failed: false };
      };
      const sleep = async (ms: number) => {
        now += ms;
      };
      return runChainLoop({ pollIntervalMs: 30_000, idleMaxMs: 30_000 }, tick, sleep, { shouldStop: () => ++rounds > 10, meter });
    });
    await Promise.all(loops);
    check(budgets.meter("hyperevm-testnet").paused(), "hyperevm-testnet: paused after 2 ticks (140 of 100 CU)");
    check(ticks["hyperevm-testnet"] === 2, `hyperevm-testnet: no tick while paused (${ticks["hyperevm-testnet"]} ticks)`);
    check(ticks.sepolia === 10 && !budgets.meter("sepolia").paused(), `sepolia keeps polling (${ticks.sepolia} ticks)`);
    const snaps = budgets.snapshots();
    check(snaps.length === 2 && snaps.find((s) => s.network === "sepolia")!.used === 700, "snapshots: one per chain");
  }

  // ── a paused loop resumes on the next UTC day ──────────────────────────────────
  {
    let now = Date.parse("2026-12-20T23:00:00Z");
    const { log } = captureLog();
    const meter = createCuMeter({ network: "solana-devnet", dailyBudget: 100, now: () => now, log });
    meter.charge(["getSignaturesForAddress", "getSignaturesForAddress", "getSignaturesForAddress"]); // 120: paused
    const sleeps: number[] = [];
    const tickTimes: string[] = [];
    let rounds = 0;
    await runChainLoop(
      { pollIntervalMs: 30_000, idleMaxMs: 30_000 },
      async () => {
        tickTimes.push(new Date(now).toISOString());
        meter.charge("getSignaturesForAddress");
        return { found: 0, upToDate: true, failed: false };
      },
      async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      { shouldStop: () => ++rounds > 8, meter },
    );
    check(sleeps.slice(0, 6).every((ms) => ms === 600_000), "paused: no tick, the loop sleeps in steps of at most 10 min");
    check(tickTimes[0] === "2026-12-21T00:00:00.000Z", `first tick at midnight UTC (${tickTimes[0]})`);
    check(tickTimes.length === 2 && meter.snapshot().day === "2026-12-21" && meter.snapshot().used === 80, "resumed on 2026-12-21, counting from zero");
  }

  // ── never retried as a rate limit; never shrinks the range ─────────────────────
  {
    const paused = new BudgetPausedError("sepolia", "2026-12-21T00:00:00.000Z");
    check(!isRateLimit(paused) && !isRateLimit(new Error("wrapped", { cause: paused })), "isRateLimit is false for a spent budget");
    check(isBudgetPaused(new Error("wrapped", { cause: paused })) && isBudgetPaused(new Error(paused.message)), "isBudgetPaused sees through a cause chain and a copied message");
    let attempts = 0;
    try {
      await withBackoff(
        async () => {
          attempts++;
          throw paused;
        },
        "test",
        { attempts: 5, baseMs: 1, capMs: 1, sleep: async () => {} },
      );
    } catch {
      // expected
    }
    check(attempts === 1, "withBackoff does not retry a spent budget");

    const controller = createChunkController({ min: 10, max: 10_000 });
    let calls = 0;
    let thrown: unknown = null;
    try {
      await fetchAdaptive(
        1,
        50_000,
        async () => {
          calls++;
          throw paused;
        },
        { controller, timeoutBackoff: { baseMs: 1, capMs: 1 }, sleep: async () => {}, label: "test" },
      );
    } catch (error) {
      thrown = error;
    }
    check(calls === 1 && isBudgetPaused(thrown) && controller.size === 10_000, "fetchAdaptive: one call, error up at once, range still 10,000");
  }

  // ── wiring: ethers, web3.js, the Exchange JsonRpc (local mock server) ──────────
  {
    const hits: string[] = [];
    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        hits.push(...list.map((r: { method: string }) => r.method));
        const answer = (r: { id: number; method: string }) => ({
          jsonrpc: "2.0",
          id: r.id,
          result: r.method === "eth_getLogs" ? [] : r.method === "getSlot" ? 1234 : "0x10",
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as { port: number }).port;
    const { log } = captureLog();

    try {
      // ethers JsonRpcProvider with the same preflightFunc as index.ts.
      const evmMeter = createCuMeter({ network: "sepolia", dailyBudget: 130, now: () => DEC_20, log });
      const req = new ethers.FetchRequest(`http://127.0.0.1:${port}/evm`);
      req.retryFunc = async () => false;
      req.preflightFunc = async (r) => {
        evmMeter.charge(rpcMethods(r.body));
        return r;
      };
      const provider = new ethers.JsonRpcProvider(req, 11155111, { staticNetwork: true, batchMaxCount: 1 });
      check((await provider.getBlockNumber()) === 16, "ethers: request answered by the mock");
      await provider.getLogs({ address: "0x1111111111111111111111111111111111111111", fromBlock: 1, toBlock: 10 });
      check(evmMeter.snapshot().used === 70 && hits.join() === "eth_blockNumber,eth_getLogs", "ethers: eth_blockNumber 10 + eth_getLogs 60 charged");
      await provider.getLogs({ address: "0x1111111111111111111111111111111111111111", fromBlock: 11, toBlock: 20 });
      check(evmMeter.paused(), "ethers: paused at 130 of 130");
      let error: unknown = null;
      try {
        await provider.getLogs({ address: "0x1111111111111111111111111111111111111111", fromBlock: 21, toBlock: 30 });
      } catch (e) {
        error = e;
      }
      check(isBudgetPaused(error) && hits.length === 3, "ethers: a paused request is never sent");
      provider.destroy();

      // @solana/web3.js Connection with meteredFetch.
      hits.length = 0;
      const solMeter = createCuMeter({ network: "solana-devnet", dailyBudget: 40, now: () => DEC_20, log });
      const connection = new Connection(`http://127.0.0.1:${port}/sol`, { commitment: "finalized", disableRetryOnRateLimit: true, httpAgent: false, fetch: meteredFetch(solMeter) });
      check((await connection.getSlot()) === 1234 && solMeter.snapshot().used === 20, "web3.js: getSlot answered and charged 20 CU");
      await connection.getSlot();
      check(solMeter.paused(), "web3.js: paused at 40 of 40");
      error = null;
      try {
        await connection.getSlot();
      } catch (e) {
        error = e;
      }
      check(isBudgetPaused(error) && hits.length === 2, "web3.js: a paused request is never sent");

      // Exchange JsonRpc.
      hits.length = 0;
      const exMeter = createCuMeter({ network: "base-sepolia", dailyBudget: 1_000, now: () => DEC_20, log });
      const { createJsonRpc } = await import("../exchange-rpc");
      const rpc = meteredJsonRpc(exMeter, createJsonRpc(`http://127.0.0.1:${port}/ex`));
      await rpc("eth_getBlockByNumber", ["finalized", false]);
      check(exMeter.snapshot().byMethod.eth_getBlockByNumber?.cu === 20 && hits.join() === "eth_getBlockByNumber", "Exchange JsonRpc: eth_getBlockByNumber charged 20 CU");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  }

  // ── profile defaults and /health ────────────────────────────────────────────────
  {
    check(chainProfile("hyperevm-testnet", {}).dailyCuBudget === 1_700_000 && chainProfile("solana-devnet", {}).dailyCuBudget === 5_000_000, "testnet budgets derived from the envelope (cu-plan.ts): 1.7M on HyperEVM, 5M on Solana (Register + Wallet + Exchange, capped at allocation / 5)");
    check(chainProfile("base-sepolia", { NETWORK_PROFILE: "mainnet" }).dailyCuBudget === 5_000_000 && PROFILES.mainnet.base.pollIntervalMs === 4_000, "mainnet budgets capped at allocation / 5 (5M)");
    check(chainProfile("sepolia", { PROFILE_ETHEREUM_DAILY_CU_BUDGET: "0" }).dailyCuBudget === 0, "PROFILE_<FAMILY>_DAILY_CU_BUDGET overrides (0 = off)");

    const { log } = captureLog();
    const budgets = createBudgetRegistry(() => 100, { now: () => DEC_20, log });
    budgets.meter("hyperevm-testnet").charge(["eth_getLogs", "eth_getLogs"]);
    const cfg = loadExchangeConfig({});
    const db = { listSettlements: async () => [], settlementsOfTx: async () => [], readCursors: async () => new Map() };
    const handle = createApiHandler({
      cfg,
      db,
      health: () => ({ profile: "testnet", budgets: budgets.snapshots(), reorgs: [{ network: "sepolia", reorgs: 1, missing: 0, lastReorg: null }] }),
    });
    const r = await handle("GET", "/health");
    const body = JSON.parse(r.body);
    const hyper = body.budgets?.[0];
    check(r.status === 200 && body.ok === true && body.profile === "testnet", "/health: 200, ok, profile");
    check(hyper?.network === "hyperevm-testnet" && hyper.used === 120 && hyper.paused === true && hyper.resumesAt === "2026-12-21T00:00:00.000Z", "/health: per-chain used, paused and resumesAt");
    check(body.reorgs?.[0]?.reorgs === 1, "/health: reorg counters");
    check(r.headers["cache-control"] === "no-store", "/health: not cached");

    const broken = createApiHandler({ cfg, db, health: () => { throw new Error("boom"); } });
    const b = await broken("GET", "/health");
    check(b.status === 200 && JSON.parse(b.body).ok === true, "/health stays 200 when the extra fields fail (a failing check would restart the replica)");
  }

  console.log(failures === 0 ? "\nall CU budget tests passed" : `\n${failures} failure(s)`);
  // exitCode, not process.exit(): exiting with fetch sockets still closing trips a libuv assertion on Windows.
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
