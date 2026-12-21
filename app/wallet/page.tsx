import type { Metadata } from "next";
import Link from "next/link";
import { NiaOrb, TestnetBadge, WalletRecordRow } from "@/components/wallet-ledger";
import { dictionaries } from "@/lib/i18n/dictionaries";
import { getLocale } from "@/lib/i18n/get-locale";
import { parseWalletFilters, walletHref, WALLET_CATEGORIES, type WalletCategory, type WalletFilters } from "@/lib/wallet-ledger";
import { fetchAliasEvents, fetchWalletAssets, fetchWalletRecords } from "@/lib/wallet-records-db";

// Canonical URL on the production domain (metadataBase in app/layout.tsx).
export const metadata: Metadata = { alternates: { canonical: "/wallet" } };

// Read on every request: new records arrive every indexer tick.
export const dynamic = "force-dynamic";

/**
 * Niara Wallet records (wallet_records, migration 019): every successful
 * transaction of the Wallet program, read from the chain by the Register
 * indexer (indexer/wallet-*.ts). Filters are the query string, so a view can
 * be linked and works without JavaScript.
 */
export default async function WalletPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const locale = await getLocale();
  const w = dictionaries[locale].wallet;
  const { filters, ignored } = parseWalletFilters(await searchParams);

  const [records, assets] = await Promise.all([fetchWalletRecords(filters), fetchWalletAssets()]);
  const items = records.ok ? records.data.items : [];
  // Aliases are per network: one read per network on the page.
  const byNetwork = new Map<string, string[]>();
  for (const r of items) byNetwork.set(r.network, [...(byNetwork.get(r.network) ?? []), ...[r.from_address, r.to_address, r.wallet].filter((a): a is string => !!a)]);
  const aliasLists = await Promise.all([...byNetwork].map(([network, wallets]) => fetchAliasEvents(network, wallets)));
  const aliasesOf = new Map([...byNetwork.keys()].map((network, i) => [network, aliasLists[i]]));

  const base: WalletFilters = { ...filters, before: undefined };
  const categoryLink = (value: WalletCategory | undefined, label: string) => {
    const active = value === filters.category;
    return (
      <Link
        key={value ?? "all"}
        href={walletHref({ ...base, category: value })}
        aria-current={active ? "page" : undefined}
        className={`border px-3 py-1 font-body text-xs transition-colors ${active ? "border-ink text-ink" : "border-slate/25 text-slate hover:border-ink hover:text-ink"}`}
      >
        {label}
      </Link>
    );
  };
  const field = "border border-slate/30 bg-transparent px-2.5 py-1.5 font-body text-xs text-ink focus:border-ink focus:outline-none";
  const label = "font-mono text-[11px] uppercase tracking-wide text-slate";

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 sm:px-6 sm:py-14">
      <header className="border-b border-slate/15 pb-8">
        <div className="flex flex-wrap items-center gap-3">
          <p className="font-mono text-xs uppercase tracking-wide text-slate">{w.eyebrow}</p>
          <TestnetBadge text={w.testnetBadge} />
        </div>
        <h1 className="mt-3 font-display text-3xl text-ink">{w.title}</h1>
        <p className="mt-3 max-w-2xl font-body text-sm leading-relaxed text-slate">{w.lede}</p>
        <p className="mt-3 max-w-2xl font-body text-sm font-medium leading-relaxed text-ink">{w.source}</p>
        <p className="mt-3 max-w-2xl font-body text-xs leading-relaxed text-slate">{w.privacy}</p>
        <p className="mt-3 flex max-w-2xl items-center gap-2 font-body text-xs leading-relaxed text-slate">
          <NiaOrb label={w.orbLabel} />
          <span>{w.orbNote}</span>
        </p>
      </header>

      <nav aria-label={w.filterCategory} className="mt-8 flex flex-wrap gap-2">
        {categoryLink(undefined, w.filterAll)}
        {WALLET_CATEGORIES.map((c) => categoryLink(c, w.categories[c]))}
      </nav>

      {/* A plain GET form: the query string is the state. Dates are typed text
          (YYYY-MM-DD), not <input type="date">, whose format follows the browser's
          language instead of the app's. */}
      <form method="get" action="/wallet" className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_auto_auto_2fr_auto]">
        {filters.category && <input type="hidden" name="category" value={filters.category} />}
        <label className="flex flex-col gap-1">
          <span className={label}>{w.filterAsset}</span>
          <select name="asset" defaultValue={filters.asset ?? ""} className={field}>
            <option value="">{w.assetAll}</option>
            {filters.asset && !assets.some((a) => a.value === filters.asset) && <option value={filters.asset}>{filters.asset}</option>}
            {assets.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>{w.filterFrom}</span>
          <input name="from" defaultValue={filters.from ?? ""} placeholder={w.datePlaceholder} pattern="\d{4}-\d{2}-\d{2}" maxLength={10} autoComplete="off" className={`${field} font-mono placeholder:font-body placeholder:text-slate/60`} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>{w.filterTo}</span>
          <input name="to" defaultValue={filters.to ?? ""} placeholder={w.datePlaceholder} pattern="\d{4}-\d{2}-\d{2}" maxLength={10} autoComplete="off" className={`${field} font-mono placeholder:font-body placeholder:text-slate/60`} />
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className={label}>{w.filterWallet}</span>
          <input name="wallet" defaultValue={filters.wallet ?? ""} placeholder={w.walletPlaceholder} spellCheck={false} autoComplete="off" className={`${field} font-mono placeholder:font-body placeholder:text-slate/60`} />
        </label>
        <div className="flex items-end gap-3">
          <button type="submit" className="border border-ink px-3 py-1.5 font-body text-xs text-ink transition-colors hover:bg-ink hover:text-bone">
            {w.apply}
          </button>
          {(filters.asset || filters.from || filters.to || filters.wallet || filters.category) && (
            <Link href="/wallet" className="pb-1.5 font-body text-xs text-slate underline decoration-slate/30 underline-offset-2 hover:text-ink">
              {w.clear}
            </Link>
          )}
        </div>
      </form>
      <p className="mt-2 font-body text-[11px] text-slate">{w.datesNote}</p>
      {ignored.length > 0 && (
        <p className="mt-2 font-body text-xs text-amber-900">
          {w.ignored} {ignored.join(", ")}
        </p>
      )}

      <div className="mt-6">
        {!records.ok ? (
          <div className="border border-dashed border-slate/30 px-6 py-10">
            <p className="font-body text-sm text-slate">{records.reason === "not-configured" ? w.notConnected : records.reason === "not-migrated" ? w.notMigrated : w.unreachable}</p>
          </div>
        ) : items.length === 0 ? (
          <div className="border border-dashed border-slate/30 px-6 py-10">
            <p className="font-body text-sm text-slate">{w.empty}</p>
          </div>
        ) : (
          <>
            <ul className="border-t border-slate/15">
              {items.map((r) => (
                <WalletRecordRow key={r.id} r={r} aliases={aliasesOf.get(r.network) ?? []} locale={locale} w={w} />
              ))}
            </ul>
            <div className="mt-6 flex flex-wrap gap-4">
              {records.data.nextCursor && (
                <Link href={walletHref({ ...filters, before: records.data.nextCursor })} className="border border-slate/25 px-3 py-1.5 font-body text-xs text-ink hover:border-ink">
                  {w.older}
                </Link>
              )}
              {filters.before && (
                <Link href={walletHref(base)} className="px-1 py-1.5 font-body text-xs text-slate underline decoration-slate/30 underline-offset-2 hover:text-ink">
                  {w.newest}
                </Link>
              )}
            </div>
          </>
        )}
      </div>

      <p className="mt-8 max-w-3xl font-body text-xs leading-relaxed text-slate">{w.unitsNote}</p>
    </div>
  );
}
