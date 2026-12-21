/**
 * What a Wallet record shows (lib/wallet-ledger.ts), with the real EN and PT
 * dictionaries and hand-made records; no database:
 * - the Nia-Orb on BOTH sides of an agent-initiated record, and on agent configuration;
 * - "Agent of @user" on the receiving side when the payer has an on-chain payment key at that slot;
 * - aliasAt: the handle held at the record's slot, released handles dropped;
 * - amounts in asset units in the app's language, base units when decimals are unknown;
 * - labels, explorer links, the filters read from the query string, São Paulo day bounds.
 * Run: npm test
 */
import assert from "node:assert/strict";
import { dictionaries } from "../lib/i18n/dictionaries";
import {
  aliasAt,
  amountString,
  dayBounds,
  formatRecordAmount,
  isWalletCategory,
  kindLabel,
  parseWalletFilters,
  showsOrb,
  sidesOf,
  walletHref,
  walletTxUrl,
  WALLET_CATEGORIES,
  WALLET_RECORD_COLUMNS,
  type AliasEvent,
  type WalletRecord,
} from "../lib/wallet-ledger";

const PAYER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SHOP = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const AGENT = "AgNtQ1m4v8bQd7nV7fF8b3sX1hGz6yKcP2rT9uWqLmEa";
const MINT = "MXBVhB1fHowXssUW8zoorqp6dM3bQvDwQqN7Tnjnd8v";

const record = (over: Partial<WalletRecord>): WalletRecord => ({
  id: 1,
  network: "solana-devnet",
  signature: "5".repeat(88),
  ix_index: 0,
  inner_index: -1,
  slot: 1000,
  block_number: null,
  block_time: "2026-12-20T15:29:00.000Z",
  testnet: true,
  program_id: "62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA",
  instruction: "execute",
  action: null,
  kind: "transfer",
  categories: ["statement"],
  wallet: PAYER,
  from_address: PAYER,
  to_address: SHOP,
  agent: null,
  by_agent: false,
  mint: MINT,
  amount: "12500000",
  decimals: 6,
  symbol: "NTUSDC",
  reference: null,
  details: {},
  ...over,
});

