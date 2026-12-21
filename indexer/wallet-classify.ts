import type { Decoded } from "./wallet-idl";
import type { DecodedEvent, DecodedWalletTransaction, Invocation } from "./wallet-decode";

/**
 * What a Niara Wallet record shows, from on-chain data only: the decoded
 * instruction (its arguments and accounts) and the events the program emitted
 * in that invocation. Categories follow the Wallet app
 * (niara-wallet app/src/lib/activity-view.ts `classifyRow`, W6f):
 *
 *   statement  money in or out: transfers, charge payments, agent payments
 *   charges    a charge created, paid or revoked
 *   agent      an agent acted (paid, charged, proposed an action the owner
 *              approved) or the owner configured an agent (added, limits
 *              changed, renewed, revoked)
 *   account    wallet created, passkeys (devices), approval policy and daily
 *              limits, payment keys (aliases), charges sessions, delegations
 *
 * A record may be in more than one category (a charge an agent paid is in
 * statement, charges and agent). Program configuration (init_config,
 * update_config) and an instruction the vendored IDL does not decode are in
 * none: they are listed under "All" only.
 *
 * Never here: contacts (end-to-end encrypted, off-chain), KYC, e-mail, device
 * names. The charge label is on-chain only as a hash and is shown as one.
 * docs/wallet-records.md lists every field and its on-chain source.
 */

export type WalletCategory = "statement" | "charges" | "agent" | "account";
export const WALLET_CATEGORIES: WalletCategory[] = ["statement", "charges", "agent", "account"];

export type WalletKind =
  | "wallet_created"
  | "transfer"
  | "agent_payment"
  | "charge_created"
  | "charge_paid"
  | "charge_revoked"
  | "agent_added"
  | "agent_limits_changed"
  | "agent_renewed"
  | "agent_revoked"
  | "passkey_added"
  | "passkey_removed"
  | "policy_changed"
  | "alias_registered"
  | "alias_released"
  | "charge_session_opened"
  | "charge_session_closed"
  | "delegation_approved"
  | "delegation_revoked"
  | "delegation_expired"
  | "token_approval"
  | "program_config"
  | "unknown_instruction";

/** A wallet_records row (supabase/migrations_019_wallet_records.sql). */
export type WalletRecordRow = {
  network: string;
  signature: string;
  ix_index: number;
  inner_index: number;
  slot: number;
  block_time: string;
  testnet: boolean;
  program_id: string;
  instruction: string;
  action: string | null;
  kind: WalletKind;
  categories: WalletCategory[];
  /** The Niara wallet the instruction acted on (its PDA address). */
  wallet: string | null;
  /** Paying side of a money movement (where the money left). */
  from_address: string | null;
  /** Receiving side (the owner of the account the money reached). */
  to_address: string | null;
  /** The agent key that signed, proposed, created or revoked; the agent configured (agent_* kinds). */
  agent: string | null;
  /** An agent initiated it (signed it, or proposed the action the owner approved). */
  by_agent: boolean;
  /** Mint; null with an amount = SOL (lamports). */
  mint: string | null;
  /** Integer in base units, as a string. */
  amount: string | null;
  decimals: number | null;
  symbol: string | null;
  reference: string | null;
  details: Record<string, Decoded>;
  args: Record<string, Decoded> | null;
  accounts: Record<string, string>;
  events: DecodedEvent[];
};

export type AgentLimits = { mints: { mint: string; max_per_payment: string; daily_cap: string }[]; recipients: string[]; expires_at: string };

/** Same limits (order ignored): the Wallet app's `sameLimits` (app/src/lib/agent-actions.ts). */
export function sameLimits(a: AgentLimits, b: AgentLimits): boolean {
  const mints = (l: AgentLimits) => l.mints.map((m) => `${m.mint}:${m.max_per_payment}:${m.daily_cap}`).sort().join("|");
  const recipients = (l: AgentLimits) => [...l.recipients].sort().join("|");
  return mints(a) === mints(b) && recipients(a) === recipients(b);
}

/** A renewal: the same limits and a later expiry (the app's `isRenewal`). Anything else is a limits change. */
export function isRenewal(previous: AgentLimits | null, current: AgentLimits): boolean {
  return previous !== null && BigInt(current.expires_at) > BigInt(previous.expires_at) && sameLimits(previous, current);
}

