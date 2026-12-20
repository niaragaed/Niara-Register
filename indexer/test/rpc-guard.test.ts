/**
 * Alchemy-only RPC (rpc-guard.ts):
 *
 * - every network's Alchemy endpoint is accepted; a public RPC, another
 *   provider, plain http, another network's Alchemy host or a URL without
 *   /v2/<key> is refused with a reason code;
 * - the refusal line carries the host only, never the key, the path or the query;
 * - the Register gate refuses only the sources whose URL is wrong: the others start;
 * - an Exchange source on a non-Alchemy URL is not active, the others are;
 * - config.ts and rpc-sources.ts keep no public default.
 *
 * Mocks only: nothing here opens a connection.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALCHEMY_SLUG, REGISTER_RPC_VARIABLE, checkAlchemyRpc, createRpcGate, refusalLine } from "../rpc-guard";
import { loadExchangeConfig, sourceActive } from "../exchange-config";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

const KEY = "AlchemyKey_0123456789abcdef";
const alchemy = (slug: string) => `https://${slug}.g.alchemy.com/v2/${KEY}`;

// Slugs from Alchemy's chain table (docs/reference/node-supported-chains).
check(
  ALCHEMY_SLUG.sepolia === "eth-sepolia" &&
    ALCHEMY_SLUG["base-sepolia"] === "base-sepolia" &&
    ALCHEMY_SLUG["robinhood-testnet"] === "robinhood-testnet" &&
    ALCHEMY_SLUG["hyperevm-testnet"] === "hyperliquid-testnet" &&
    ALCHEMY_SLUG["tempo-testnet"] === "tempo-moderato" &&
    ALCHEMY_SLUG["solana-devnet"] === "solana-devnet",
  "Alchemy slugs: eth-sepolia, base-sepolia, robinhood-testnet, hyperliquid-testnet, tempo-moderato, solana-devnet",
);
for (const [network, slug] of Object.entries(ALCHEMY_SLUG)) {
  check(checkAlchemyRpc(network, alchemy(slug)) === null, `${network}: ${slug}.g.alchemy.com/v2/<key> accepted`);
}
check(checkAlchemyRpc("tempo-testnet", `${alchemy("tempo-moderato")}/`) === null, "a trailing slash is fine");

const cases: [string, string, string, string | null][] = [
  ["solana-devnet", "https://api.devnet.solana.com", "rpc_not_alchemy", "api.devnet.solana.com"],
  ["base-sepolia", "https://sepolia.base.org", "rpc_not_alchemy", "sepolia.base.org"],
  ["robinhood-testnet", "https://rpc.testnet.chain.robinhood.com", "rpc_not_alchemy", "rpc.testnet.chain.robinhood.com"],
  ["hyperevm-testnet", "https://rpc.hyperliquid-testnet.xyz/evm", "rpc_not_alchemy", "rpc.hyperliquid-testnet.xyz"],
  ["tempo-testnet", "https://rpc.moderato.tempo.xyz", "rpc_not_alchemy", "rpc.moderato.tempo.xyz"],
  ["solana-devnet", `https://devnet.helius-rpc.com/?api-key=${KEY}`, "rpc_not_alchemy", "devnet.helius-rpc.com"],
  ["solana-devnet", `https://x.solana-devnet.quiknode.pro/${KEY}/`, "rpc_not_alchemy", "x.solana-devnet.quiknode.pro"],
  ["base-sepolia", `http://base-sepolia.g.alchemy.com/v2/${KEY}`, "rpc_not_alchemy", "base-sepolia.g.alchemy.com"],
  ["base-sepolia", `https://base-sepolia.g.alchemy.com.evil.example/v2/${KEY}`, "rpc_not_alchemy", "base-sepolia.g.alchemy.com.evil.example"],
  ["base-sepolia", `https://evil-g.alchemy.com.example/v2/${KEY}`, "rpc_not_alchemy", "evil-g.alchemy.com.example"],
  ["hyperevm-testnet", alchemy("hyperliquid-mainnet"), "rpc_wrong_network", "hyperliquid-mainnet.g.alchemy.com"],
  ["tempo-testnet", alchemy("base-sepolia"), "rpc_wrong_network", "base-sepolia.g.alchemy.com"],
  ["base-sepolia", "https://base-sepolia.g.alchemy.com/v2/", "rpc_no_key", "base-sepolia.g.alchemy.com"],
  ["base-sepolia", `https://base-sepolia.g.alchemy.com/nft/v3/${KEY}`, "rpc_no_key", "base-sepolia.g.alchemy.com"],
  ["base-sepolia", "", "rpc_missing", null],
  ["base-sepolia", "not a url", "rpc_not_alchemy", null],
];
for (const [network, url, reason, host] of cases) {
  const r = checkAlchemyRpc(network, url);
  check(r?.reason === reason && r.host === host, `${network}: ${url.replace(KEY, "<key>") || "(unset)"} → ${reason}, host ${host ?? "-"}`);
}
check(checkAlchemyRpc("mainnet-x", alchemy("eth-mainnet"))?.reason === "rpc_wrong_network", "a network with no listed Alchemy slug is refused");

// Refusal lines: reason code first, host only.
const line = refusalLine("[indexer]", "solana-assinaturas", "SOLANA_RPC_URL", "solana-devnet", checkAlchemyRpc("solana-devnet", `https://devnet.helius-rpc.com/rpc?api-key=${KEY}`)!);
check(
  line === "[indexer] rpc_not_alchemy sources=solana-assinaturas variable=SOLANA_RPC_URL host=devnet.helius-rpc.com expected=solana-devnet.g.alchemy.com — not started",
  "refusal line: reason, sources, variable, host, expected host",
);
check(!line.includes(KEY) && !line.includes("api-key") && !line.includes("/rpc"), "refusal line: no key, no query, no path");

// Register gate: only the wrong sources are refused; the others start.
const gate = createRpcGate();
const started = [
  ["solana-devnet", "https://api.devnet.solana.com", "solana-assinaturas"],
  ["solana-devnet", "https://api.devnet.solana.com", "pmes-solana"],
  ["solana-devnet", "https://api.devnet.solana.com", "solana-v2"],
  ["base-sepolia", alchemy("base-sepolia"), "base-sepolia-assinaturas"],
  ["base-sepolia", alchemy("base-sepolia"), "base-sepolia-v2"],
  ["robinhood-testnet", alchemy("robinhood-testnet"), "robinhood-testnet-assinaturas"],
  ["hyperevm-testnet", `https://rpc.hyperliquid-testnet.xyz/evm`, "hyperevm-testnet-assinaturas"],
  ["tempo-testnet", "", "tempo-testnet-assinaturas"],
  ["sepolia", alchemy("eth-sepolia"), "sepolia-v2"],
].filter(([network, url, source]) => gate.allows(network, url, source)).map(([, , source]) => source);
check(
  started.join() === "base-sepolia-assinaturas,base-sepolia-v2,robinhood-testnet-assinaturas,sepolia-v2",
  "gate: Alchemy sources start (Base, Robinhood, Sepolia); the refused ones do not",
);
const lines = gate.lines();
check(
  lines.length === 3 &&
    lines[0] === "[indexer] rpc_not_alchemy sources=solana-assinaturas,pmes-solana,solana-v2 variable=SOLANA_RPC_URL host=api.devnet.solana.com expected=solana-devnet.g.alchemy.com — not started" &&
    lines[1] === "[indexer] rpc_not_alchemy sources=hyperevm-testnet-assinaturas variable=HYPEREVM_RPC_URL host=rpc.hyperliquid-testnet.xyz expected=hyperliquid-testnet.g.alchemy.com — not started" &&
    lines[2] === "[indexer] rpc_missing sources=tempo-testnet-assinaturas variable=TEMPO_RPC_URL host=- expected=tempo-moderato.g.alchemy.com — not started",
  "gate: one line per refused variable, listing its sources",
);
check(Object.keys(REGISTER_RPC_VARIABLE).sort().join() === Object.keys(ALCHEMY_SLUG).sort().join(), "every Register network has its variable");

// Exchange: a source on a non-Alchemy URL is not active; the others are.
const settlement = "0x" + "11".repeat(20);
const cashback = "0x" + "22".repeat(20);
const ex = loadExchangeConfig({
  EXCHANGE_BASE_SEPOLIA_RPC_URL: alchemy("base-sepolia"),
  EXCHANGE_BASE_SEPOLIA_SETTLEMENT: settlement,
  EXCHANGE_BASE_SEPOLIA_CASHBACK_DISTRIBUTOR: cashback,
  EXCHANGE_BASE_SEPOLIA_START_BLOCK: "1",
  EXCHANGE_TEMPO_RPC_URL: "https://rpc.moderato.tempo.xyz",
  EXCHANGE_TEMPO_SETTLEMENT: settlement,
  EXCHANGE_TEMPO_CASHBACK_DISTRIBUTOR: cashback,
  EXCHANGE_TEMPO_START_BLOCK: "1",
  EXCHANGE_SOLANA_RPC_URL: `https://devnet.helius-rpc.com/?api-key=${KEY}`,
  EXCHANGE_SOLANA_PROGRAM_ID: "9RPHqLouFjoUbPdcmA1GyHMeDoWvjZMuCyYFPBWLmTcR",
  EXCHANGE_SOLANA_START_SLOT: "1",
});
const byNet = (n: string) => ex.sources.find((s) => s.network === n)!;
check(ex.sources.filter((s) => sourceActive(ex, s)).map((s) => s.network).join() === "base-sepolia", "Exchange: only the Alchemy source is active");
check(
  byNet("tempo-testnet").rpcRefusal?.reason === "rpc_not_alchemy" &&
    byNet("tempo-testnet").rpcVariable === "EXCHANGE_TEMPO_RPC_URL" &&
    byNet("solana-devnet").rpcRefusal?.host === "devnet.helius-rpc.com" &&
    byNet("solana-devnet").rpcVariable === "EXCHANGE_SOLANA_RPC_URL" &&
    byNet("base-sepolia").rpcRefusal === null,
  "Exchange: refusals carry the reason, the host and the variable",
);
check(byNet("robinhood-testnet").rpcRefusal === null && byNet("robinhood-testnet").missing.includes("EXCHANGE_ROBINHOOD_RPC_URL"), "Exchange: an unset URL stays 'not configured', not a refusal");

// Exchange startup line (exchange.ts) for the refused sources: host only.
const exLines: string[] = [];
const origError = console.error;
console.error = (...a: unknown[]) => void exLines.push(a.join(" "));
try {
  const { startExchangeIndexer } = await import("../exchange");
  const noLease = { tryLease: async () => false, releaseLease: async () => {} };
  const handle = await startExchangeIndexer({ cfg: ex, db: noLease as never, sleep: () => new Promise(() => {}), dryRun: true } as never);
  await handle.stop();
} finally {
  console.error = origError;
}
const joined = exLines.join("\n");
check(
  joined.includes("[exchange] rpc_not_alchemy sources=exchange-tempo-testnet variable=EXCHANGE_TEMPO_RPC_URL host=rpc.moderato.tempo.xyz expected=tempo-moderato.g.alchemy.com — not started") &&
    joined.includes("[exchange] rpc_not_alchemy sources=exchange-solana-devnet variable=EXCHANGE_SOLANA_RPC_URL host=devnet.helius-rpc.com expected=solana-devnet.g.alchemy.com — not started") &&
    !joined.includes(KEY),
  "Exchange startup: one rpc_not_alchemy line per refused source, no key",
);

// No public defaults left in the code that picks the URLs.
const here = fileURLToPath(new URL("..", import.meta.url));
const PUBLIC = ["api.devnet.solana.com", "sepolia.base.org", "rpc.testnet.chain.robinhood.com", "rpc.hyperliquid-testnet.xyz", "rpc.moderato.tempo.xyz", "publicnode", "ethpandaops"];
for (const file of ["config.ts", "exchange-config.ts", "rpc-sources.ts", "scripts/verify-integrity.ts"]) {
  const src = readFileSync(join(here, file), "utf8");
  const found = PUBLIC.filter((h) => src.includes(h));
  check(found.length === 0, `${file}: no public RPC host${found.length ? ` (found ${found.join(", ")})` : ""}`);
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
