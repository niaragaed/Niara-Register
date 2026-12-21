import { isSupabaseConfigured, supabase } from "./supabase";
import { dayBounds, WALLET_RECORD_COLUMNS, cursorOf, type AliasEvent, type WalletFilters, type WalletRecord } from "./wallet-ledger";

/**
 * Reads of wallet_records (migration 019) for the Wallet pages, with the
 * public read key (RLS: select only). Every failure is said, never hidden:
 * not configured, migration not applied yet, unreachable.
 */

export type WalletResult<T> = { ok: true; data: T } | { ok: false; reason: "not-configured" | "not-migrated" | "unreachable" };

const PAGE = 50;

function failure(error: { code?: string; message?: string }): WalletResult<never> {
  const missing = ["42P01", "PGRST205", "PGRST204", "42703"].includes(error.code ?? "") || /wallet_records/.test(error.message ?? "");
  return { ok: false, reason: missing ? "not-migrated" : "unreachable" };
}

export async function fetchWalletRecords(f: WalletFilters): Promise<WalletResult<{ items: WalletRecord[]; nextCursor: string | null }>> {
  if (!isSupabaseConfigured) return { ok: false, reason: "not-configured" };
  let q = supabase.from("wallet_records").select(WALLET_RECORD_COLUMNS).order("block_time", { ascending: false }).order("id", { ascending: false }).limit(PAGE + 1);
  if (f.category) q = q.contains("categories", [f.category]);
  if (f.asset === "SOL") q = q.is("mint", null).not("amount", "is", null);
  else if (f.asset) q = q.eq("mint", f.asset);
  const { gte, lt } = dayBounds(f.from, f.to);
  if (gte) q = q.gte("block_time", gte);
  if (lt) q = q.lt("block_time", lt);
  // Validated as a base58 key or a 0x address (parseWalletFilters): safe inside the filter.
  if (f.wallet) q = q.or(`wallet.eq.${f.wallet},from_address.eq.${f.wallet},to_address.eq.${f.wallet},agent.eq.${f.wallet}`);
  if (f.before) {
    const at = f.before.lastIndexOf("_");
    const time = f.before.slice(0, at);
    const id = Number(f.before.slice(at + 1));
    q = q.or(`block_time.lt."${time}",and(block_time.eq."${time}",id.lt.${id})`);
  }
  try {
    const { data, error } = await q;
    if (error) return failure(error);
    const rows = (data ?? []) as unknown as WalletRecord[];
    const items = rows.slice(0, PAGE);
    return { ok: true, data: { items, nextCursor: rows.length > PAGE ? cursorOf(items[items.length - 1]) : null } };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}

/** Every record of one transaction, in instruction order. */
export async function fetchWalletTransaction(network: string, signature: string): Promise<WalletResult<WalletRecord[]>> {
  if (!isSupabaseConfigured) return { ok: false, reason: "not-configured" };
  try {
    const { data, error } = await supabase
      .from("wallet_records")
      .select(WALLET_RECORD_COLUMNS)
      .eq("network", network)
      .eq("signature", signature)
      .order("ix_index", { ascending: true })
      .order("inner_index", { ascending: true });
    if (error) return failure(error);
    return { ok: true, data: (data ?? []) as unknown as WalletRecord[] };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}

/** Payment keys registered / released by these wallets (for "Agent of @user"). An unreadable list only means no alias is shown. */
export async function fetchAliasEvents(network: string, wallets: string[]): Promise<AliasEvent[]> {
  const unique = [...new Set(wallets)].filter(Boolean);
  if (!isSupabaseConfigured || unique.length === 0) return [];
  try {
    const { data, error } = await supabase
      .from("wallet_records")
      .select("wallet,slot,id,kind,details")
      .eq("network", network)
      .in("kind", ["alias_registered", "alias_released"])
      .in("wallet", unique)
      .limit(1000);
    if (error || !data) return [];
    return (data as { wallet: string; slot: number; id: number; kind: AliasEvent["kind"]; details: { handle?: unknown } }[])
      .filter((r) => typeof r.details?.handle === "string" && r.details.handle !== "")
      .map((r) => ({ wallet: r.wallet, slot: Number(r.slot), id: r.id, kind: r.kind, handle: r.details.handle as string }));
  } catch {
    return [];
  }
}

/** The assets that appear in amounts, for the asset filter (most recent first). */
export async function fetchWalletAssets(): Promise<{ value: string; label: string }[]> {
  if (!isSupabaseConfigured) return [];
  try {
    const { data, error } = await supabase.from("wallet_records").select("mint,symbol").not("amount", "is", null).order("block_time", { ascending: false }).limit(500);
    if (error || !data) return [];
    const seen = new Map<string, string>();
    for (const r of data as { mint: string | null; symbol: string | null }[]) {
      const value = r.mint ?? "SOL";
      if (!seen.has(value)) seen.set(value, r.mint === null ? "SOL" : r.symbol ? `${r.symbol} (${r.mint.slice(0, 4)}…${r.mint.slice(-4)})` : `${r.mint.slice(0, 4)}…${r.mint.slice(-4)}`);
    }
    return [...seen].map(([value, label]) => ({ value, label }));
  } catch {
    return [];
  }
}
