import { chainProfile } from "./profiles";
import { readManifest } from "./wallet-idl";

/**
 * Niara Wallet sources, one per chain the Wallet runs on.
 *
 * Today the Wallet is a Solana program on devnet. It will also run on EVM
 * chains (Base, then Robinhood Chain and HyperEVM at the same address) and on
 * Tempo: each becomes one more entry of WALLET_DEPLOYMENTS (network, family,
 * address, RPC variable) plus, for a new family, its decoder — the same
 * wallet_records table, categories, page and API take it as is (every row
 * carries its network). Nothing is guessed for a chain without a deployed
 * Wallet: there is no entry until there is a contract to read.
 *
 * Variables (Solana devnet, prefix WALLET_SOLANA_):
 *   WALLET_SOLANA_DISABLED=1        turns the source off
 *   WALLET_SOLANA_START_SLOT        first slot read when there is no checkpoint (default 0: the whole history)
 *   WALLET_SOLANA_SIGNATURE_LIMIT   page size of getSignaturesForAddress, 1–1000 (default 1000)
 *   WALLET_SOLANA_MAX_TX_PER_TICK   getTransaction calls per tick, at most (default 10; a slot is always finished)
 *   WALLET_SOLANA_POLL_INTERVAL_MS  base poll of the source (default: the profile's)
 *   WALLET_PROGRAM_CHECK_MS         program guard interval, ≥ 60000 (default 600000)
 * RPC: SOLANA_RPC_URL (the Solana Register sources' Alchemy endpoint).
 */

type Env = Record<string, string | undefined>;

export type WalletDeployment = {
  network: "solana-devnet";
  family: "solana";
  /** Program id / contract address, from the vendored manifest (the IDL is for this program). */
  address: string;
  rpcVariable: string;
  envPrefix: string;
};

export const WALLET_DEPLOYMENTS: WalletDeployment[] = [
  { network: "solana-devnet", family: "solana", address: readManifest().program, rpcVariable: "SOLANA_RPC_URL", envPrefix: "WALLET_SOLANA_" },
];

export type WalletSourceConfig = WalletDeployment & {
  source: string;
  enabled: boolean;
  rpcUrl: string;
  startSlot: number;
  signatureLimit: number;
  maxTransactionsPerTick: number;
  guardIntervalMs: number;
  pollIntervalMs: number;
  idleMaxMs: number;
};

function int(env: Env, name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}, got "${raw}"`);
  return n;
}

export function loadWalletConfig(env: Env = process.env): WalletSourceConfig[] {
  return WALLET_DEPLOYMENTS.map((d) => {
    const p = d.envPrefix;
    const profile = chainProfile(d.network, env);
    return {
      ...d,
      source: `wallet-${d.network}`,
      enabled: env[`${p}DISABLED`] !== "1",
      rpcUrl: env[d.rpcVariable] ?? "",
      startSlot: int(env, `${p}START_SLOT`, 0, 0),
      signatureLimit: int(env, `${p}SIGNATURE_LIMIT`, 1000, 1, 1000),
      maxTransactionsPerTick: int(env, `${p}MAX_TX_PER_TICK`, 10, 1, 1000),
      guardIntervalMs: int(env, "WALLET_PROGRAM_CHECK_MS", 600_000, 60_000),
      pollIntervalMs: int(env, `${p}POLL_INTERVAL_MS`, profile.pollIntervalMs, 1_000),
      idleMaxMs: profile.idleMaxMs,
    };
  });
}
