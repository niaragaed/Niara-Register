import type { SupabaseClient } from "@supabase/supabase-js";
import type { AgentLimits, WalletRecordRow } from "./wallet-classify";
import type { ExchangeDb } from "./exchange-db";

/**
 * wallet_records (supabase/migrations_019_wallet_records.sql). Writes are
 * insert-or-ignore on (network, signature, ix_index, inner_index): a record is
 * written once and never changed, so a re-scan, a restart or a second replica
 * leaves the table as it was. The cursors live in registro_checkpoints, as the
 * other sources' (fonte = 'wallet-<network>', ultima_assinatura = the next
 * `until`, migration 017).
 */

export type WalletDb = Pick<ExchangeDb, "readCursor" | "saveCursor" | "readLastSignature"> & {
  saveRecords(rows: WalletRecordRow[]): Promise<void>;
  /** The limits of the newest record of that agent on that wallet that set them (add / update), or null. */
  previousAgentLimits(network: string, wallet: string, agent: string): Promise<AgentLimits | null>;
};

export const AGENT_LIMIT_KINDS = ["agent_added", "agent_limits_changed", "agent_renewed"];

/** "relation does not exist" / not in the schema cache: migration 019 not applied. */
export function walletTableError(error: { code?: string; message?: string }): Error {
  const missing = ["42P01", "PGRST205", "PGRST204", "42703"].includes(error.code ?? "");
  return new Error(missing ? "migration 019 (wallet_records) not applied" : `wallet_records: ${error.message ?? "unknown error"}`);
}

export function createWalletDb(supabase: SupabaseClient, cursors: Pick<ExchangeDb, "readCursor" | "saveCursor" | "readLastSignature">, opts: { dryRun?: boolean } = {}): WalletDb {
  return {
    readCursor: cursors.readCursor,
    saveCursor: cursors.saveCursor,
    readLastSignature: cursors.readLastSignature,
    async saveRecords(rows) {
      if (rows.length === 0) return;
      if (opts.dryRun) {
        for (const r of rows) console.log(`[dry-run] wallet_records ${r.network} ${r.signature}#${r.ix_index}/${r.inner_index} ${r.kind} [${r.categories.join(",")}]`);
        return;
      }
      const { error } = await supabase.from("wallet_records").upsert(rows, { onConflict: "network,signature,ix_index,inner_index", ignoreDuplicates: true });
      if (error) throw walletTableError(error);
    },
    async previousAgentLimits(network, wallet, agent) {
      const { data, error } = await supabase
        .from("wallet_records")
        .select("details")
        .eq("network", network)
        .eq("wallet", wallet)
        .eq("agent", agent)
        .in("kind", AGENT_LIMIT_KINDS)
        .order("slot", { ascending: false })
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw walletTableError(error);
      const limits = (data?.details as { limits?: AgentLimits } | undefined)?.limits;
      return limits ?? null;
    },
  };
}
