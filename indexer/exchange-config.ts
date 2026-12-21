import { chainProfile } from "./profiles";
import { checkAlchemyRpc, type RpcRefusal } from "./rpc-guard";
/**
 * Niara Exchange settlement sources: one per network, configured only from
 * environment variables. No contract address or RPC URL is hard-coded here:
 * a network whose variables are missing is reported as "not configured" and
 * skipped, never guessed.
 *
 * Where the values come from (read-only sources, see README "Exchange
 * settlements"):
 * - EVM: niara-contracts, `broadcast/Deploy.s.sol/<chainId>/run-latest.json`
 *   (CREATE receipts of NiaraSettlement and CashbackDistributor),
 *   `broadcast/RedeploySettlement.s.sol/<chainId>/run-latest.json` (the
 *   redeployed NiaraSettlement) and the "v1 deployments" section of its README.
 * - Solana: niara-exchange-solana, `declare_id!` in programs/niara_exchange/src/lib.rs
 *   and docs/devnet-deploy.md (deploy slot).
 *
 * The slugs below are also the public URL segments of /global-registry/{network}/{tx}
 * and the `network` column of exchange_settlements: never rename them.
 */

export type ExchangeNetwork =
  | "solana-devnet"
  | "base-sepolia"
  | "robinhood-testnet"
  | "tempo-testnet"
  | "hyperevm-testnet";

export const EXCHANGE_NETWORKS: ExchangeNetwork[] = [
  "solana-devnet",
  "base-sepolia",
  "robinhood-testnet",
  "tempo-testnet",
  "hyperevm-testnet",
];

export type EvmExchangeNetwork = Exclude<ExchangeNetwork, "solana-devnet">;

export type EvmExchangeConfig = {
  kind: "evm";
  network: EvmExchangeNetwork;
  /** registro_checkpoints.fonte of this source. */
  source: string;
  chainId: number;
  enabled: boolean;
  /** Names of required variables that are missing (empty = configured). */
  missing: string[];
  /** Set when the RPC URL is not this network's Alchemy endpoint (rpc-guard.ts): the source does not start. */
  rpcRefusal: RpcRefusal | null;
  /** Name of the RPC variable, for the startup lines. */
  rpcVariable: string;
  rpcUrl: string;
  /**
   * Every NiaraSettlement of this network, each scanned from its own start
   * block (and up to its end block when it is retired). From
   * EXCHANGE_<P>_SETTLEMENTS, or else the single EXCHANGE_<P>_SETTLEMENT +
   * EXCHANGE_<P>_START_BLOCK (one open-ended entry). Sorted by start block.
   */
  settlements: SettlementContract[];
  /** The contract new trades settle through: the open-ended entry with the latest start (else the last entry). */
  settlement: string;
  /**
   * The valid address in EXCHANGE_<P>_SETTLEMENT, even when the list is set:
   * before R2 it was the only address the network cursor covered, so a
   * contract without its own checkpoint that matches it resumes from the
   * network cursor instead of rescanning its history (exchange-evm.ts).
   */
  legacySettlement: string | null;
  /** The variable the contracts came from, for the startup line. */
  settlementsVariable: string;
  cashbackDistributor: string;
  /** Lowest start block of `settlements`: the network cursor when there is none. */
  startBlock: number;
  /**
   * "finalized": scan up to the RPC's `finalized` block. "depth": up to
   * latest − confirmations. In "finalized" mode an RPC that rejects the tag
   * falls back to "depth" for that cycle.
   */
  finality: "finalized" | "depth";
  confirmations: number;
  /** Largest eth_getLogs range tried; halved when the RPC refuses a range, doubled back after successes. */
  maxBlockRange: number;
  /** Floor of the adaptive range: never halved below it. */
  minBlockRange: number;
  /** One cycle keeps fetching ranges until this much time has passed (a range in flight finishes). */
  cycleBudgetMs: number;
  /** Optional hard cap of ranges per cycle (default: none, the budget decides). */
  maxRangesPerCycle: number;
  /** A progress line (block, head, blocks/s, ETA) every N ranges; 0 turns it off. */
  progressEveryChunks: number;
  rangeIntervalMs: number;
  pollIntervalMs: number;
  /** Ceiling of the idle backoff (network profile). */
  idleMaxMs: number;
};

