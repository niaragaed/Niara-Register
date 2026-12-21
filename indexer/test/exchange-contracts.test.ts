/**
 * Several NiaraSettlement contracts per EVM chain (R2): the retired contract's
 * history and the redeployed contract's new trades, read by one source with
 * one eth_getLogs per range. In-memory RPC and database: no network, no
 * database. The logs are built with the real event ABI; token metadata and
 * the block time come from the Base Sepolia fixtures.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { loadExchangeConfig, parseSettlements, type EvmExchangeConfig } from "../exchange-config";
import { EXCHANGE_EVM_ABI, type RawLog } from "../exchange-decode";
import type { ExchangeDb, SettlementRow } from "../exchange-db";
import { contractSource, createEvmSettlementSource } from "../exchange-evm";
import type { JsonRpc } from "../exchange-rpc";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

const OLD = "0x14c6f9ded6c97f67149b4305c57331f9d3820b6f"; // retired NiaraSettlement (Deploy.s.sol, all three chains)
const NEW = "0xfdef67ed2b3b0b30e16db4834a7ff74eb0c5c8de"; // redeployed NiaraSettlement (RedeploySettlement.s.sol, Base Sepolia)
const DISTRIBUTOR = "0x4b10ff1a44aca4118f75b1f326cc2ee46b73add4"; // unchanged by the redeploy
const TEQTY = "0x0f1c771c8943cd7ec2b4c654ceea49b41336bdd7";
const USDT = "0x4ed579b02b53d050624c0f04fb1f4d9b1d347457";
const BUYER = "0x20ffbc64d8b8941003e0b10e07a4e0bfacecae85";
const SELLER = "0xeda1a2ed4b76c8f0ee471b4db750cadbf6fd9e06";

const raw = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8"));
const tokens = raw("base-sepolia-tokens.raw.json").tokens as Record<string, { symbol: string; decimals: string }>;
const blockTimestamp = (raw("base-sepolia-settle-block.raw.json").result as { timestamp: string }).timestamp;

const iface = new ethers.Interface(EXCHANGE_EVM_ABI);
const hex = (n: number) => `0x${n.toString(16)}`;
let txCounter = 0;

/** One settle transaction: Settled from `contract`, then FeeRecorded from the distributor (as recordFee emits it). */
function trade(contract: string, block: number, fee = BigInt(1_250_000)): { tx: string; logs: RawLog[] } {
  const tx = ethers.toBeHex(++txCounter, 32);
  const settled = iface.encodeEventLog("Settled", [
    ethers.toBeHex(txCounter, 16),
    TEQTY,
    USDT,
    BUYER,
    SELLER,
    ethers.parseUnits("10", 18),
    BigInt(250_000_000),
    fee,
  ]);
  const feeRecorded = iface.encodeEventLog("FeeRecorded", [TEQTY, USDT, fee, fee / BigInt(5), true]);
  const base = { blockNumber: hex(block), transactionHash: tx };
  return {
    tx,
    logs: [
      { ...base, address: contract, topics: settled.topics, data: settled.data, logIndex: "0x1" },
      { ...base, address: DISTRIBUTOR, topics: feeRecorded.topics, data: feeRecorded.data, logIndex: "0x2" },
    ],
  };
}

type GetLogsCall = { from: number; to: number; address: string[] };

function chain(logs: RawLog[], head: number) {
  const getLogs: GetLogsCall[] = [];
  let calls = 0;
  const rpc: JsonRpc = async <T,>(method: string, params: unknown[]): Promise<T> => {
    calls++;
    if (method === "eth_getBlockByNumber" && params[0] === "finalized") return { number: hex(head) } as T;
    if (method === "eth_getBlockByNumber") return { timestamp: blockTimestamp } as T;
    if (method === "eth_call") {
      const [{ to, data }] = params as [{ to: string; data: string }];
      return (data === "0x95d89b41" ? tokens[to].symbol : tokens[to].decimals) as T;
    }
    if (method === "eth_getLogs") {
      const [f] = params as [{ fromBlock: string; toBlock: string; address: string[]; topics: string[][] }];
      const call = { from: Number(f.fromBlock), to: Number(f.toBlock), address: f.address.map((a) => a.toLowerCase()) };
      getLogs.push(call);
      return logs.filter(
        (l) => Number(l.blockNumber) >= call.from && Number(l.blockNumber) <= call.to && call.address.includes(l.address.toLowerCase()) && f.topics[0].includes(l.topics[0]),
      ) as T;
    }
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, getLogs, calls: () => calls };
}

