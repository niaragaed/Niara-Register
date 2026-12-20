/**
 * Network profiles: how often each chain is polled, how far an idle chain backs
 * off, the eth_getLogs range ceiling and the confirmation depth. One profile is
 * active per process, from NETWORK_PROFILE:
 *
 * - `testnet` (the default, every chain today): adaptive. A tick that found
 *   events resets the interval to `pollIntervalMs`; each tick with no events
 *   doubles it, up to `idleMaxMs`; a tick that ends behind the head runs the
 *   next one at once. The values keep the whole Register under 0.3M Alchemy CU
 *   per day (projection: docs/alchemy-usage.md, F1).
 * - `mainnet`: short intervals for near real time. Not enabled anywhere yet;
 *   its projected cost is in the same document.
 *
 * `maxBlockRange` is 10,000 everywhere: Alchemy Pay As You Go accepts 10,000
 * blocks per eth_getLogs on testnets ("All Other Chains") and announced a
 * 10K cap on more networks from February 1. A refused range is still halved
 * by chunking.ts.
 *
 * Precedence for a source's value: its own existing variable (e.g.
 * HYPEREVM_POLL_INTERVAL_MS, BLOCK_RANGE_CHUNK, HYPEREVM_CONFIRMACOES) >
 * PROFILE_<FAMILY>_{POLL_MS,IDLE_MAX_MS,MAX_BLOCK_RANGE,CONFIRMATIONS,OVERLAP_BLOCKS,DAILY_CU_BUDGET} > the profile.
 * Startup prints the effective values and every override found.
 */

export type ChainFamily = "ethereum" | "base" | "robinhood" | "hyperevm" | "tempo" | "solana";
export type ProfileName = "testnet" | "mainnet";

export type ChainProfile = {
  /** Interval after a tick that found events (and the first one). */
  pollIntervalMs: number;
  /** Ceiling of the idle backoff (doubling from pollIntervalMs). */
  idleMaxMs: number;
  /** eth_getLogs range ceiling (EVM; 0 on Solana). */
  maxBlockRange: number;
  /** Blocks kept behind the head (EVM; Solana reads at commitment `finalized`). */
  confirmations: number;
  /**
   * Blocks re-read below the cursor in the same eth_getLogs (EVM; chain-rpc.ts):
   * about a minute of blocks, so a log a lagging node left out is read again
   * and a reorg below the cursor is noticed. Writes are idempotent.
   */
  overlapBlocks: number;
  /**
   * Alchemy CU this process may spend on the chain per UTC day (cu-budget.ts):
   * a warning at 80%, the chain's polling paused at 100% until the next UTC
   * day. 0 turns the guard off (the CU are still counted). Sized from the
   * projection in docs/alchemy-usage.md, F2: several times the expected spend,
   * so only a runaway hits it.
   */
  dailyCuBudget: number;
};

const testnet = (confirmations: number, overlapBlocks: number): ChainProfile => ({
  pollIntervalMs: 30_000,
  idleMaxMs: 300_000,
  maxBlockRange: 10_000,
  confirmations,
  overlapBlocks,
  dailyCuBudget: 100_000,
});

export const PROFILES: Record<ProfileName, Record<ChainFamily, ChainProfile>> = {
  testnet: {
    ethereum: testnet(5, 12), // 12 s blocks: 1 min of confirmations, ~2.4 min of overlap
    base: testnet(5, 30), // 2 s blocks: 10 s, 1 min
    robinhood: testnet(20, 240), // ~250 ms blocks: 5 s, 1 min
    hyperevm: testnet(2, 60), // ~1 s blocks, HyperBFT one-block finality
    tempo: testnet(2, 120), // ~0.5 s blocks, deterministic finality
    solana: { ...testnet(0, 0), maxBlockRange: 0, dailyCuBudget: 150_000 },
  },
  mainnet: {
    ethereum: { pollIntervalMs: 12_000, idleMaxMs: 24_000, maxBlockRange: 10_000, confirmations: 3, overlapBlocks: 12, dailyCuBudget: 750_000 },
    base: { pollIntervalMs: 4_000, idleMaxMs: 8_000, maxBlockRange: 10_000, confirmations: 10, overlapBlocks: 30, dailyCuBudget: 4_000_000 },
    robinhood: { pollIntervalMs: 4_000, idleMaxMs: 8_000, maxBlockRange: 10_000, confirmations: 40, overlapBlocks: 240, dailyCuBudget: 4_000_000 },
    hyperevm: { pollIntervalMs: 4_000, idleMaxMs: 8_000, maxBlockRange: 10_000, confirmations: 2, overlapBlocks: 60, dailyCuBudget: 4_000_000 },
    tempo: { pollIntervalMs: 4_000, idleMaxMs: 8_000, maxBlockRange: 10_000, confirmations: 2, overlapBlocks: 120, dailyCuBudget: 4_000_000 },
    solana: { pollIntervalMs: 4_000, idleMaxMs: 8_000, maxBlockRange: 0, confirmations: 0, overlapBlocks: 0, dailyCuBudget: 5_000_000 },
  },
};