/** One NiaraSettlement address of a network and the blocks it is scanned in. */
export type SettlementContract = {
  /** Lowercase. */
  address: string;
  /** Deploy block (CREATE receipt): nothing is read from this address below it. */
  startBlock: number;
  /** Last block read from this address (a retired contract); null = open-ended. */
  endBlock: number | null;
};

export type SolanaExchangeConfig = {
  kind: "solana";
  network: "solana-devnet";
  source: string;
  enabled: boolean;
  missing: string[];
  rpcRefusal: RpcRefusal | null;
  rpcVariable: string;
  rpcUrl: string;
  programId: string;
  /** Slot of the program deploy: the cursor when there is none. */
  startSlot: number;
  pollIntervalMs: number;
  /** Ceiling of the idle backoff (network profile). */
  idleMaxMs: number;
};

export type ExchangeSourceConfig = EvmExchangeConfig | SolanaExchangeConfig;

type Env = Record<string, string | undefined>;

function flag(env: Env, name: string): boolean {
  return env[name] === "1" || env[name]?.toLowerCase() === "true";
}

function num(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return value;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BASE58_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * EXCHANGE_<P>_SETTLEMENTS: comma-separated `address:startBlock` or
 * `address:startBlock:endBlock` entries (spaces ignored), e.g.
 * `0x14C6…0B6F:59342270,0xfDEF…C8dE:73630354`. The end block is optional
 * and inclusive. Each address at most once.
 */
export function parseSettlements(raw: string): { contracts: SettlementContract[] } | { error: string } {
  const entries = raw.split(",").map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) return { error: "no entry" };
  const contracts: SettlementContract[] = [];
  for (const [i, entry] of entries.entries()) {
    const [address, start, end, ...rest] = entry.split(":").map((p) => p.trim());
    const where = `entry ${i + 1}`;
    if (rest.length > 0) return { error: `${where}: expected address:startBlock[:endBlock]` };
    if (!EVM_ADDRESS.test(address ?? "")) return { error: `${where}: not an address` };
    if (!/^\d+$/.test(start ?? "")) return { error: `${where}: start block is not a block number` };
    if (end !== undefined && !/^\d+$/.test(end)) return { error: `${where}: end block is not a block number` };
    const contract = { address: address.toLowerCase(), startBlock: Number(start), endBlock: end === undefined ? null : Number(end) };
    if (contract.endBlock !== null && contract.endBlock < contract.startBlock) return { error: `${where}: end block before start block` };
    if (contracts.some((c) => c.address === contract.address)) return { error: `${where}: address listed twice` };
    contracts.push(contract);
  }
  contracts.sort((a, b) => a.startBlock - b.startBlock);
  return { contracts };
}

/** The open-ended contract with the latest start block; the last one when every contract is retired. */
export function currentSettlement(contracts: SettlementContract[]): string {
  const open = contracts.filter((c) => c.endBlock === null);
  return (open.length > 0 ? open : contracts).at(-1)?.address ?? "";
}

