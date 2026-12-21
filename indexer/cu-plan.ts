/**
 * Where the CU budgets come from: the team's monthly Alchemy envelope.
 *
 * The plan gives 50M CU per month to the whole team: the Register indexer
 * (this process), the Niara Wallet and, later, the Exchange engine. Explicit
 * reserves come off first; what is left is the Register's monthly allocation,
 * the guard that keeps the team inside the envelope (cu-budget.ts):
 *
 *   allocation = envelope − Wallet reserve − Exchange engine reserve − safety margin
 *              = 50M − 5M − 15M − 5M = 25M CU per month
 *
 * Each chain also has a daily budget, sized so that a busy testnet day
 * (simulation agents producing an event every few seconds) does not pause it:
 *
 *   daily budget = min(1.5 × busy-day projection, allocation / 5)
 *
 * 1.5× keeps a busy day under the 80% warning; allocation / 5 means no single
 * chain can spend more than a fifth of the month in one day. A busy day is
 * expensive (every chain busy at once costs several days of the envelope), so
 * the monthly allocation, not the daily budget, is what bounds the month:
 * warning at 80%, all Register chains paused at 100% until the next UTC
 * month (the last resort), and a warning when the month runs well ahead of
 * its pro-rata line. The arithmetic and the projection: docs/alchemy-usage.md, G.
 */

type Env = Record<string, string | undefined>;
export type CuFamily = "ethereum" | "base" | "robinhood" | "hyperevm" | "tempo" | "solana";

/** Defaults of the envelope, in CU per month. */
export const ENVELOPE_DEFAULTS = {
  /** Alchemy plan, whole team. */
  envelope: 50_000_000,
  /** Niara Wallet: about 0.04M CU over Dec 1–19 on the dashboard; reserved ~70× that for growth. */
  wallet: 5_000_000,
  /** Exchange engine (separate service, not deployed yet): unknown workload, reserved generously. */
  exchangeEngine: 15_000_000,
  /** Error margin: unflushed charges, methods priced differently than our table, local runs with the same key. */
  safety: 5_000_000,
};

/** The Wallet program guard: one 10-CU header read every 10 min (wallet-guard.ts, WALLET_PROGRAM_CHECK_MS). */
export const WALLET_GUARD_CU_PER_DAY = (86_400_000 / 600_000) * 10;

/** A busy day: one event every this many seconds on every source of the chain. */
export const BUSY_EVENT_INTERVAL_S = 5;
/** Daily budget = this × the busy-day projection (keeps a busy day under the 80% warning). */
export const BUSY_DAY_HEADROOM = 1.5;
/** No chain may spend more than allocation / this in one day. */
export const MAX_DAY_SHARE_DIVISOR = 5;

/**
 * CU per tick and per event, from Alchemy's per-method prices and the code:
 * - EVM Register tick: eth_blockNumber 10 + one eth_getLogs 60 (chain-rpc.ts);
 *   Exchange tick: eth_getBlockByNumber("finalized") 20 + eth_getLogs 60.
 * - Solana Register tick: 3 × getSignaturesForAddress 40 (solana, solana-v2,
 *   pmes-solana) + the Niara Wallet source's getSignaturesForAddress 40;
 *   Exchange tick: getSlot 20 + getSignaturesForAddress 40.
 * - Per event, worst case (each event in its own block / transaction):
 *   EVM eth_getBlockByNumber 20 for a Register event (Sepolia v1 ledger, v2 ETR)
 *   and 20 for an Exchange settlement; Solana: solana and solana-v2 both fetch
 *   the transaction (2 × getTransaction 40) plus one getAccountInfo 10, the
 *   Exchange one getTransaction 40, and the Wallet one getTransaction 40.
 * - Fixed per day: the Wallet program guard (wallet-guard.ts), one 10-CU
 *   getAccountInfo of the ProgramData header every 10 min = 144 × 10 = 1,440.
 *   (Mint reads, 2 × 10 per new mint per process, are left out: a few a day.)
 */
export const COST_MODEL: Record<CuFamily, { tick: number; event: number; fixed: number; exchange: boolean }> = {
  ethereum: { tick: 70, event: 20, fixed: 0, exchange: false }, // Sepolia: Register only
  base: { tick: 70 + 80, event: 20 + 20, fixed: 0, exchange: true },
  robinhood: { tick: 70 + 80, event: 20 + 20, fixed: 0, exchange: true },
  hyperevm: { tick: 70 + 80, event: 20 + 20, fixed: 0, exchange: true },
  tempo: { tick: 70 + 80, event: 20 + 20, fixed: 0, exchange: true },
  solana: { tick: 120 + 40 + 60, event: 2 * 40 + 10 + 40 + 40, fixed: WALLET_GUARD_CU_PER_DAY, exchange: true },
};

function amount(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return n;
}

export type Envelope = { envelope: number; wallet: number; exchangeEngine: number; safety: number; allocation: number };

/** The envelope and the Register's monthly allocation (CU_MONTHLY_ENVELOPE, CU_RESERVE_*). */
export function envelope(env: Env = process.env): Envelope {
  const e = {
    envelope: amount(env, "CU_MONTHLY_ENVELOPE", ENVELOPE_DEFAULTS.envelope),
    wallet: amount(env, "CU_RESERVE_WALLET", ENVELOPE_DEFAULTS.wallet),
    exchangeEngine: amount(env, "CU_RESERVE_EXCHANGE_ENGINE", ENVELOPE_DEFAULTS.exchangeEngine),
    safety: amount(env, "CU_RESERVE_SAFETY", ENVELOPE_DEFAULTS.safety),
  };
  const allocation = e.envelope - e.wallet - e.exchangeEngine - e.safety;
  if (allocation <= 0) throw new Error(`CU reserves (${e.wallet + e.exchangeEngine + e.safety}) leave nothing of the ${e.envelope} CU envelope for the Register`);
  return { ...e, allocation };
}

/** CU of one chain on a busy day at the profile's base poll interval (events found every tick). */
export function busyDay(family: CuFamily, pollIntervalMs: number): { ticks: number; events: number; polling: number; perEvent: number; fixed: number; total: number } {
  const m = COST_MODEL[family];
  const ticks = Math.ceil(86_400_000 / Math.max(1_000, pollIntervalMs));
  const events = Math.ceil(86_400 / BUSY_EVENT_INTERVAL_S);
  const polling = ticks * m.tick;
  const perEvent = events * m.event;
  return { ticks, events, polling, perEvent, fixed: m.fixed, total: polling + perEvent + m.fixed };
}

/** min(1.5 × busy day, allocation / 5), rounded up to 50k CU. */
export function derivedDailyBudget(family: CuFamily, pollIntervalMs: number, env: Env = process.env): number {
  const raw = Math.min(BUSY_DAY_HEADROOM * busyDay(family, pollIntervalMs).total, envelope(env).allocation / MAX_DAY_SHARE_DIVISOR);
  return Math.ceil(raw / 50_000) * 50_000;
}

/** Startup line with the arithmetic. */
export function describeEnvelope(env: Env = process.env): string {
  const e = envelope(env);
  const m = (n: number) => `${(n / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}M`;
  return `[budget] monthly envelope ${m(e.envelope)} − Wallet ${m(e.wallet)} − Exchange engine ${m(e.exchangeEngine)} − safety ${m(e.safety)} = Register allocation ${m(e.allocation)} CU/month (warning at 80%, all Register chains paused at 100% until the next UTC month)`;
}