async function main() {
  const en = dictionaries.en.wallet;
  const pt = dictionaries.pt.wallet;
  const aliases: AliasEvent[] = [{ wallet: PAYER, slot: 900, id: 1, kind: "alias_registered", handle: "maria" }];

  // Nia-Orb on both sides; "Agent of @maria" on the receiving side.
  const agentPay = record({ instruction: "agent_pay_charge", kind: "charge_paid", categories: ["statement", "charges", "agent"], agent: AGENT, by_agent: true });
  const sides = sidesOf(agentPay, aliases, "en", en);
  assert.deepEqual(
    sides.map((s) => [s.role, s.orb]),
    [
      ["paying", true],
      ["receiving", true],
    ],
    "agent record: the Nia-Orb on both sides",
  );
  assert.equal(sides[1].title, "Agent of @maria");
  assert.equal(sides[0].title, "Agent AgNt…LmEa for @maria");
  assert.equal(sides[0].amount, "−12.50 NTUSDC");
  assert.equal(sides[1].amount, "+12.50 NTUSDC");
  assert.equal(sidesOf(agentPay, aliases, "pt", pt)[1].title, "Agente de @maria");
  assert.equal(sidesOf(agentPay, aliases, "pt", pt)[1].amount, "+12,50 NTUSDC");

  // Without an alias at that slot: the short address, never a guessed name.
  assert.equal(sidesOf(agentPay, [], "en", en)[1].title, "Agent of 7xKX…gAsU");
  assert.equal(sidesOf({ ...agentPay, slot: 800 }, aliases, "en", en)[1].title, "Agent of 7xKX…gAsU", "alias registered after the record: not used");

  // An owner transfer: no orb on either side, plain payer.
  const plain = sidesOf(record({}), aliases, "en", en);
  assert.deepEqual(plain.map((s) => s.orb), [false, false]);
  assert.equal(plain[1].title, "@maria");

  // Agent configuration has one side, with the orb.
  const added = sidesOf(record({ kind: "agent_added", categories: ["agent"], agent: AGENT, from_address: null, to_address: null, mint: null, amount: null, decimals: null, symbol: null }), aliases, "en", en);
  assert.deepEqual(added.map((s) => [s.role, s.orb, s.alias]), [["subject", true, "@maria"]]);
  assert.equal(showsOrb({ by_agent: true, categories: ["statement"] }), true);
  assert.equal(showsOrb({ by_agent: false, categories: ["charges"] }), false);

  // aliasAt: oldest held handle at the slot; a released handle is gone.
  const history: AliasEvent[] = [
    { wallet: PAYER, slot: 10, id: 1, kind: "alias_registered", handle: "first" },
    { wallet: PAYER, slot: 20, id: 2, kind: "alias_registered", handle: "second" },
    { wallet: PAYER, slot: 30, id: 3, kind: "alias_released", handle: "first" },
    { wallet: SHOP, slot: 5, id: 4, kind: "alias_registered", handle: "shop" },
  ];
  assert.equal(aliasAt(history, PAYER, 5), null);
  assert.equal(aliasAt(history, PAYER, 25), "first");
  assert.equal(aliasAt(history, PAYER, 30), "second");
  assert.equal(aliasAt(history, SHOP, 100), "shop");

  // Amounts.
  assert.equal(formatRecordAmount(record({ amount: "1234567890" }), "en", en), "1,234.56789 NTUSDC");
  assert.equal(formatRecordAmount(record({ amount: "1234567890" }), "pt", pt), "1.234,56789 NTUSDC");
  assert.equal(formatRecordAmount(record({ mint: null, symbol: null, decimals: 9, amount: "250000000" }), "en", en), "0.25 SOL");
  assert.equal(formatRecordAmount(record({ decimals: null, symbol: null, amount: "7" }), "en", en), `7 ${en.baseUnits} · MXBV…nd8v`);
  assert.equal(formatRecordAmount(record({ amount: null }), "en", en), null);
  assert.equal(amountString(record({ amount: 12 })), "12");
  assert.ok(WALLET_RECORD_COLUMNS.includes("amount::text"), "numeric(78,0) is read as text: no precision lost");

  // Labels.
  assert.equal(kindLabel({ kind: "transfer", details: {} }, en), en.kinds.transfer);
  assert.equal(kindLabel({ kind: "transfer", details: { proposal: true } }, en), en.kindProposal.transfer);
  for (const k of Object.keys(en.kinds)) assert.ok(k in pt.kinds, `pt has kind ${k}`);
  for (const c of WALLET_CATEGORIES) assert.ok(en.categories[c] && pt.categories[c], `category ${c} in both languages`);
  assert.equal(dictionaries.en.nav.wallet, "Wallet");
  assert.equal(dictionaries.pt.nav.wallet, "Wallet");

  // Links and filters.
  assert.equal(walletTxUrl("solana-devnet", "abc"), "https://explorer.solana.com/tx/abc?cluster=devnet");
  assert.ok(isWalletCategory("agent") && !isWalletCategory("contacts"));
  const { filters, ignored } = parseWalletFilters({ category: "agent", asset: "SOL", from: "2026-12-01", to: "2026-12-20", wallet: PAYER, before: "2026-12-20T15:29:00.000Z_7" });
  assert.deepEqual(ignored, []);
  assert.equal(walletHref(filters), `/wallet?category=agent&asset=SOL&from=2026-12-01&to=2026-12-20&wallet=${PAYER}&before=2026-12-20T15%3A29%3A00.000Z_7`);
  const bad = parseWalletFilters({ category: "kyc", asset: "x;drop", from: "20/12/2026", wallet: "a,b.eq.c" });
  assert.deepEqual(bad.filters, {});
  assert.equal(bad.ignored.length, 4, "every malformed filter is said, none reaches the query");
  assert.deepEqual(dayBounds("2026-12-20", "2026-12-20"), { gte: "2026-12-20T03:00:00.000Z", lt: "2026-12-21T03:00:00.000Z" }, "São Paulo days");

  console.log("wallet-ledger: ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
