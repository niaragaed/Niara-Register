/**
 * New transactions of a Solana program since a source's cursor, shared by the
 * four Solana sources (solana.ts, v2.ts, pmes-solana.ts, exchange-solana.ts).
 *
 * getSignaturesForAddress returns signatures newest first. With `until` = the
 * newest signature already processed, an idle poll returns an empty page; the
 * slot guard (slot <= cursor slot) stays as the stop condition when the
 * signature is not known yet (before migration 017, or a first run) or the node
 * does not honour `until`.
 *
 * Page size: `limit` 1000, the method's maximum. Alchemy bills
 * getSignaturesForAddress per call (40 CU), not per signature, so the largest
 * page means the fewest calls when catching up, and `until` keeps idle pages
 * empty. Paging always goes down to the cursor: the API cannot return the
 * oldest new signatures first, so capping the pages per tick would process
 * transactions out of order.
 */

export type SignatureInfo = { signature: string; slot: number; err: unknown };

export type SignatureCursor = { slot: number; lastSignature: string | null };

export type SignaturePageOptions = { before?: string; until?: string; limit: number };

export const SIGNATURE_PAGE_LIMIT = 1000;

/** Signatures newer than the cursor, oldest first. */
export async function listNewSignatures(
  fetchPage: (options: SignaturePageOptions) => Promise<SignatureInfo[]>,
  cursor: SignatureCursor,
  limit = SIGNATURE_PAGE_LIMIT,
): Promise<SignatureInfo[]> {
  const found: SignatureInfo[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await fetchPage({
      limit,
      ...(before ? { before } : {}),
      ...(cursor.lastSignature ? { until: cursor.lastSignature } : {}),
    });
    let reached = false;
    for (const s of page) {
      if (s.slot <= cursor.slot || s.signature === cursor.lastSignature) {
        reached = true;
        break;
      }
      found.push(s);
    }
    if (reached || page.length < limit) break;
    before = page[page.length - 1].signature;
  }
  return found.reverse();
}

/**
 * The newest signature of a processed list (oldest first), to store as the
 * next `until`, with its slot.
 */
export function newestOf(found: SignatureInfo[]): { slot: number; signature: string } | null {
  if (found.length === 0) return null;
  const last = found[found.length - 1];
  return { slot: Math.max(...found.map((s) => s.slot)), signature: last.signature };
}

/** Supabase/PostgREST error for a column that does not exist yet (migration 017 not applied). */
export function isMissingColumn(error: { code?: string; message?: string } | null | undefined, column: string): boolean {
  if (!error) return false;
  return error.code === "42703" || error.code === "PGRST204" || (new RegExp(column).test(error.message ?? "") && /column/i.test(error.message ?? ""));
}