/** Network slug (as stored in the database) → chain family. */
export const NETWORK_FAMILY = {
  sepolia: "ethereum",
  "base-sepolia": "base",
  "robinhood-testnet": "robinhood",
  "hyperevm-testnet": "hyperevm",
  "tempo-testnet": "tempo",
  "solana-devnet": "solana",
} as const satisfies Record<string, ChainFamily>;

export type IndexedNetwork = keyof typeof NETWORK_FAMILY;

type Env = Record<string, string | undefined>;

export function profileName(env: Env = process.env): ProfileName {
  const raw = (env.NETWORK_PROFILE ?? "testnet").trim().toLowerCase();
  if (raw !== "testnet" && raw !== "mainnet") throw new Error(`NETWORK_PROFILE must be "testnet" or "mainnet", got "${env.NETWORK_PROFILE}"`);
  return raw;
}

function positive(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return n;
}

/** The active profile's values for one network, with the PROFILE_<FAMILY>_* overrides applied. */
export function chainProfile(network: IndexedNetwork, env: Env = process.env): ChainProfile {
  const family = NETWORK_FAMILY[network];
  const base = PROFILES[profileName(env)][family];
  const p = `PROFILE_${family.toUpperCase()}_`;
  const pollIntervalMs = positive(env, `${p}POLL_MS`, base.pollIntervalMs);
  return {
    pollIntervalMs,
    idleMaxMs: Math.max(pollIntervalMs, positive(env, `${p}IDLE_MAX_MS`, base.idleMaxMs)),
    maxBlockRange: positive(env, `${p}MAX_BLOCK_RANGE`, base.maxBlockRange),
    confirmations: positive(env, `${p}CONFIRMATIONS`, base.confirmations),
    overlapBlocks: positive(env, `${p}OVERLAP_BLOCKS`, base.overlapBlocks),
    dailyCuBudget: positive(env, `${p}DAILY_CU_BUDGET`, base.dailyCuBudget),
  };
}

/** Existing per-source variables that override the profile (kept so deployments keep working). */
export const SOURCE_OVERRIDES = [
  "POLL_INTERVAL_MS",
  "BLOCK_RANGE_CHUNK",
  "SOLANA_POLL_INTERVAL_MS",
  "PMES_SOLANA_POLL_INTERVAL_MS",
  "EXCHANGE_POLL_INTERVAL_MS",
  "EXCHANGE_SOLANA_POLL_INTERVAL_MS",
  ...["BASE", "ROBINHOOD", "HYPEREVM", "TEMPO"].flatMap((p) => [`${p}_POLL_INTERVAL_MS`, `${p}_BLOCK_RANGE_CHUNK`, `${p}_CONFIRMACOES`]),
  ...["BASE_SEPOLIA", "ROBINHOOD", "TEMPO", "HYPEREVM"].flatMap((p) => [`EXCHANGE_${p}_POLL_INTERVAL_MS`, `EXCHANGE_${p}_MAX_BLOCK_RANGE`]),
];

/** Startup lines: the effective profile per network, then every override that is set. */
export function describeProfiles(env: Env = process.env): string[] {
  const s = (ms: number) => `${ms / 1000} s`;
  const lines = (Object.keys(NETWORK_FAMILY) as IndexedNetwork[]).map((n) => {
    const p = chainProfile(n, env);
    const evm = n === "solana-devnet" ? "commitment finalized" : `range ${p.maxBlockRange}, confirmations ${p.confirmations}, overlap ${p.overlapBlocks}`;
    return `profile ${profileName(env)} — ${n}: poll ${s(p.pollIntervalMs)}, idle backoff up to ${s(p.idleMaxMs)}, ${evm}, ${p.dailyCuBudget > 0 ? `CU budget ${p.dailyCuBudget}/day` : "CU budget off"}`;
  });
  const set = [...SOURCE_OVERRIDES, ...Object.keys(env).filter((k) => k.startsWith("PROFILE_"))].filter((k) => env[k] !== undefined && env[k] !== "");
  for (const k of [...new Set(set)].sort()) lines.push(`profile override: ${k}=${env[k]} (overrides the ${profileName(env)} profile for its source)`);
  return lines;
}

/**
 * Adaptive tick interval. `next` returns how long to wait before the next tick:
 *
 *   behind the head      → 0 (catch up at once)
 *   events found         → interval back to pollIntervalMs
 *   nothing found        → current interval, then doubled for the next idle tick, up to idleMaxMs
 *   the tick failed      → current interval, unchanged (never spin on errors)
 */
export function createAdaptivePoll(p: { pollIntervalMs: number; idleMaxMs: number }) {
  const base = Math.max(0, p.pollIntervalMs);
  const max = Math.max(base, p.idleMaxMs);
  let interval = base;
  return {
    get interval() {
      return interval;
    },
    next(r: { found: number; upToDate: boolean; failed?: boolean }): number {
      if (r.failed) return interval;
      if (r.found > 0) interval = base;
      if (!r.upToDate) return 0;
      if (r.found > 0) return interval;
      const wait = interval;
      interval = Math.min(max, Math.max(1, interval) * 2);
      return wait;
    },
  };
}