/** In-memory registro_checkpoints + exchange_settlements; `writes` lists every row ever written (re-writes included). */
function memory() {
  const rows = new Map<string, SettlementRow>();
  const writes: SettlementRow[] = [];
  const cursors = new Map<string, number>();
  const cursorWrites: { source: string; value: number }[][] = [];
  const db: ExchangeDb = {
    async saveSettlements(r) {
      for (const x of r) {
        writes.push(x);
        rows.set(`${x.network}:${x.tx_hash}:${x.log_index}`, x);
      }
    },
    async readCursor(s, f) {
      return cursors.get(s) ?? f;
    },
    async saveCursor(s, v) {
      cursors.set(s, v);
    },
    async saveCursors(list) {
      cursorWrites.push(list);
      for (const c of list) cursors.set(c.source, c.value);
    },
  };
  return { rows, writes, cursors, cursorWrites, db };
}

const BASE_ENV = {
  EXCHANGE_BASE_SEPOLIA_RPC_URL: "https://base-sepolia.g.alchemy.com/v2/test-key",
  EXCHANGE_BASE_SEPOLIA_CASHBACK_DISTRIBUTOR: DISTRIBUTOR,
};
const cfgOf = (env: Record<string, string>, extra: Partial<EvmExchangeConfig> = {}): EvmExchangeConfig => ({
  ...(loadExchangeConfig({ ...BASE_ENV, ...env }).sources.find((s) => s.network === "base-sepolia") as EvmExchangeConfig),
  ...extra,
});
const backoff = { attempts: 3, baseMs: 1, capMs: 1 };
const sleep = async () => {};
const NET = "exchange-base-sepolia";
const OLD_CP = contractSource(NET, OLD);
const NEW_CP = contractSource(NET, NEW);

// Timeline shared by the scenarios: the old contract deployed at 1000, the new one at 5000
// (phase 1: deployed, no role), wired at phase 2 (block 5500); head 8000.
const oldEarly = trade(OLD, 1500);
const oldLate = trade(OLD, 4800);
const newFirst = trade(NEW, 6000);
const newSecond = trade(NEW, 7000);
const LOGS = [...oldEarly.logs, ...oldLate.logs, ...newFirst.logs, ...newSecond.logs];
const HEAD = 8000;
const LIST = `${OLD}:1000,${NEW}:5000`;