function evmNetwork(
  env: Env,
  base: {
    network: EvmExchangeNetwork;
    prefix: string;
    chainId: number;
    /** HyperEVM: off until the contracts are deployed there. */
    defaultEnabled: boolean;
    confirmations: number;
    maxRangesPerCycle?: number;
    rangeIntervalMs?: number;
  },
): EvmExchangeConfig {
  const p = `EXCHANGE_${base.prefix}`;
  const enabled = base.defaultEnabled ? !flag(env, `${p}_DISABLED`) : flag(env, `${p}_ENABLED`) && !flag(env, `${p}_DISABLED`);

  const missing: string[] = [];
  const rpcUrl = env[`${p}_RPC_URL`] ?? "";
  if (!rpcUrl) missing.push(`${p}_RPC_URL`);
  const single = (env[`${p}_SETTLEMENT`] ?? "").toLowerCase();
  const startRaw = env[`${p}_START_BLOCK`];
  const legacySettlement = EVM_ADDRESS.test(single) ? single : null;
  // The list wins when it is set; until then the single address + START_BLOCK keep working.
  const listRaw = (env[`${p}_SETTLEMENTS`] ?? "").trim();
  let settlements: SettlementContract[] = [];
  let settlementsVariable = `${p}_SETTLEMENTS`;
  if (listRaw) {
    const parsed = parseSettlements(listRaw);
    if ("error" in parsed) missing.push(`${p}_SETTLEMENTS (malformed: ${parsed.error})`);
    else settlements = parsed.contracts;
  } else {
    settlementsVariable = `${p}_SETTLEMENT`;
    if (!legacySettlement) missing.push(`${p}_SETTLEMENT`);
    if (!startRaw || !/^\d+$/.test(startRaw)) missing.push(`${p}_START_BLOCK`);
    if (legacySettlement && startRaw && /^\d+$/.test(startRaw)) settlements = [{ address: legacySettlement, startBlock: Number(startRaw), endBlock: null }];
  }
  const cashbackDistributor = (env[`${p}_CASHBACK_DISTRIBUTOR`] ?? "").toLowerCase();
  if (!EVM_ADDRESS.test(cashbackDistributor)) missing.push(`${p}_CASHBACK_DISTRIBUTOR`);

  const finality = env[`${p}_FINALITY`] === "depth" ? "depth" : "finalized";
  // Poll interval, idle backoff and range ceiling: the network profile (profiles.ts).
  const profile = chainProfile(base.network, env);

  return {
    kind: "evm",
    network: base.network,
    source: `exchange-${base.network}`,
    chainId: base.chainId,
    enabled,
    missing,
    rpcRefusal: rpcUrl ? checkAlchemyRpc(base.network, rpcUrl) : null,
    rpcVariable: `${p}_RPC_URL`,
    rpcUrl,
    settlements,
    settlement: currentSettlement(settlements),
    legacySettlement,
    settlementsVariable,
    cashbackDistributor,
    startBlock: settlements.length > 0 ? Math.min(...settlements.map((c) => c.startBlock)) : 0,
    finality,
    confirmations: num(env, `${p}_CONFIRMATIONS`, base.confirmations),
    maxBlockRange: Math.max(1, num(env, `${p}_MAX_BLOCK_RANGE`, profile.maxBlockRange)),
    minBlockRange: Math.max(1, num(env, `${p}_MIN_BLOCK_RANGE`, 1)),
    cycleBudgetMs: Math.max(1000, num(env, `${p}_CYCLE_BUDGET_MS`, num(env, "EXCHANGE_CYCLE_BUDGET_MS", 45_000))),
    maxRangesPerCycle: Math.max(1, num(env, `${p}_RANGES_PER_CYCLE`, base.maxRangesPerCycle ?? Number.MAX_SAFE_INTEGER)),
    progressEveryChunks: Math.floor(num(env, `${p}_PROGRESS_EVERY_CHUNKS`, num(env, "EXCHANGE_PROGRESS_EVERY_CHUNKS", 50))),
    rangeIntervalMs: num(env, `${p}_RANGE_INTERVAL_MS`, base.rangeIntervalMs ?? 0),
    pollIntervalMs: num(env, `${p}_POLL_INTERVAL_MS`, num(env, "EXCHANGE_POLL_INTERVAL_MS", profile.pollIntervalMs)),
    idleMaxMs: profile.idleMaxMs,
  };
}

