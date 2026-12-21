import Image from "next/image";
import Link from "next/link";
import { formatDate } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import {
  kindLabel,
  showsOrb,
  shortAddress,
  sidesOf,
  walletAddressUrl,
  WALLET_NETWORK_NAMES,
  type AliasEvent,
  type Side,
  type WalletRecord,
} from "@/lib/wallet-ledger";

type W = Dictionary["wallet"];

/** The Nia-Orb, vendored from niara-wallet design/nia-orb-icon.svg (indexer/vendor/niara-wallet/SOURCE.json). */
export function NiaOrb({ label, size = 20 }: { label: string; size?: number }) {
  return <Image src="/wallet/nia-orb-icon.svg" alt={label} title={label} width={size} height={size} unoptimized className="inline-block shrink-0" />;
}

export function TestnetBadge({ text }: { text: string }) {
  return (
    <span className="border border-amber-700/50 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wide text-amber-900">{text}</span>
  );
}

function AddressLink({ network, address, alias }: { network: string; address: string | null; alias: string | null }) {
  if (!address) return <span className="text-slate">—</span>;
  const url = walletAddressUrl(network, address);
  const text = (
    <>
      {alias && <span className="mr-1 font-body text-ink">{alias}</span>}
      <span className="font-mono">{shortAddress(address)}</span>
    </>
  );
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" className="break-all text-slate underline decoration-slate/30 underline-offset-2 hover:text-ink" title={address}>
      {text}
    </a>
  ) : (
    <span title={address}>{text}</span>
  );
}

/** One side of a record: paying, receiving, or the wallet acted on. */
export function SideCard({ side, network, w }: { side: Side; network: string; w: W }) {
  const heading = side.role === "paying" ? w.sidePaying : side.role === "receiving" ? w.sideReceiving : w.sideWallet;
  return (
    <div className="min-w-0 flex-1 border border-slate/15 px-4 py-3" data-side={side.role} data-orb={side.orb ? "yes" : "no"}>
      <div className="flex items-center gap-2">
        {side.orb && <NiaOrb label={w.orbLabel} />}
        <p className="font-mono text-[11px] uppercase tracking-wide text-slate">{heading}</p>
      </div>
      {side.role === "receiving" ? (
        <>
          <p className="mt-2 font-body text-xs text-slate">
            {w.from} <span className="text-ink">{side.title}</span>
          </p>
          <p className="mt-1 font-body text-xs text-slate">
            {w.to} <AddressLink network={network} address={side.address} alias={side.alias} />
          </p>
        </>
      ) : (
        <>
          {side.title !== (side.alias ?? "") && side.role === "paying" && <p className="mt-2 font-body text-xs text-ink">{side.title}</p>}
          <p className="mt-1 font-body text-xs">
            <AddressLink network={network} address={side.address} alias={side.alias} />
          </p>
        </>
      )}
      {side.amount && (
        <p className={`mt-2 font-mono text-sm ${side.role === "receiving" ? "text-emerald-800" : "text-ink"}`}>{side.amount}</p>
      )}
    </div>
  );
}

/** A row of the list: what happened, when, the sides in short, the link to the transaction's records. */
export function WalletRecordRow({ r, aliases, locale, w }: { r: WalletRecord; aliases: AliasEvent[]; locale: Locale; w: W }) {
  const sides = sidesOf(r, aliases, locale, w);
  const paying = sides.find((s) => s.role === "paying");
  const receiving = sides.find((s) => s.role === "receiving");
  const subject = sides.find((s) => s.role === "subject");
  const orb = showsOrb(r);
  return (
    <li className="border-b border-slate/15 py-4" data-kind={r.kind}>
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:gap-6">
        <div className="min-w-0 md:w-56 md:shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            {orb && <NiaOrb label={w.orbLabel} />}
            <Link href={`/wallet/${r.network}/${r.signature}`} className="font-body text-sm text-ink underline decoration-slate/30 underline-offset-2 hover:decoration-ink">
              {kindLabel(r, w)}
            </Link>
          </div>
          <p className="mt-1 font-body text-xs text-slate">{formatDate(r.block_time, locale)}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {r.testnet && <TestnetBadge text={w.testnet} />}
            {r.categories.map((c) => (
              <span key={c} className="border border-slate/25 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-slate">
                {w.categories[c]}
              </span>
            ))}
          </div>
        </div>

        <div className="min-w-0 flex-1 font-body text-xs text-slate">
          {paying && receiving ? (
            <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-center sm:gap-2">
              <span className="flex items-center gap-1.5">
                {paying.orb && <NiaOrb label={w.orbLabel} size={16} />}
                <span className="text-ink">{paying.title}</span>
              </span>
              <span aria-hidden="true">→</span>
              <span className="flex items-center gap-1.5">
                {receiving.orb && <NiaOrb label={w.orbLabel} size={16} />}
                <span className="text-ink">{receiving.alias ?? (receiving.address ? shortAddress(receiving.address) : "—")}</span>
                <span className="sr-only">
                  {" "}
                  ({w.from} {receiving.title})
                </span>
              </span>
            </div>
          ) : (
            subject && (
              <span className="text-ink">
                {subject.alias ?? (subject.address ? shortAddress(subject.address) : WALLET_NETWORK_NAMES[r.network] ?? r.network)}
              </span>
            )
          )}
          {typeof r.details?.handle === "string" && <p className="mt-1 font-mono text-ink">@{r.details.handle}</p>}
        </div>

        <div className="md:w-48 md:shrink-0 md:text-right">
          {(paying?.amount ?? subject?.amount) && (
            <p className="font-mono text-sm text-ink">{(paying?.amount ?? subject?.amount ?? "").replace(/^−/, "")}</p>
          )}
          <p className="mt-1 font-body text-[11px] text-slate">{WALLET_NETWORK_NAMES[r.network] ?? r.network}</p>
        </div>
      </div>
    </li>
  );
}
