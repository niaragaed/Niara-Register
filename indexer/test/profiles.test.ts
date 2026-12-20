/**
 * Network profiles (profiles.ts): profile selection and overrides, the adaptive
 * poll schedule (idle backoff, then a burst, catch-up, errors) and the Exchange
 * config defaults taken from the profile. No RPC, no database.
 */
import { chainProfile, createAdaptivePoll, describeProfiles, profileName, PROFILES } from "../profiles";
import { loadExchangeConfig } from "../exchange-config";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

// ── selection and overrides ─────────────────────────────────────────────────────

check(profileName({}) === "testnet", "testnet is the default profile");
check(profileName({ NETWORK_PROFILE: "MAINNET" }) === "mainnet", "mainnet can be selected (case-insensitive)");
let threw = false;
try {
  profileName({ NETWORK_PROFILE: "prod" });
} catch {
  threw = true;
}
check(threw, "an unknown profile is refused instead of silently using testnet");

const hyper = chainProfile("hyperevm-testnet", {});
check(hyper.maxBlockRange === 10_000 && hyper.confirmations === 2, "HyperEVM testnet: 10,000-block ranges (not 10), 2 confirmations");
check(hyper.pollIntervalMs === 30_000 && hyper.idleMaxMs === 300_000, "testnet: 30 s base, idle backoff up to 5 min");
const all = Object.values(PROFILES.testnet);
check(all.every((p) => p.maxBlockRange <= 10_000), "no testnet range above Alchemy's 10K cap");
check(chainProfile("sepolia", { NETWORK_PROFILE: "mainnet" }).pollIntervalMs === 12_000, "mainnet Sepolia-family polls every 12 s");

const tuned = chainProfile("hyperevm-testnet", { PROFILE_HYPEREVM_IDLE_MAX_MS: "600000", PROFILE_HYPEREVM_POLL_MS: "20000" });
check(tuned.idleMaxMs === 600_000 && tuned.pollIntervalMs === 20_000, "PROFILE_<FAMILY>_* overrides one chain");
check(chainProfile("sepolia", { PROFILE_HYPEREVM_POLL_MS: "1" }).pollIntervalMs === 30_000, "...and only that chain");
check(chainProfile("tempo-testnet", { PROFILE_TEMPO_POLL_MS: "60000", PROFILE_TEMPO_IDLE_MAX_MS: "1000" }).idleMaxMs === 60_000, "idle max is never below the base interval");

const lines = describeProfiles({ HYPEREVM_BLOCK_RANGE_CHUNK: "10" });
check(lines.some((l) => l.includes("hyperevm-testnet") && l.includes("range 10000")), "startup line prints the effective profile");
check(lines.some((l) => l.includes("HYPEREVM_BLOCK_RANGE_CHUNK=10")), "startup flags a per-source override that keeps the old range");

// ── adaptive poll ───────────────────────────────────────────────────────────────

const poll = createAdaptivePoll({ pollIntervalMs: 30_000, idleMaxMs: 300_000 });
const idle = Array.from({ length: 7 }, () => poll.next({ found: 0, upToDate: true }));
check(idle.join(",") === "30000,60000,120000,240000,300000,300000,300000", `idle backoff doubles up to the ceiling: ${idle.join(",")}`);
check(poll.next({ found: 3, upToDate: true }) === 30_000, "a burst resets the interval to the base");
check(poll.next({ found: 0, upToDate: true }) === 30_000 && poll.next({ found: 0, upToDate: true }) === 60_000, "then backs off again from the base");
check(poll.next({ found: 0, upToDate: false }) === 0, "behind the head: next tick at once");
check(poll.next({ found: 2, upToDate: false }) === 0 && poll.interval === 30_000, "events while catching up: at once, and the interval is back to the base");
const before = poll.interval;
check(poll.next({ found: 0, upToDate: false, failed: true }) === before && poll.interval === before, "an error waits the current interval and does not change it");

// ── Exchange defaults from the profile ──────────────────────────────────────────

const ex = loadExchangeConfig({});
const exRobinhood = ex.sources.find((s) => s.network === "robinhood-testnet");
const exHyper = ex.sources.find((s) => s.network === "hyperevm-testnet");
const exSolana = ex.sources.find((s) => s.network === "solana-devnet");
check(exRobinhood?.kind === "evm" && exRobinhood.maxBlockRange === 10_000, "Exchange Robinhood: range ceiling from the profile (was 20,000)");
check(exHyper?.kind === "evm" && exHyper.maxBlockRange === 10_000 && exHyper.rangeIntervalMs === 0, "Exchange HyperEVM: no public-RPC tuning left");
check(exSolana?.idleMaxMs === 300_000 && exSolana.pollIntervalMs === 30_000, "Exchange Solana: profile schedule");
const exOverride = loadExchangeConfig({ EXCHANGE_ROBINHOOD_MAX_BLOCK_RANGE: "500", EXCHANGE_POLL_INTERVAL_MS: "45000" });
const r2 = exOverride.sources.find((s) => s.network === "robinhood-testnet");
check(r2?.kind === "evm" && r2.maxBlockRange === 500 && r2.pollIntervalMs === 45_000, "existing Exchange variables still override the profile");

console.log(failures === 0 ? "\nprofiles: all checks passed" : `\nprofiles: ${failures} FAILURE(S)`);
if (failures) process.exit(1);