/** state.rs `charge_by` and `pay_path`, `delegation_end`. */
export const CHARGE_BY = ["owner", "agent", "session"] as const;
export const PAY_PATH = ["direct", "owner", "agent"] as const;
export const DELEGATION_END = ["owner", "expired", "stale"] as const;

/** The networks whose records are testnet records (shown with the TESTNET badge). */
export const TESTNET_NETWORKS = new Set(["solana-devnet", "base-sepolia", "robinhood-testnet", "hyperevm-testnet", "tempo-testnet"]);

const SOL_DECIMALS = 9;

type Ctx = {
  network: string;
  tx: DecodedWalletTransaction;
  /** The limits the agent had before this record (the newest earlier add / update of that agent on that wallet), or null. */
  previousLimits(wallet: string, agent: string): Promise<AgentLimits | null>;
};

const str = (v: Decoded | undefined): string | null => (typeof v === "string" ? v : null);
const obj = (v: Decoded | undefined): Record<string, Decoded> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Decoded>) : {});
const eventOf = (inv: Invocation, name: string) => inv.events.find((e) => e.name === name)?.fields;

/** One record per invocation. `null` never: an undecodable instruction is still recorded, as such. */
export async function classifyInvocation(inv: Invocation, ctx: Ctx): Promise<WalletRecordRow> {
  const { tx, network } = ctx;
  const row: WalletRecordRow = {
    network,
    signature: tx.signature,
    ix_index: inv.ixIndex,
    inner_index: inv.innerIndex,
    slot: tx.slot,
    block_time: new Date((tx.blockTime ?? 0) * 1000).toISOString(),
    testnet: TESTNET_NETWORKS.has(network),
    program_id: "",
    instruction: inv.instruction ?? "unknown",
    action: null,
    kind: "unknown_instruction",
    categories: [],
    wallet: inv.accounts.wallet ?? null,
    from_address: null,
    to_address: null,
    agent: null,
    by_agent: false,
    mint: null,
    amount: null,
    decimals: null,
    symbol: null,
    reference: null,
    details: {},
    args: inv.args,
    accounts: inv.accounts,
    events: inv.events,
  };
  if (tx.logsTruncated) row.details.logs_truncated = true;
  if (inv.decodeError || !inv.args) {
    row.details.discriminator = inv.discriminator;
    row.details.decode_error = inv.decodeError ?? "no arguments";
    return row;
  }
  const a = inv.args;
  const money = (from: string | null, to: string | null, mint: string | null, amount: string | null) => {
    row.from_address = from;
    row.to_address = to;
    row.mint = mint;
    row.amount = amount;
    row.decimals = mint === null ? (amount === null ? null : SOL_DECIMALS) : (tx.mintDecimals.get(mint) ?? null);
    if (mint === null && amount !== null) row.symbol = "SOL";
  };

  switch (inv.instruction) {
    case "create_wallet": {
      const ev = eventOf(inv, "WalletCreated");
      row.kind = "wallet_created";
      row.categories = ["account"];
      row.wallet = str(ev?.wallet) ?? inv.accounts.wallet ?? null;
      row.details.passkey = str(a.pubkey);
      return row;
    }
    case "execute":
    case "execute_proposal": {
      const action = obj(a.action);
      const variant = str(action.variant) ?? "unknown";
      const f = obj(action.fields);
      row.action = variant;
      const owner = eventOf(inv, "OwnerActionExecuted");
      row.details.nonce = str(a.nonce);
      if (owner) row.details.approvals = owner.approvals;
      if (inv.instruction === "execute_proposal") {
        row.by_agent = true;
        row.agent = str(a.origin);
        row.details.proposal = true;
      }
      await classifyAction(row, variant, f, inv, ctx, money);
      if (row.by_agent && !row.categories.includes("agent")) row.categories = [...row.categories, "agent"];
      return row;
    }
    case "agent_transfer": {
      const ev = eventOf(inv, "AgentTransfer");
      row.kind = "agent_payment";
      row.categories = ["statement", "agent"];
      row.by_agent = true;
      row.agent = inv.accounts.agent ?? str(ev?.agent);
      row.reference = inv.accounts.reference ?? str(ev?.reference);
      money(inv.accounts.wallet ?? str(ev?.wallet), str(a.recipient), inv.accounts.mint ?? str(ev?.mint), str(a.amount));
      if (ev) {
        row.details.day_index = ev.day_index;
        row.details.spent_today = ev.spent_today;
      }
      return row;
    }
    case "pay_charge":
    case "agent_pay_charge": {
      const ev = eventOf(inv, "ChargePaid");
      const viaAgent = inv.instruction === "agent_pay_charge";
      row.kind = "charge_paid";
      row.categories = viaAgent ? ["statement", "charges", "agent"] : ["statement", "charges"];
      row.by_agent = viaAgent;
      if (viaAgent) row.agent = inv.accounts.agent ?? null;
      row.reference = inv.accounts.reference ?? str(ev?.reference);
      const payer = viaAgent ? (inv.accounts.wallet ?? str(ev?.payer)) : (str(ev?.payer) ?? inv.accounts.payer ?? null);
      // The Niara wallet acted on: the paying wallet on the agent path; on the
      // direct path (any signer pays) the charged wallet, from the event.
      row.wallet = viaAgent ? (inv.accounts.wallet ?? null) : str(ev?.wallet);
      money(payer, str(ev?.wallet), inv.accounts.mint ?? str(ev?.mint), str(a.amount));
      row.details.charge = inv.accounts.charge ?? str(ev?.charge);
      if (ev) {
        row.details.label_hash = ev.label_hash;
        row.details.path = PAY_PATH[ev.path as number] ?? (ev.path as number);
        row.details.created_at = ev.created_at;
        row.details.paid_at = ev.paid_at;
      }
      return row;
    }
    case "create_charge": {
      const ev = eventOf(inv, "ChargeCreated");
      const kind = ev ? CHARGE_BY[ev.creator_kind as number] : undefined;
      row.kind = "charge_created";
      row.categories = kind === "agent" ? ["charges", "agent"] : ["charges"];
      row.by_agent = kind === "agent";
      if (row.by_agent) row.agent = str(ev?.creator);
      row.reference = inv.accounts.reference ?? str(ev?.reference);
      row.mint = inv.accounts.mint ?? str(ev?.mint);
      row.amount = str(a.amount);
      row.decimals = row.mint ? (tx.mintDecimals.get(row.mint) ?? null) : null;
      row.to_address = row.wallet;
      row.details.charge = inv.accounts.charge ?? str(ev?.charge);
      row.details.label_hash = str(a.label_hash);
      if (ev) {
        row.details.created_by = kind ?? (ev.creator_kind as number);
        row.details.creator = ev.creator;
        row.details.created_at = ev.created_at;
      }
      return row;
    }
    case "revoke_charge": {
      const ev = eventOf(inv, "ChargeRevoked");
      const kind = ev ? CHARGE_BY[ev.by_kind as number] : undefined;
      row.kind = "charge_revoked";
      row.categories = kind === "agent" ? ["charges", "agent"] : ["charges"];
      row.by_agent = kind === "agent";
      if (row.by_agent) row.agent = str(ev?.by);
      row.reference = inv.accounts.reference ?? str(ev?.reference);
      row.mint = str(ev?.mint);
      row.amount = str(ev?.amount);
      row.decimals = row.mint ? (tx.mintDecimals.get(row.mint) ?? null) : null;
      row.to_address = row.wallet;
      row.details.charge = inv.accounts.charge ?? str(ev?.charge);
      if (ev) {
        row.details.label_hash = ev.label_hash;
        row.details.revoked_by = kind ?? (ev.by_kind as number);
        row.details.by = ev.by;
        row.details.revoked_at = ev.revoked_at;
      }
      return row;
    }
    case "close_charge_session": {
      row.kind = "charge_session_closed";
      row.categories = ["account"];
      row.details.session = inv.accounts.session ?? null;
      return row;
    }
    case "expire_delegation": {
      const ev = eventOf(inv, "DelegationRevoked");
      row.kind = "delegation_expired";
      row.categories = ["account"];
      row.mint = str(ev?.mint);
      row.details.delegation = inv.accounts.delegation ?? str(ev?.delegation);
      row.details.token_account = inv.accounts.token_account ?? str(ev?.token_account);
      if (ev) {
        row.details.delegate = ev.delegate;
        row.details.reason = DELEGATION_END[ev.reason as number] ?? (ev.reason as number);
        row.details.at = ev.at;
      }
      return row;
    }
    case "init_config":
    case "update_config": {
      const ev = eventOf(inv, "ConfigUpdated");
      row.kind = "program_config";
      row.categories = [];
      row.wallet = null;
      row.details.chain_tag = str(ev?.chain_tag) ?? str(a.chain_tag);
      row.details.admin = ev?.admin ?? a.new_admin ?? inv.accounts.admin ?? null;
      // Origins and rpId hashes of the passkey relying parties (public program settings).
      row.details.relying_parties = (ev?.relying_parties ?? a.relying_parties ?? null) as Decoded;
      return row;
    }
  }
  return row;
}

