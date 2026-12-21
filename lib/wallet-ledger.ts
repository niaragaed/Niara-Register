import { formatDecimal } from "./global-registry";
import type { Locale } from "./i18n/locale";

/**
 * Niara Wallet records (wallet_records, migration 019) as the Register shows
 * them. Pure functions: the page fetches, this module decides what is shown.
 *
 * Every value comes from the row, and every row field comes from the chain
 * (indexer/docs/wallet-records.md has the field-to-source table). What is
 * never shown, because it is not on-chain: contacts (end-to-end encrypted in
 * the Wallet), KYC, e-mail, device names. A payment key (alias) is shown
 * because the program stores it in clear on-chain (Alias PDA, RegisterAlias).
 */

export type WalletCategory = "statement" | "charges" | "agent" | "account";
export const WALLET_CATEGORIES: WalletCategory[] = ["statement", "charges", "agent", "account"];

export function isWalletCategory(value: string): value is WalletCategory {
  return (WALLET_CATEGORIES as string[]).includes(value);
}

/** A wallet_records row, as the page selects it. */
export type WalletRecord = {
  id: number;
  network: string;
  signature: string;
  ix_index: number;
  inner_index: number;
  slot: number | null;
  block_number: number | null;
  block_time: string;
  testnet: boolean;
  program_id: string;
  instruction: string;
  action: string | null;
  kind: string;
  categories: WalletCategory[];
  wallet: string | null;
  from_address: string | null;
  to_address: string | null;
  agent: string | null;
  by_agent: boolean;
  mint: string | null;
  /** numeric(78,0) comes back as a string or a number: read with amountString. */
  amount: string | number | null;
  decimals: number | null;
  symbol: string | null;
  reference: string | null;
  details: Record<string, unknown>;
};

/** The columns the list and the detail read (never args / accounts / events: they are the audit trail). */
export const WALLET_RECORD_COLUMNS =
  "id,network,signature,ix_index,inner_index,slot,block_number,block_time,testnet,program_id,instruction,action,kind,categories,wallet,from_address,to_address,agent,by_agent,mint,amount::text,decimals,symbol,reference,details";

/** The labels this module needs (dictionaries.ts `wallet`). */
export type WalletLabels = {
  kinds: Record<string, string>;
  kindProposal: Record<string, string>;
  categories: Record<WalletCategory, string>;
  agentOf: string;
  agentFor: string;
  baseUnits: string;
};

export const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

/** The kind's label; a payment or a limits change the owner approved at an agent's request says so. */
export function kindLabel(r: Pick<WalletRecord, "kind" | "details">, w: WalletLabels): string {
  if (r.details?.proposal === true && w.kindProposal[r.kind]) return w.kindProposal[r.kind];
  return w.kinds[r.kind] ?? r.kind;
}

/**
 * The Nia-Orb is shown for every agent record: an agent signed it or proposed
 * it (by_agent), or the owner configured an agent (Agent category). The Wallet
 * app does the same (activity-view.ts `isAgentRelated`).
 */
export function showsOrb(r: Pick<WalletRecord, "by_agent" | "categories">): boolean {
  return r.by_agent || r.categories.includes("agent");
}

/** amount as an exact integer string (PostgREST returns numeric as a number when it fits). */
export function amountString(r: Pick<WalletRecord, "amount">): string | null {
  if (r.amount === null || r.amount === undefined) return null;
  if (typeof r.amount === "number") return BigInt(Math.trunc(r.amount)).toString();
  return String(r.amount);
}

/** The asset's name as on-chain: the mint's own symbol, SOL for lamports, else the mint's short address. */
export function assetName(r: Pick<WalletRecord, "mint" | "symbol">): string {
  if (r.symbol) return r.symbol;
  return r.mint === null ? "SOL" : shortAddress(r.mint);
}

/**
 * The amount in the asset's units with the Register's currency format
 * (exact, at least two decimals, the language's separators); in base units
 * when the mint's decimals are unknown.
 */