(async () => {
  console.log("\n— EXCHANGE_<P>_SETTLEMENTS parsing —");
  {
    const p = parseSettlements(` ${NEW.toUpperCase().replace("0X", "0x")}:5000 , ${OLD}:1000:5500 `);
    check(
      "contracts" in p && p.contracts.length === 2 && p.contracts[0].address === OLD && p.contracts[0].endBlock === 5500 && p.contracts[1].address === NEW && p.contracts[1].endBlock === null,
      "spaces and hex case ignored, sorted by start block, optional end block",
    );
    const bad = (raw: string, why: string) => check("error" in parseSettlements(raw), `rejected: ${why}`);
    bad("", "empty list");
    bad(`${OLD}`, "no start block");
    bad(`${OLD}:abc`, "start block not a number");
    bad(`${OLD}:10:5`, "end block before start block");
    bad(`${OLD}:10:20:30`, "extra field");
    bad(`${OLD}:10,${OLD.toUpperCase().replace("0X", "0x")}:20`, "same address twice");
    bad(`0x1234:10`, "malformed address");
  }

  console.log("\n— config: list and single-variable fallback —");
  {
    const single = cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENT: OLD, EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1000" });
    check(
      single.missing.length === 0 && single.settlements.length === 1 && single.settlements[0].address === OLD && single.settlements[0].startBlock === 1000 && single.settlements[0].endBlock === null,
      "fallback: SETTLEMENT + START_BLOCK = one open-ended contract",
    );
    check(single.settlementsVariable === "EXCHANGE_BASE_SEPOLIA_SETTLEMENT" && single.settlement === OLD && single.startBlock === 1000, "fallback: current contract and start block as before");
    const list = cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: LIST });
    check(list.missing.length === 0 && list.settlements.length === 2, "list alone: configured, SETTLEMENT and START_BLOCK not required");
    check(list.settlement === NEW && list.startBlock === 1000 && list.legacySettlement === null, "list: current contract = newest open-ended entry; network start = lowest start block");
    const both = cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: `${NEW}:5000`, EXCHANGE_BASE_SEPOLIA_SETTLEMENT: OLD, EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1000" });
    check(both.settlements.length === 1 && both.settlements[0].address === NEW && both.legacySettlement === OLD, "list set: it wins over SETTLEMENT, which is still remembered as the pre-R2 address");
    const malformed = cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: `${OLD}:10:5`, EXCHANGE_BASE_SEPOLIA_SETTLEMENT: OLD, EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1000" });
    check(malformed.missing.some((m) => m.startsWith("EXCHANGE_BASE_SEPOLIA_SETTLEMENTS (malformed")), "malformed list: network not configured (no silent fallback to the single address)");
    check(cfgOf({}).missing.includes("EXCHANGE_BASE_SEPOLIA_SETTLEMENT") && cfgOf({}).missing.includes("EXCHANGE_BASE_SEPOLIA_START_BLOCK"), "nothing set: the single variables are reported missing, as before");
    const retired = cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: `${OLD}:1000:5500` });
    check(retired.settlement === OLD, "every contract retired: the current contract is the last one");
    const hyper = loadExchangeConfig({ EXCHANGE_HYPEREVM_ENABLED: "1", EXCHANGE_HYPEREVM_RPC_URL: "https://hyperliquid-testnet.g.alchemy.com/v2/k", EXCHANGE_HYPEREVM_CASHBACK_DISTRIBUTOR: DISTRIBUTOR, EXCHANGE_HYPEREVM_SETTLEMENTS: `${NEW}:42` }).sources.find((s) => s.network === "hyperevm-testnet") as EvmExchangeConfig;
    check(hyper.missing.length === 0 && hyper.settlements[0].startBlock === 42, "HyperEVM: same variable, configurable once deployed");
  }

  console.log("\n— history from the old address and new trades from the new one, in one range —");
  {
    const forgedBeforeStart = trade(NEW, 4000); // the new address, below its start block: never read
    const c = chain([...LOGS, ...forgedBeforeStart.logs], HEAD);
    const m = memory();
    const source = createEvmSettlementSource({ cfg: cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: LIST }, { maxBlockRange: 10_000 }), rpc: c.rpc, db: m.db, backoff, sleep });
    await source.start();
    check(source.cursor === 999, "fresh start: network cursor = lowest start block − 1");
    const r = await source.cycle();
    check(c.getLogs.length === 1, `one eth_getLogs for both contracts (${c.getLogs.length})`);
    check(
      c.getLogs[0].from === 1000 && c.getLogs[0].to === HEAD && [OLD, NEW, DISTRIBUTOR].every((a) => c.getLogs[0].address.includes(a)) && c.getLogs[0].address.length === 3,
      "its address array: old, new and the distributor",
    );
    check(r.upToDate && r.saved === 4 && m.rows.size === 4, `four settlements stored (${m.rows.size})`);
    const byTx = new Map([...m.rows.values()].map((x) => [x.tx_hash, x]));
    check(byTx.get(oldEarly.tx)?.contract_address === OLD && byTx.get(oldLate.tx)?.contract_address === OLD, "history rows keep the old address");
    check(byTx.get(newFirst.tx)?.contract_address === NEW && byTx.get(newSecond.tx)?.contract_address === NEW, "new rows keep the new address");
    check(byTx.get(newFirst.tx)?.cashback === "250000", "a new-contract trade gets its cashback from the same distributor");
    check(!byTx.has(forgedBeforeStart.tx), "a Settled from the new address below its start block is not stored");
    check(m.cursors.get(NET) === HEAD && m.cursors.get(OLD_CP) === HEAD && m.cursors.get(NEW_CP) === HEAD, "network cursor and both contract checkpoints at the head");
    check(m.cursorWrites.length === 1 && m.cursorWrites[0].length === 3, "the three cursors written together, in one write");
    const again = await source.cycle();
    check(again.saved === 0 && c.getLogs.length === 1, "next cycle at the head: nothing re-read");
  }

  console.log("\n— restart at the switch —");
  {
    const c = chain(LOGS, HEAD);
    const m = memory();
    const cfg = cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: LIST }, { maxBlockRange: 500, minBlockRange: 500, maxRangesPerCycle: 9 });
    const first = createEvmSettlementSource({ cfg, rpc: c.rpc, db: m.db, backoff, sleep });
    await first.start();
    await first.cycle(); // 9 ranges of 500 from 1000: up to 5499, just past the new contract's start, before its first trade
    check(first.cursor === 5499 && m.cursors.get(OLD_CP) === 5499 && m.cursors.get(NEW_CP) === 5499, `stopped at the switch: every cursor at 5499 (${first.cursor})`);
    check(c.getLogs.filter((g) => g.to < 5000).every((g) => !g.address.includes(NEW)), "before the new contract's start block it is not asked for");
    check(c.getLogs.filter((g) => g.from >= 5000).every((g) => g.address.includes(NEW) && g.address.includes(OLD)), "from its start block both contracts are in the same call");
    const second = createEvmSettlementSource({ cfg, rpc: c.rpc, db: m.db, backoff, sleep });
    await second.start();
    check(second.cursor === 5499, "restart: resumes at the saved cursor");
    while (!(await second.cycle()).upToDate);
    check(m.rows.size === 4 && m.writes.length === 4, `after the restart: four settlements, each written once (${m.writes.length} writes)`);
    const ranges = c.getLogs.map((g) => [g.from, g.to]);
    check(ranges.every(([from], i) => i === 0 || from === ranges[i - 1][1] + 1) && ranges[0][0] === 1000 && ranges.at(-1)![1] === HEAD, "ranges contiguous from 1000 to the head across the restart: no gap, no overlap");
  }

  console.log("\n— new contract added after the cursor passed its start block (late switch) —");
  {
    const c = chain(LOGS, HEAD);
    const m = memory();
    // Before R2's variable: only the old address, through the single variable, up to the head.
    // Its new-contract trades (6000, 7000) are not seen yet.
    const legacyEnv = { EXCHANGE_BASE_SEPOLIA_SETTLEMENT: OLD, EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1000" };
    const before = createEvmSettlementSource({ cfg: cfgOf(legacyEnv, { maxBlockRange: 10_000 }), rpc: c.rpc, db: m.db, backoff, sleep });
    await before.start();
    await before.cycle();
    check(m.rows.size === 2 && m.cursors.get(NET) === HEAD, "single variable: the two old trades, cursor at the head");
    // The pre-R2 indexer wrote only the network cursor: drop the contract checkpoint to replay that state.
    m.cursors.delete(OLD_CP);
    const callsBefore = c.getLogs.length;
    const after = createEvmSettlementSource({ cfg: cfgOf({ ...legacyEnv, EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: LIST }, { maxBlockRange: 1000, minBlockRange: 1000 }), rpc: c.rpc, db: m.db, backoff, sleep });
    await after.start();
    check(after.contracts.find((x) => x.address === OLD)?.covered === HEAD, "the pre-R2 address (SETTLEMENT) resumes from the network cursor: its history is not re-read");
    check(after.contracts.find((x) => x.address === NEW)?.covered === 4999 && after.cursor === 4999, "the new address starts at its start block; the network cursor goes back to it");
    await after.cycle();
    const catchUp = c.getLogs.slice(callsBefore);
    check(catchUp.length === 4 && catchUp.every((g) => g.address.length === 2 && g.address.includes(NEW) && g.address.includes(DISTRIBUTOR)), `catch-up: ${catchUp.length} ranges for the new contract and the distributor only`);
    check(m.rows.size === 4 && m.writes.length === 4, "the new contract's trades are stored, nothing old is written again");
    check(after.cursor === HEAD && m.cursors.get(NET) === HEAD && m.cursors.get(NEW_CP) === HEAD, "caught up: network cursor back at the head");
  }

  console.log("\n— upgrade with the list set at once: no history re-scan —");
  {
    const c = chain(LOGS, HEAD);
    const m = memory();
    m.cursors.set(NET, 5600); // pre-R2 network cursor, no contract checkpoint yet
    const s = createEvmSettlementSource({
      cfg: cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENT: OLD, EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1000", EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: LIST }, { maxBlockRange: 600, minBlockRange: 600 }),
      rpc: c.rpc,
      db: m.db,
      backoff,
      sleep,
    });
    await s.start();
    await s.cycle();
    check(c.getLogs.every((g) => g.from >= 5000), "nothing below the new contract's start block is asked for");
    check(c.getLogs[0].from === 5000 && c.getLogs[0].to === 5599 && c.getLogs[0].address.join() === `${NEW},${DISTRIBUTOR}`, "blocks 5000–5599: only the new contract and the distributor (the old one is covered there)");
    check(c.getLogs.slice(1).every((g) => g.address.includes(OLD) && g.address.includes(NEW)), "from 5600 on: both contracts in the same call");
    check(m.rows.size === 2 && [...m.rows.values()].every((x) => x.contract_address === NEW), "only the new trades are stored");
  }

  console.log("\n— retired contract with an end block —");
  {
    const afterRetire = trade(OLD, 6500); // cannot happen on-chain once the role is revoked; read anyway it would be a wrong row
    const c = chain([...LOGS, ...afterRetire.logs], HEAD);
    const m = memory();
    const s = createEvmSettlementSource({ cfg: cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: `${OLD}:1000:5500,${NEW}:5000` }, { maxBlockRange: 1000, minBlockRange: 1000 }), rpc: c.rpc, db: m.db, backoff, sleep });
    await s.start();
    await s.cycle();
    check(m.rows.size === 4 && ![...m.rows.values()].some((x) => x.tx_hash === afterRetire.tx), "nothing read from the retired address after its end block");
    check(c.getLogs.filter((g) => g.from > 5500).every((g) => !g.address.includes(OLD)), "ranges after the end block do not ask for the retired address");
    check(m.cursors.get(OLD_CP) === 5500 && m.cursors.get(NEW_CP) === HEAD && m.cursors.get(NET) === HEAD, "retired checkpoint stops at its end block; the network cursor follows the open contract");

    const only = chain(LOGS, HEAD);
    const m2 = memory();
    const retiredOnly = createEvmSettlementSource({ cfg: cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENTS: `${OLD}:1000:5500` }, { maxBlockRange: 10_000 }), rpc: only.rpc, db: m2.db, backoff, sleep });
    await retiredOnly.start();
    const r = await retiredOnly.cycle();
    check(r.upToDate && only.getLogs.length === 1 && only.getLogs[0].to === 5500 && retiredOnly.cursor === 5500, "only retired contracts: the scan stops at the last end block");
    const callsDone = only.calls();
    const r2 = await retiredOnly.cycle();
    check(r2.upToDate && only.calls() === callsDone, "read up to its end: no RPC call at all afterwards");
  }

  console.log("\n— single-variable fallback runs as before —");
  {
    const c = chain(LOGS, HEAD);
    const m = memory();
    const s = createEvmSettlementSource({ cfg: cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENT: OLD, EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1000" }, { maxBlockRange: 10_000 }), rpc: c.rpc, db: m.db, backoff, sleep });
    await s.start();
    await s.cycle();
    check(c.getLogs.length === 1 && c.getLogs[0].address.join() === `${OLD},${DISTRIBUTOR}`, "one eth_getLogs over the single address and the distributor, as before R2");
    check(m.rows.size === 2 && [...m.rows.values()].every((x) => x.contract_address === OLD), "only the configured address is read");
    check(m.cursors.get(NET) === HEAD && m.cursors.get(OLD_CP) === HEAD, "network cursor as before, plus the contract's checkpoint");
    const resumed = memory();
    resumed.cursors.set(NET, 4000); // a pre-R2 cursor
    const r = createEvmSettlementSource({ cfg: cfgOf({ EXCHANGE_BASE_SEPOLIA_SETTLEMENT: OLD, EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1000" }), rpc: c.rpc, db: resumed.db, backoff, sleep });
    await r.start();
    check(r.cursor === 4000, "an existing pre-R2 cursor is resumed, not the start block");
  }

  console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
})();