export function loadExchangeConfig(env: Env = process.env) {
  const solanaMissing: string[] = [];
  const solanaRpc = env.EXCHANGE_SOLANA_RPC_URL ?? "";
  if (!solanaRpc) solanaMissing.push("EXCHANGE_SOLANA_RPC_URL");
  const programId = env.EXCHANGE_SOLANA_PROGRAM_ID ?? "";
  if (!BASE58_KEY.test(programId)) solanaMissing.push("EXCHANGE_SOLANA_PROGRAM_ID");
  const startSlotRaw = env.EXCHANGE_SOLANA_START_SLOT;
  if (!startSlotRaw || !/^\d+$/.test(startSlotRaw)) solanaMissing.push("EXCHANGE_SOLANA_START_SLOT");

  const solana: SolanaExchangeConfig = {
    kind: "solana",
    network: "solana-devnet",
    source: "exchange-solana-devnet",
    enabled: !flag(env, "EXCHANGE_SOLANA_DISABLED"),
    missing: solanaMissing,
    rpcRefusal: solanaRpc ? checkAlchemyRpc("solana-devnet", solanaRpc) : null,
    rpcVariable: "EXCHANGE_SOLANA_RPC_URL",
    rpcUrl: solanaRpc,
    programId,
    startSlot: startSlotRaw && /^\d+$/.test(startSlotRaw) ? Number(startSlotRaw) : 0,
    pollIntervalMs: num(env, "EXCHANGE_SOLANA_POLL_INTERVAL_MS", num(env, "EXCHANGE_POLL_INTERVAL_MS", chainProfile("solana-devnet", env).pollIntervalMs)),
    idleMaxMs: chainProfile("solana-devnet", env).idleMaxMs,
  };

  const sources: ExchangeSourceConfig[] = [
    solana,
    // Base Sepolia: OP Stack, `finalized` tag supported.
    evmNetwork(env, { network: "base-sepolia", prefix: "BASE_SEPOLIA", chainId: 84532, defaultEnabled: true, confirmations: 10 }),
    // Robinhood Chain testnet: Arbitrum Orbit (~250 ms blocks), `finalized` tag supported.
    evmNetwork(env, { network: "robinhood-testnet", prefix: "ROBINHOOD", chainId: 46630, defaultEnabled: true, confirmations: 40 }),
    // Tempo testnet (Moderato): deterministic finality, `finalized` tag supported.
    evmNetwork(env, { network: "tempo-testnet", prefix: "TEMPO", chainId: 42431, defaultEnabled: true, confirmations: 2 }),
    // HyperEVM testnet: in the list, OFF until NiaraSettlement is deployed there
    // (niara-contracts has only a dry run for chain 998).
    evmNetwork(env, {
      network: "hyperevm-testnet",
      prefix: "HYPEREVM",
      chainId: 998,
      defaultEnabled: false,
      confirmations: 2,
    }),
  ];

  return {
    /** EXCHANGE_INDEXER_DISABLED=1 turns every settlement source off (the API keeps running). */
    indexerEnabled: !flag(env, "EXCHANGE_INDEXER_DISABLED"),
    sources,
    lease: {
      name: "exchange-settlements",
      ttlSeconds: Math.max(15, num(env, "EXCHANGE_LEASE_TTL_SECONDS", 90)),
    },
    api: {
      enabled: !flag(env, "EXCHANGE_API_DISABLED"),
      /** Railway injects PORT when the service has a public domain. */
      port: num(env, "PORT", 8080),
      corsOrigins: (env.API_CORS_ORIGINS ?? "https://register.niaraglobal.com,https://niara-register.vercel.app")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    },
  };
}

export type ExchangeConfig = ReturnType<typeof loadExchangeConfig>;

/** A source runs only when enabled, fully configured and on its network's Alchemy endpoint. */
export function sourceActive(cfg: { indexerEnabled: boolean }, s: ExchangeSourceConfig): boolean {
  return cfg.indexerEnabled && s.enabled && s.missing.length === 0 && s.rpcRefusal === null;
}

export function isExchangeNetwork(value: string): value is ExchangeNetwork {
  return (EXCHANGE_NETWORKS as string[]).includes(value);
}