export function formatRecordAmount(r: Pick<WalletRecord, "amount" | "decimals" | "mint" | "symbol">, locale: Locale, w: Pick<WalletLabels, "baseUnits">): string | null {
  const amount = amountString(r);
  if (amount === null) return null;
  if (r.decimals === null || r.decimals === undefined) return `${amount} ${w.baseUnits} · ${assetName(r)}`;
  return `${formatDecimal(amount, r.decimals, locale, 2)} ${assetName(r)}`;
}

// ── payment keys (aliases) ─────────────────────────────────────────────────────────

/** An alias_registered / alias_released row, reduced to what the lookup needs. */
export type AliasEvent = { wallet: string; slot: number; id: number; kind: "alias_registered" | "alias_released"; handle: string };

/**
 * The wallet's payment key at a slot: the oldest handle registered at or
 * before it and not released by then. A later registration does not rename
 * an earlier record.
 */
export function aliasAt(events: AliasEvent[], wallet: string, slot: number | null): string | null {
  const held = new Map<string, number>();
  const mine = events.filter((e) => e.wallet === wallet && (slot === null || e.slot <= slot)).sort((a, b) => a.slot - b.slot || a.id - b.id);
  for (const e of mine) {
    if (e.kind === "alias_registered") {
      if (!held.has(e.handle)) held.set(e.handle, e.slot);
    } else held.delete(e.handle);
  }
  let best: string | null = null;
  let bestSlot = Infinity;
  for (const [handle, at] of held) if (at < bestSlot) [best, bestSlot] = [handle, at];
  return best;
}

// ── the two sides of a record ──────────────────────────────────────────────────────

export type Side = {
  role: "paying" | "receiving" | "subject";
  address: string | null;
  /** "@handle" when the address has a payment key at the record's slot. */
  alias: string | null;
  /** How the side names the payer: "Agent of @alice" on the receiving side of an agent payment. */
  title: string;
  /** Signed amount for this side ("−12.50 NTUSDC" / "+12.50 NTUSDC"), null without an amount. */
  amount: string | null;
  orb: boolean;
};

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

/**
 * The record's sides. A money movement has a paying and a receiving side;
 * anything else has one subject (the wallet acted on). An agent record wears
 * the Nia-Orb on every side, and the receiving side of a payment an agent
 * made reads "Agent of @user" (the payer's payment key) or, without one,
 * "Agent of <short address>".
 */
export function sidesOf(r: WalletRecord, aliases: AliasEvent[], locale: Locale, w: WalletLabels): Side[] {
  const orb = showsOrb(r);
  const name = (address: string | null) => {
    if (!address) return { alias: null, label: "—" };
    const handle = aliasAt(aliases, address, r.slot);
    return { alias: handle ? `@${handle}` : null, label: handle ? `@${handle}` : shortAddress(address) };
  };
  const amount = formatRecordAmount(r, locale, w);
  const money = amount !== null && (r.from_address !== null || r.to_address !== null) && r.categories.includes("statement");
  if (!money) {
    const subject = name(r.wallet ?? r.to_address ?? r.from_address);
    return [{ role: "subject", address: r.wallet ?? r.to_address ?? r.from_address, alias: subject.alias, title: subject.label, amount, orb }];
  }
  const payer = name(r.from_address);
  const payee = name(r.to_address);
  const agentShort = r.agent ? shortAddress(r.agent) : "";
  const agentTitle = (who: string) => (r.agent ? fill(w.agentFor, { agent: agentShort, wallet: who }) : fill(w.agentOf, { wallet: who }));
  return [
    {
      role: "paying",
      address: r.from_address,
      alias: payer.alias,
      title: r.by_agent ? agentTitle(payer.label) : payer.label,
      amount: `−${amount}`,
      orb,
    },
    {
      role: "receiving",
      address: r.to_address,
      alias: payee.alias,
      // What the receiving side sees as the payer.
      title: r.by_agent ? fill(w.agentOf, { wallet: payer.label }) : payer.label,
      amount: `+${amount}`,
      orb,
    },
  ];
}

// ── explorer and filters ───────────────────────────────────────────────────────────