async function classifyAction(
  row: WalletRecordRow,
  variant: string,
  f: Record<string, Decoded>,
  inv: Invocation,
  ctx: Ctx,
  money: (from: string | null, to: string | null, mint: string | null, amount: string | null) => void,
): Promise<void> {
  const wallet = row.wallet;
  const transfer = inv.events.find((e) => e.name === "OwnerTransfer")?.fields;
  switch (variant) {
    case "TransferSol":
      row.kind = "transfer";
      row.categories = ["statement"];
      row.reference = str(f.reference);
      money(wallet, str(f.recipient), null, str(f.lamports));
      return;
    case "TransferToken":
      row.kind = "transfer";
      row.categories = ["statement"];
      row.reference = str(f.reference);
      money(wallet, str(f.recipient), str(f.mint), str(f.amount));
      // The action carries the decimals the owners signed (transfer_checked enforces them).
      if (typeof f.decimals === "number") row.decimals = f.decimals;
      return;
    case "PayCharge": {
      const ev = inv.events.find((e) => e.name === "ChargePaid")?.fields;
      row.kind = "charge_paid";
      row.categories = ["statement", "charges"];
      row.reference = str(f.reference);
      money(wallet, str(f.recipient), str(f.mint), str(f.amount));
      row.details.charge = str(ev?.charge) ?? inv.remaining[0] ?? null;
      if (ev) {
        row.details.label_hash = ev.label_hash;
        row.details.path = PAY_PATH[ev.path as number] ?? (ev.path as number);
        row.details.created_at = ev.created_at;
        row.details.paid_at = ev.paid_at;
      }
      return;
    }
    case "CreateCharge": {
      const ev = inv.events.find((e) => e.name === "ChargeCreated")?.fields;
      row.kind = "charge_created";
      row.categories = ["charges"];
      row.reference = str(f.reference);
      row.mint = str(f.mint);
      row.amount = str(f.amount);
      row.decimals = row.mint ? (ctx.tx.mintDecimals.get(row.mint) ?? null) : null;
      row.to_address = wallet;
      row.details.charge = str(ev?.charge) ?? inv.remaining[0] ?? null;
      row.details.label_hash = str(f.label_hash);
      row.details.created_by = "owner";
      if (ev) row.details.created_at = ev.created_at;
      return;
    }
    case "RevokeCharge": {
      const ev = inv.events.find((e) => e.name === "ChargeRevoked")?.fields;
      row.kind = "charge_revoked";
      row.categories = ["charges"];
      row.reference = str(f.reference);
      row.mint = str(ev?.mint);
      row.amount = str(ev?.amount);
      row.decimals = row.mint ? (ctx.tx.mintDecimals.get(row.mint) ?? null) : null;
      row.to_address = wallet;
      row.details.charge = str(ev?.charge) ?? inv.remaining[0] ?? null;
      row.details.revoked_by = "owner";
      if (ev) {
        row.details.label_hash = ev.label_hash;
        row.details.revoked_at = ev.revoked_at;
      }
      return;
    }
    case "AddAgent":
    case "UpdateAgentLimits": {
      const agent = str(f.agent);
      const limits = obj(f.limits) as unknown as AgentLimits;
      row.agent = agent;
      row.categories = ["agent"];
      row.details.limits = f.limits ?? null;
      if (variant === "AddAgent") row.kind = "agent_added";
      else {
        const previous = wallet && agent ? await ctx.previousLimits(wallet, agent) : null;
        row.kind = isRenewal(previous, limits) ? "agent_renewed" : "agent_limits_changed";
        if (previous) row.details.previous_expires_at = previous.expires_at;
      }
      return;
    }
    case "RevokeAgent":
      row.kind = "agent_revoked";
      row.categories = ["agent"];
      row.agent = str(f.agent);
      return;
    case "AddPasskey":
      row.kind = "passkey_added";
      row.categories = ["account"];
      row.details.passkey = str(obj(f.passkey).pubkey);
      return;
    case "RemovePasskey":
      row.kind = "passkey_removed";
      row.categories = ["account"];
      row.details.passkey = str(f.pubkey);
      return;
    case "RegisterAlias":
    case "ReleaseAlias":
      row.kind = variant === "RegisterAlias" ? "alias_registered" : "alias_released";
      row.categories = ["account"];
      // The program stores the handle lowercased (actions.rs normalize_handle; only [a-z0-9._-] pass).
      row.details.handle = (str(f.handle) ?? "").toLowerCase();
      row.details.alias_account = inv.remaining[0] ?? null;
      return;
    case "SetPolicy":
      row.kind = "policy_changed";
      row.categories = ["account"];
      row.details.threshold = f.threshold ?? null;
      row.details.sol_daily_allowance = f.sol_daily_allowance ?? null;
      row.details.allowances = f.allowances ?? null;
      return;
    case "OpenChargeSession": {
      const ev = inv.events.find((e) => e.name === "ChargeSessionOpened")?.fields;
      row.kind = "charge_session_opened";
      row.categories = ["account"];
      row.details.session = str(ev?.session) ?? inv.remaining[0] ?? null;
      row.details.expires_at = f.expires_at ?? null;
      return;
    }
    case "ApproveDelegation": {
      const ev = inv.events.find((e) => e.name === "DelegationApproved")?.fields;
      row.kind = "delegation_approved";
      row.categories = ["account"];
      row.mint = str(ev?.mint) ?? inv.remaining[1] ?? null;
      row.amount = str(f.amount);
      row.decimals = typeof f.decimals === "number" ? f.decimals : null;
      row.details.delegate = str(f.delegate);
      row.details.token_account = str(f.token_account);
      row.details.expires_at = f.expires_at ?? null;
      if (ev) row.details.delegation = ev.delegation;
      return;
    }
    case "Revoke": {
      const ev = inv.events.find((e) => e.name === "DelegationRevoked")?.fields;
      row.kind = "delegation_revoked";
      row.categories = ["account"];
      row.details.token_account = str(f.token_account);
      if (ev) {
        row.mint = str(ev.mint);
        row.details.delegate = ev.delegate;
        row.details.delegation = ev.delegation;
        row.details.reason = DELEGATION_END[ev.reason as number] ?? (ev.reason as number);
      }
      return;
    }
    case "Approve":
      // Refused by the program since phase 2b; recorded as it ran on an older binary.
      row.kind = "token_approval";
      row.categories = ["account"];
      row.mint = inv.remaining[1] ?? null;
      row.amount = str(f.amount);
      row.decimals = typeof f.decimals === "number" ? f.decimals : null;
      row.details.delegate = str(f.delegate);
      row.details.token_account = str(f.token_account);
      return;
  }
  // A variant this IDL does not know: recorded as an undecoded action.
  row.kind = "unknown_instruction";
  row.details.decode_error = `unknown action ${variant}`;
  if (transfer) row.details.owner_transfer = transfer as Decoded;
}

/** Every record of one decoded transaction. */
export async function classifyTransaction(tx: DecodedWalletTransaction, ctx: Omit<Ctx, "tx">, programId: string): Promise<WalletRecordRow[]> {
  const rows: WalletRecordRow[] = [];
  const known = new Map<string, AgentLimits>();
  for (const inv of tx.invocations) {
    const row = await classifyInvocation(inv, {
      ...ctx,
      tx,
      // An earlier update of the same agent in this transaction counts first.
      previousLimits: async (w, ag) => known.get(`${w}:${ag}`) ?? ctx.previousLimits(w, ag),
    });
    row.program_id = programId;
    if (tx.logEventsDropped) row.details.log_events_dropped = true;
    if ((row.kind === "agent_added" || row.kind === "agent_limits_changed" || row.kind === "agent_renewed") && row.wallet && row.agent && row.details.limits) {
      known.set(`${row.wallet}:${row.agent}`, row.details.limits as unknown as AgentLimits);
    }
    rows.push(row);
  }
  return rows;
}
