/**
 * Alchemy is the only RPC provider: every source's RPC URL must be the
 * Alchemy endpoint of that source's network, or the source does not start.
 *
 * Alchemy's HTTPS endpoints are https://<network-slug>.g.alchemy.com/v2/<key>.
 * Slugs from the chain table at https://www.alchemy.com/docs/reference/node-supported-chains
 * (read 2026-12-20), e.g. "| HyperEVM | Hyperliquid Testnet |
 * https://hyperliquid-testnet.g.alchemy.com/v2/API_KEY |".
 *
 * A refused source logs one line with a reason code and the URL's host only
 * (Alchemy keys live in the path, never in the host); the other sources run.
 */

export const ALCHEMY_HOST_SUFFIX = ".g.alchemy.com";

/** Network slug (as stored in the database) → Alchemy endpoint slug. */
export const ALCHEMY_SLUG: Readonly<Record<string, string>> = {
  sepolia: "eth-sepolia",
  "base-sepolia": "base-sepolia",
  "robinhood-testnet": "robinhood-testnet",
  "hyperevm-testnet": "hyperliquid-testnet",
  "tempo-testnet": "tempo-moderato",
  "solana-devnet": "solana-devnet",
};

/**
 * The variable that carries each Register network's RPC URL. Sepolia's URL is
 * built from ALCHEMY_API_KEY (config.ts); the three Solana Register sources
 * share SOLANA_RPC_URL.
 */
export const REGISTER_RPC_VARIABLE: Readonly<Record<string, string>> = {
  sepolia: "ALCHEMY_API_KEY",
  "base-sepolia": "BASE_SEPOLIA_RPC_URL",
  "robinhood-testnet": "ROBINHOOD_RPC_URL",
  "hyperevm-testnet": "HYPEREVM_RPC_URL",
  "tempo-testnet": "TEMPO_RPC_URL",
  "solana-devnet": "SOLANA_RPC_URL",
};

export type RpcRefusal = {
  /**
   * rpc_missing: the variable is not set; rpc_not_alchemy: not an https Alchemy host;
   * rpc_wrong_network: an Alchemy host of another network (or a network with no
   * Alchemy endpoint listed here); rpc_no_key: no /v2/<key> path.
   */
  reason: "rpc_missing" | "rpc_not_alchemy" | "rpc_wrong_network" | "rpc_no_key";
  /** The URL's host, or null when there is none to show. Never the path or the query. */
  host: string | null;
};

/** The Alchemy endpoint host a network needs, or null when none is listed. */
export function alchemyHost(network: string): string | null {
  const slug = ALCHEMY_SLUG[network];
  return slug ? `${slug}${ALCHEMY_HOST_SUFFIX}` : null;
}

/** Null when `url` is the Alchemy endpoint of `network`; otherwise why not. */
export function checkAlchemyRpc(network: string, url: string | null | undefined): RpcRefusal | null {
  if (!url || !url.trim()) return { reason: "rpc_missing", host: null };
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return { reason: "rpc_not_alchemy", host: null };
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || !host.endsWith(ALCHEMY_HOST_SUFFIX)) return { reason: "rpc_not_alchemy", host };
  if (host !== alchemyHost(network)) return { reason: "rpc_wrong_network", host };
  if (!/^\/v2\/[^/]+\/?$/.test(u.pathname)) return { reason: "rpc_no_key", host };
  return null;
}

/** The startup line for a refused source: the reason code first, the host only, never the URL. */
export function refusalLine(prefix: string, sources: string, variable: string, network: string, r: RpcRefusal): string {
  return `${prefix} ${r.reason} sources=${sources} variable=${variable} host=${r.host ?? "-"} expected=${alchemyHost(network) ?? "-"} — not started`;
}

/**
 * Startup gate for the Register sources: allows() says whether a source may
 * start; lines() gives one refusal line per (network, variable), listing the
 * sources it kept from starting.
 */
export function createRpcGate(variableFor: (network: string) => string = (n) => REGISTER_RPC_VARIABLE[n] ?? "-") {
  const refused = new Map<string, { network: string; variable: string; refusal: RpcRefusal; sources: string[] }>();
  return {
    allows(network: string, url: string, source: string): boolean {
      const refusal = checkAlchemyRpc(network, url);
      if (!refusal) return true;
      const variable = variableFor(network);
      const key = `${network}|${variable}`;
      const entry = refused.get(key) ?? { network, variable, refusal, sources: [] };
      if (!entry.sources.includes(source)) entry.sources.push(source);
      refused.set(key, entry);
      return false;
    },
    lines(prefix = "[indexer]"): string[] {
      return [...refused.values()].map((e) => refusalLine(prefix, e.sources.join(","), e.variable, e.network, e.refusal));
    },
  };
}