/** The network's own explorer for a transaction (the networks the Wallet runs on, or will). */
export function walletTxUrl(network: string, signature: string): string | null {
  switch (network) {
    case "solana-devnet":
      return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
    case "base-sepolia":
      return `https://sepolia.basescan.org/tx/${signature}`;
    case "robinhood-testnet":
      return `https://explorer.testnet.chain.robinhood.com/tx/${signature}`;
    case "tempo-testnet":
      return `https://explore.testnet.tempo.xyz/tx/${signature}`;
    case "hyperevm-testnet":
      return `/explorer/hyperevm-testnet/tx/${signature}`;
    default:
      return null;
  }
}

export function walletAddressUrl(network: string, address: string): string | null {
  switch (network) {
    case "solana-devnet":
      return `https://explorer.solana.com/address/${address}?cluster=devnet`;
    case "base-sepolia":
      return `https://sepolia.basescan.org/address/${address}`;
    case "robinhood-testnet":
      return `https://explorer.testnet.chain.robinhood.com/address/${address}`;
    case "tempo-testnet":
      return `https://explore.testnet.tempo.xyz/address/${address}`;
    case "hyperevm-testnet":
      return `/explorer/hyperevm-testnet/address/${address}`;
    default:
      return null;
  }
}

export const WALLET_NETWORK_NAMES: Record<string, string> = {
  "solana-devnet": "Solana Devnet",
  "base-sepolia": "Base Sepolia",
  "robinhood-testnet": "Robinhood Chain Testnet",
  "hyperevm-testnet": "HyperEVM Testnet",
  "tempo-testnet": "Tempo Testnet",
};

export type WalletFilters = { category?: WalletCategory; asset?: string; from?: string; to?: string; wallet?: string; before?: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** "SOL" or a base58 mint / 0x token. */
const ASSET = /^(SOL|[1-9A-HJ-NP-Za-km-z]{32,44}|0x[0-9a-fA-F]{40})$/;
const ADDRESS = /^([1-9A-HJ-NP-Za-km-z]{32,44}|0x[0-9a-fA-F]{40})$/;
/** "<ISO time>_<id>" of the last row shown. */
const CURSOR = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})_\d+$/;

/** The query string, validated: anything malformed is dropped (and the page says the filter was ignored). */
export function parseWalletFilters(q: Record<string, string | string[] | undefined>): { filters: WalletFilters; ignored: string[] } {
  const one = (k: string) => (typeof q[k] === "string" ? (q[k] as string).trim() : "");
  const filters: WalletFilters = {};
  const ignored: string[] = [];
  const take = <K extends keyof WalletFilters>(k: K, ok: (v: string) => boolean) => {
    const v = one(k);
    if (!v) return;
    if (ok(v)) filters[k] = v as WalletFilters[K];
    else ignored.push(k);
  };
  take("category", isWalletCategory);
  take("asset", (v) => ASSET.test(v));
  take("from", (v) => DATE.test(v) && !Number.isNaN(Date.parse(v)));
  take("to", (v) => DATE.test(v) && !Number.isNaN(Date.parse(v)));
  take("wallet", (v) => ADDRESS.test(v));
  take("before", (v) => CURSOR.test(v));
  return { filters, ignored };
}

/**
 * A date filter's bounds. Days are São Paulo days (UTC−3, no daylight saving
 * since 2019), the time zone every date of the Register is shown in.
 */
export function dayBounds(from?: string, to?: string): { gte?: string; lt?: string } {
  const out: { gte?: string; lt?: string } = {};
  if (from) out.gte = new Date(`${from}T00:00:00-03:00`).toISOString();
  if (to) out.lt = new Date(Date.parse(`${to}T00:00:00-03:00`) + 86_400_000).toISOString();
  return out;
}

export function walletHref(filters: WalletFilters): string {
  const params = new URLSearchParams();
  for (const k of ["category", "asset", "from", "to", "wallet", "before"] as const) if (filters[k]) params.set(k, filters[k]!);
  const qs = params.toString();
  return qs ? `/wallet?${qs}` : "/wallet";
}

export const cursorOf = (r: Pick<WalletRecord, "block_time" | "id">) => `${r.block_time}_${r.id}`;
