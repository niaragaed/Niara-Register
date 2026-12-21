import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { NiaOrb, SideCard, TestnetBadge } from "@/components/wallet-ledger";
import { dictionaries } from "@/lib/i18n/dictionaries";
import { formatDate } from "@/lib/i18n/format";
import { getLocale } from "@/lib/i18n/get-locale";
import { kindLabel, showsOrb, sidesOf, walletAddressUrl, walletTxUrl, WALLET_NETWORK_NAMES } from "@/lib/wallet-ledger";
import { fetchAliasEvents, fetchWalletTransaction } from "@/lib/wallet-records-db";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ network: string; signature: string }> };

/** A Solana signature (base58, 64 bytes) or an EVM transaction hash. */
const SIGNATURE = /^([1-9A-HJ-NP-Za-km-z]{64,88}|0x[0-9a-fA-F]{64})$/;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { network, signature } = await params;
  return { alternates: { canonical: `/wallet/${network}/${signature}` }, robots: { index: false } };
}

/** Every Wallet record of one transaction, with both sides and the link to the explorer. */
export default async function WalletTransactionPage({ params }: Props) {
  const { network, signature } = await params;
  if (!(network in WALLET_NETWORK_NAMES) || !SIGNATURE.test(signature)) notFound();

  const locale = await getLocale();
  const w = dictionaries[locale].wallet;
  const result = await fetchWalletTransaction(network, signature);
  const records = result.ok ? result.data : [];
  const aliases = await fetchAliasEvents(network, records.flatMap((r) => [r.from_address, r.to_address, r.wallet].filter((a): a is string => !!a)));
  const txUrl = walletTxUrl(network, signature);
  const first = records[0];
  const testnet = first ? first.testnet : true;
  const label = "font-mono text-[11px] uppercase tracking-wide text-slate";

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 sm:px-6 sm:py-14">
      <Link href="/wallet" className="font-body text-xs text-slate underline decoration-slate/30 underline-offset-2 hover:text-ink">
        ← {w.txBack}
      </Link>

      <header className="mt-6 border-b border-slate/15 pb-8">
        <div className="flex flex-wrap items-center gap-3">
          <p className="font-mono text-xs uppercase tracking-wide text-slate">{w.txEyebrow}</p>
          {testnet && <TestnetBadge text={w.testnet} />}
        </div>
        <h1 className="mt-3 font-display text-3xl text-ink">{first ? kindLabel(first, w) : w.txTitle}</h1>
        <dl className="mt-5 grid gap-x-6 gap-y-3 font-body text-xs sm:grid-cols-[auto_1fr]">
          <dt className={label}>{w.fieldNetwork}</dt>
          <dd className="text-ink">{WALLET_NETWORK_NAMES[network]}</dd>
          <dt className={label}>{w.fieldSignature}</dt>
          <dd className="break-all font-mono text-ink">{signature}</dd>
          {first && (
            <>
              <dt className={label}>{w.fieldTime}</dt>
              <dd className="text-ink">{formatDate(first.block_time, locale)}</dd>
              <dt className={label}>{w.fieldSlot}</dt>
              <dd className="font-mono text-ink">{first.slot ?? first.block_number}</dd>
              <dt className={label}>{w.fieldProgram}</dt>
              <dd className="break-all font-mono">
                {walletAddressUrl(network, first.program_id) ? (
                  <a href={walletAddressUrl(network, first.program_id)!} target="_blank" rel="noreferrer" className="text-slate underline decoration-slate/30 underline-offset-2 hover:text-ink">
                    {first.program_id}
                  </a>
                ) : (
                  first.program_id
                )}
              </dd>
            </>
          )}
        </dl>
        {txUrl && (
          <a href={txUrl} target="_blank" rel="noreferrer" className="mt-6 inline-block border border-ink px-3 py-1.5 font-body text-xs text-ink transition-colors hover:bg-ink hover:text-bone">
            {w.txOpenExplorer} ↗
          </a>
        )}
      </header>

      {!result.ok ? (
        <div className="mt-8 border border-dashed border-slate/30 px-6 py-10">
          <p className="font-body text-sm text-slate">{result.reason === "not-configured" ? w.notConnected : result.reason === "not-migrated" ? w.notMigrated : w.unreachable}</p>
        </div>
      ) : records.length === 0 ? (
        <div className="mt-8 border border-dashed border-slate/30 px-6 py-10">
          <p className="font-body text-sm text-ink">{w.txNotIndexedTitle}</p>
          <p className="mt-2 font-body text-sm text-slate">{w.txNotIndexedText}</p>
        </div>
      ) : (
        <section className="mt-8">
          <h2 className={label}>{w.txInstructions}</h2>
          <ol className="mt-4 flex flex-col gap-6">
            {records.map((r) => {
              const sides = sidesOf(r, aliases, locale, w);
              const position = r.inner_index < 0 ? w.positionTop.replace("{ix}", String(r.ix_index)) : w.positionInner.replace("{ix}", String(r.ix_index)).replace("{inner}", String(r.inner_index));
              return (
                <li key={r.id} className="border border-slate/15 px-4 py-4 sm:px-5" data-kind={r.kind}>
                  <div className="flex flex-wrap items-center gap-2">
                    {showsOrb(r) && <NiaOrb label={w.orbLabel} />}
                    <p className="font-body text-sm text-ink">{kindLabel(r, w)}</p>
                    {r.categories.map((c) => (
                      <span key={c} className="border border-slate/25 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-slate">
                        {w.categories[c]}
                      </span>
                    ))}
                  </div>
                  <div className="mt-4 flex flex-col gap-3 sm:flex-row">
                    {sides.map((s) => (
                      <SideCard key={s.role} side={s} network={network} w={w} />
                    ))}
                  </div>
                  <dl className="mt-4 grid gap-x-6 gap-y-2 font-body text-xs sm:grid-cols-[auto_1fr]">
                    <dt className={label}>{w.fieldInstruction}</dt>
                    <dd className="font-mono text-ink">
                      {r.instruction}
                      {r.action ? ` · ${r.action}` : ""}
                    </dd>
                    <dt className={label}>{w.fieldPosition}</dt>
                    <dd className="text-ink">{position}</dd>
                    {r.agent && (
                      <>
                        <dt className={label}>{w.fieldAgent}</dt>
                        <dd className="break-all font-mono text-ink">{r.agent}</dd>
                      </>
                    )}
                    {r.reference && (
                      <>
                        <dt className={label}>{w.fieldReference}</dt>
                        <dd className="break-all font-mono text-ink">{r.reference}</dd>
                      </>
                    )}
                  </dl>
                  {Object.keys(r.details ?? {}).length > 0 && (
                    <details className="mt-4">
                      <summary className="cursor-pointer font-mono text-[11px] uppercase tracking-wide text-slate hover:text-ink">{w.fieldDetails}</summary>
                      <pre className="mt-2 overflow-x-auto bg-slate/5 p-3 font-mono text-[11px] leading-relaxed text-ink">{JSON.stringify(r.details, null, 2)}</pre>
                    </details>
                  )}
                </li>
              );
            })}
          </ol>
          <p className="mt-8 max-w-3xl font-body text-xs leading-relaxed text-slate">{w.unitsNote}</p>
        </section>
      )}
    </div>
  );
}
