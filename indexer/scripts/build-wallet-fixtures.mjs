// Builds the Niara Wallet decoding fixtures (test/fixtures/wallet/transactions.json and
// test/fixtures/wallet/accounts.json) with Anchor's own Borsh coder (@anchor-lang/core, the version
// niara-wallet pins) from the vendored IDL, so the indexer's decoder is checked against an encoder
// that is not its own.
//
// Every fixture is SYNTHETIC: deterministic keys and signatures derived from labels, never sent to any
// chain. The test (test/wallet.test.ts) reads only the committed JSON: it never touches niara-wallet's
// working tree or any network.
//
// Run from indexer/, with a niara-wallet checkout at the vendored commit (b132c8d) that has run `npm ci`:
//   node scripts/build-wallet-fixtures.mjs <path to niara-wallet>
// e.g. node scripts/build-wallet-fixtures.mjs ../../niara-wallet
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const walletRepo = process.argv[2];
if (!walletRepo) {
  console.error("usage: node scripts/build-wallet-fixtures.mjs <path to niara-wallet>");
  process.exit(2);
}
const req = createRequire(join(walletRepo, "package.json"));
const anchorPkg = JSON.parse(readFileSync(req.resolve("@anchor-lang/core/package.json"), "utf8"));
const { BorshCoder } = req("@anchor-lang/core");
const BN = req("bn.js");
const { PublicKey } = req("@solana/web3.js");
const bs58 = req("bs58").default ?? req("bs58");

const manifest = JSON.parse(readFileSync(new URL("../vendor/niara-wallet/SOURCE.json", import.meta.url), "utf8"));
const idlBytes = readFileSync(new URL("../vendor/niara-wallet/niara_wallet.json", import.meta.url));
const idlEntry = manifest.files.find((f) => f.path.endsWith("niara_wallet.json"));
if (createHash("sha256").update(idlBytes).digest("hex") !== idlEntry.sha256) throw new Error("vendored IDL does not match SOURCE.json");
const idl = JSON.parse(idlBytes.toString("utf8"));
const coder = new BorshCoder(idl);
const PROGRAM = idl.address;
const programKey = new PublicKey(PROGRAM);

// ── deterministic synthetic values ────────────────────────────────────────────────
const sha = (s) => createHash("sha256").update(s).digest();
const key = (label) => new PublicKey(sha(`niara-register wallet fixture key ${label}`));
const sig = (label) => bs58.encode(Buffer.concat([sha(`sig1 ${label}`), sha(`sig2 ${label}`)]));
const bytes = (label, n) => {
  let out = Buffer.alloc(0);
  for (let i = 0; out.length < n; i++) out = Buffer.concat([out, sha(`${label} ${i}`)]);
  return out.subarray(0, n);
};
const p256 = (label) => Buffer.concat([Buffer.from([2]), bytes(`p256 ${label}`, 32)]);
const walletPda = (label) => {
  const id = sha(`passkey ${label}`);
  const [pda, bump] = PublicKey.findProgramAddressSync([Buffer.from("wallet"), id], programKey);
  return { pda, id, bump };
};
const eventAuthority = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], programKey)[0];
const EVENT_IX_TAG = Buffer.from("e445a52e51cb9a1d", "hex");
const SYSTEM = new PublicKey("11111111111111111111111111111111");
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const IX_SYSVAR = new PublicKey("Sysvar1nstructions1111111111111111111111111");
const COMPUTE_BUDGET = new PublicKey("ComputeBudget111111111111111111111111111111");
const SECP256R1 = new PublicKey("Secp256r1SigVerify1111111111111111111111111");
const OTHER_PROGRAM = key("another program");

// ── normal form, as the indexer's decoder writes it (wallet-idl.ts) ───────────────
function norm(type, v) {
  if (typeof type === "string") {
    switch (type) {
      case "u64":
      case "i64":
      case "u128":
      case "i128":
        return BN.isBN(v) ? v.toString(10) : String(v);
      case "pubkey":
        return v.toBase58();
      case "bytes":
        return Buffer.from(v).toString("hex");
      default:
        return v;
    }
  }
  if (type.array) return type.array[0] === "u8" ? Buffer.from(v).toString("hex") : v.map((x) => norm(type.array[0], x));
  if (type.vec) return v.map((x) => norm(type.vec, x));
  if (type.option) return v === null ? null : norm(type.option, v);
  const def = idl.types.find((t) => t.name === type.defined.name);
  if (def.type.kind === "struct") return Object.fromEntries(def.type.fields.map((f) => [f.name, norm(f.type, v[f.name])]));
  const [variantName, inner] = Object.entries(v)[0];
  const index = def.type.variants.findIndex((x) => x.name === variantName);
  const variant = def.type.variants[index];
  const fields = variant.fields ?? [];
  if (fields.length === 0) return { variant: variantName, index, fields: {} };
  if (typeof fields[0] === "object" && "name" in fields[0]) return { variant: variantName, index, fields: Object.fromEntries(fields.map((f) => [f.name, norm(f.type, inner[f.name])])) };
  return { variant: variantName, index, fields: fields.map((t, i) => norm(t, inner[i])) };
}
const normArgs = (ixName, args) => {
  const ix = idl.instructions.find((i) => i.name === ixName);
  return Object.fromEntries(ix.args.map((a) => [a.name, norm(a.type, args[a.name])]));
};
const normEvent = (name, fields) => norm({ defined: { name } }, fields);

const encodeEvent = (name, fields) => {
  const ev = idl.events.find((e) => e.name === name);
  return Buffer.concat([Buffer.from(ev.discriminator), coder.types.encode(name, fields)]);
};

// ── transaction builder ──────────────────────────────────────────────────────────
/**
 * instructions: [{ program, accounts: PublicKey[], data: Buffer, logs?: (program events) [{name, fields}], cpiEvents?: [{name, fields}],
 *   inner?: [{ program, accounts, data, events? }]   // calls from this instruction into other programs (or into ours)
 *   noInvokeLog?: true (precompile) }]
 */
function buildTx(label, instructions, opts = {}) {
  const keys = [];
  const index = (k) => {
    const s = k.toBase58();
    let i = keys.indexOf(s);
    if (i < 0) {
      keys.push(s);
      i = keys.length - 1;
    }
    return i;
  };
  index(key(`${label} fee payer`));
  const message = [];
  const innerGroups = [];
  const logs = [];
  const eventCpi = (ev) => ({
    programIdIndex: index(programKey),
    accounts: [index(eventAuthority)],
    data: bs58.encode(Buffer.concat([EVENT_IX_TAG, encodeEvent(ev.name, ev.fields)])),
  });
  instructions.forEach((ix, i) => {
    message.push({ programIdIndex: index(ix.program), accounts: ix.accounts.map(index), data: bs58.encode(ix.data), stackHeight: null });
    const inner = [];
    if (!ix.noInvokeLog) logs.push(`Program ${ix.program.toBase58()} invoke [1]`);
    if (ix.program.equals(programKey)) logs.push(`Program log: Instruction: ${ix.logName ?? "X"}`);
    for (const ev of ix.logs ?? []) logs.push(`Program data: ${encodeEvent(ev.name, ev.fields).toString("base64")}`);
    for (const forged of ix.forgedLogs ?? []) logs.push(`Program data: ${encodeEvent(forged.name, forged.fields).toString("base64")}`);
    for (const c of ix.inner ?? []) {
      inner.push({ programIdIndex: index(c.program), accounts: c.accounts.map(index), data: bs58.encode(c.data), stackHeight: 2 });
      logs.push(`Program ${c.program.toBase58()} invoke [2]`);
      for (const ev of c.logs ?? []) logs.push(`Program data: ${encodeEvent(ev.name, ev.fields).toString("base64")}`);
      for (const ev of c.cpiEvents ?? []) {
        inner.push({ ...eventCpi(ev), stackHeight: 3 });
        logs.push(`Program ${PROGRAM} invoke [3]`, `Program ${PROGRAM} success`);
      }
      logs.push(`Program ${c.program.toBase58()} success`);
    }
    for (const ev of ix.cpiEvents ?? []) {
      inner.push({ ...eventCpi(ev), stackHeight: 2 });
      logs.push(`Program ${PROGRAM} invoke [2]`, `Program ${PROGRAM} success`);
    }
    for (const f of ix.forgedCpi ?? []) {
      // Another program calls ours with the event tag, its only account NOT the event authority
      // (on-chain the program's event handler refuses it; the decoder must not take it as an event either way).
      inner.push({ programIdIndex: index(programKey), accounts: [index(f.authority)], data: bs58.encode(Buffer.concat([EVENT_IX_TAG, encodeEvent(f.name, f.fields)])), stackHeight: 2 });
      logs.push(`Program ${PROGRAM} invoke [2]`, `Program ${PROGRAM} success`);
    }
    if (!ix.noInvokeLog) logs.push(`Program ${ix.program.toBase58()} success`);
    if (inner.length > 0) innerGroups.push({ index: i, instructions: inner });
  });
  const tokenBalances = (opts.tokenBalances ?? []).map((b) => ({ accountIndex: index(b.account), mint: b.mint.toBase58(), owner: b.owner?.toBase58(), uiTokenAmount: { amount: b.amount, decimals: b.decimals } }));
  return {
    slot: opts.slot ?? 530000000,
    blockTime: opts.blockTime ?? 1766300000,
    transaction: { signatures: [sig(label)], message: { accountKeys: keys, instructions: message } },
    meta: {
      err: opts.err ?? null,
      logMessages: opts.truncate ? [...logs.slice(0, opts.truncate), "Log truncated"] : logs,
      loadedAddresses: { writable: [], readonly: [] },
      innerInstructions: innerGroups,
      preTokenBalances: tokenBalances,
      postTokenBalances: tokenBalances,
    },
  };
}

const ixData = (name, args) => coder.instruction.encode(name, args);
const accountsOf = (name, map) => idl.instructions.find((i) => i.name === name).accounts.map((a) => map[a.name] ?? key(`account ${a.name}`));

// ── the actors ───────────────────────────────────────────────────────────────────
const alice = walletPda("alice");
const bob = walletPda("bob");
const agent = key("agent of alice");
const usdc = key("mint NTUSDC");
const config = PublicKey.findProgramAddressSync([Buffer.from("config")], programKey)[0];
const relayer = key("relayer");
const ref = key("reference 1");
const chargePda = PublicKey.findProgramAddressSync([Buffer.from("charge"), bob.pda.toBuffer(), ref.toBuffer()], programKey)[0];
const sessionPda = key("charge session");
const limitsA = { mints: [{ mint: usdc, max_per_payment: new BN(5_000_000), daily_cap: new BN(20_000_000) }], recipients: [bob.pda], expires_at: new BN(1767000000) };
const limitsRenewed = { ...limitsA, expires_at: new BN(1769000000) };
const limitsChanged = { ...limitsA, mints: [{ mint: usdc, max_per_payment: new BN(9_000_000), daily_cap: new BN(20_000_000) }] };
const clientData = [{ Compact: { origin: 0, rest: Buffer.from('{"type":"webauthn.get"}') } }];

const cases = [];
function add(name, description, tx, expect) {
  cases.push({ name, description, tx, expect });
}

/** One owner action through `execute` (or `execute_proposal` when `origin`). */
function ownerCase(name, action, remaining, events, opts = {}) {
  const ixName = opts.origin ? "execute_proposal" : "execute";
  const args = { ...(opts.origin ? { origin: opts.origin } : {}), action, nonce: new BN(opts.nonce ?? 7), expires_at: new BN(1766300600), client_data: clientData };
  const kind = idl.types.find((t) => t.name === "WalletAction").type.variants.findIndex((v) => v.name === Object.keys(action)[0]);
  const ownerEvents = [
    ...events,
    { name: "OwnerActionExecuted", fields: { wallet: alice.pda, nonce: new BN(opts.nonce ?? 7), kind, approvals: 1 } },
    ...(opts.origin ? [{ name: "AgentProposalExecuted", fields: { wallet: alice.pda, nonce: new BN(opts.nonce ?? 7), kind, agent: opts.origin } }] : []),
  ];
  const accounts = [...accountsOf(ixName, { payer: relayer, config, wallet: alice.pda, instructions: IX_SYSVAR, system_program: SYSTEM, agent_policy: key("agent policy") }), ...remaining];
  const precompile = { program: SECP256R1, accounts: [], data: Buffer.from([1, 0]), noInvokeLog: true };
  const tx = buildTx(name, [precompile, { program: programKey, accounts, data: ixData(ixName, args), logs: ownerEvents, logName: ixName }], opts.tx);
  add(name, `${ixName}(${Object.keys(action)[0]})`, tx, [
    { ixIndex: 1, innerIndex: -1, instruction: ixName, args: normArgs(ixName, args), events: ownerEvents.map((e) => ({ name: e.name, fields: normEvent(e.name, e.fields), via: "log" })) },
  ]);
}

// create_wallet
{
  const passkey = p256("alice");
  const args = { pubkey: passkey, credential_id_hash: sha("credential alice") };
  const ev = { name: "WalletCreated", fields: { wallet: alice.pda, passkey } };
  const tx = buildTx("create_wallet", [{ program: programKey, accounts: accountsOf("create_wallet", { payer: relayer, wallet: alice.pda, system_program: SYSTEM }), data: ixData("create_wallet", args), logs: [ev], logName: "CreateWallet" }]);
  add("create_wallet", "create_wallet + WalletCreated (emit!)", tx, [{ ixIndex: 0, innerIndex: -1, instruction: "create_wallet", args: normArgs("create_wallet", args), events: [{ name: ev.name, fields: normEvent(ev.name, ev.fields), via: "log" }] }]);
}

ownerCase("execute_transfer_sol", { TransferSol: { recipient: bob.pda, lamports: new BN(250_000_000), reference: null } }, [bob.pda], [
  { name: "OwnerTransfer", fields: { wallet: alice.pda, mint: null, amount: new BN(250_000_000), recipient: bob.pda, reference: null } },
]);
ownerCase(
  "execute_transfer_token",
  { TransferToken: { mint: usdc, recipient: bob.pda, amount: new BN(12_500_000), decimals: 6, reference: ref } },
  [key("alice usdc ata"), usdc, key("bob usdc ata"), TOKEN, ref],
  [{ name: "OwnerTransfer", fields: { wallet: alice.pda, mint: usdc, amount: new BN(12_500_000), recipient: bob.pda, reference: ref } }],
  { tx: { tokenBalances: [{ account: key("alice usdc ata"), mint: usdc, owner: alice.pda, amount: "87500000", decimals: 6 }] } },
);
ownerCase("execute_approve", { Approve: { token_account: key("alice usdc ata"), delegate: key("delegate"), amount: new BN(1), decimals: 6 } }, [key("alice usdc ata"), usdc, key("delegate"), TOKEN], []);
ownerCase("execute_revoke", { Revoke: { token_account: key("alice usdc ata") } }, [key("alice usdc ata"), TOKEN, key("delegation"), relayer], [
  { name: "DelegationRevoked", fields: { wallet: alice.pda, delegation: key("delegation"), token_account: key("alice usdc ata"), mint: usdc, delegate: key("delegate"), reason: 0, at: new BN(1766300000) } },
]);
ownerCase("execute_add_passkey", { AddPasskey: { passkey: { pubkey: p256("alice phone"), credential_id_hash: sha("credential alice phone") } } }, [key("device history")], []);
ownerCase("execute_remove_passkey", { RemovePasskey: { pubkey: p256("alice phone") } }, [key("device history")], []);
ownerCase("execute_add_agent", { AddAgent: { agent, limits: limitsA } }, [key("agent policy")], [], { nonce: 3 });
ownerCase("execute_update_agent_renewal", { UpdateAgentLimits: { agent, limits: limitsRenewed } }, [key("agent policy")], [], { nonce: 4 });
ownerCase("execute_update_agent_limits", { UpdateAgentLimits: { agent, limits: limitsChanged } }, [key("agent policy")], [], { nonce: 5 });
ownerCase("execute_revoke_agent", { RevokeAgent: { agent } }, [key("agent policy")], []);
ownerCase("execute_register_alias", { RegisterAlias: { handle: "Alice.Pay" } }, [key("alias alice.pay")], []);
ownerCase("execute_release_alias", { ReleaseAlias: { handle: "alice.pay" } }, [key("alias alice.pay"), relayer], []);
ownerCase("execute_set_policy", { SetPolicy: { threshold: 2, sol_daily_allowance: new BN(1_000_000_000), allowances: [{ mint: usdc, amount: new BN(100_000_000) }] } }, [], [
  { name: "PolicyUpdated", fields: { wallet: alice.pda, approval_threshold: 2, sol_daily_allowance: new BN(1_000_000_000), allowances: [{ mint: usdc, amount: new BN(100_000_000) }] } },
]);
ownerCase("execute_create_charge", { CreateCharge: { reference: ref, mint: usdc, amount: new BN(3_000_000), label_hash: sha("label") } }, [chargePda, usdc, ref], [
  { name: "ChargeCreated", fields: { charge: chargePda, wallet: alice.pda, reference: ref, mint: usdc, amount: new BN(3_000_000), label_hash: sha("label"), creator_kind: 0, creator: alice.pda, created_at: new BN(1766300000) } },
]);
ownerCase("execute_revoke_charge", { RevokeCharge: { reference: ref } }, [chargePda, relayer, ref], [
  { name: "ChargeRevoked", fields: { charge: chargePda, wallet: alice.pda, reference: ref, mint: usdc, amount: new BN(3_000_000), label_hash: sha("label"), by_kind: 0, by: alice.pda, revoked_at: new BN(1766300100) } },
]);
ownerCase(
  "execute_pay_charge",
  { PayCharge: { recipient: bob.pda, reference: ref, mint: usdc, amount: new BN(4_000_000) } },
  [chargePda, relayer, key("alice usdc ata"), usdc, key("bob usdc ata"), TOKEN, ref],
  [
    {
      name: "ChargePaid",
      fields: { charge: chargePda, wallet: bob.pda, reference: ref, mint: usdc, amount: new BN(4_000_000), label_hash: sha("label"), payer: alice.pda, source: key("alice usdc ata"), destination: key("bob usdc ata"), path: 1, created_at: new BN(1766290000), paid_at: new BN(1766300000) },
    },
  ],
  { tx: { tokenBalances: [{ account: key("alice usdc ata"), mint: usdc, owner: alice.pda, amount: "1", decimals: 6 }] } },
);
ownerCase("execute_open_charge_session", { OpenChargeSession: { session_key: p256("session"), expires_at: new BN(1766340000) } }, [sessionPda], [
  { name: "ChargeSessionOpened", fields: { wallet: alice.pda, session: sessionPda, session_key: p256("session"), passkey: p256("alice"), expires_at: new BN(1766340000) } },
]);
ownerCase(
  "execute_approve_delegation",
  { ApproveDelegation: { token_account: key("alice usdc ata"), delegate: key("settlement authority"), amount: new BN(50_000_000), decimals: 6, expires_at: new BN(1768000000) } },
  [key("alice usdc ata"), usdc, key("settlement authority"), TOKEN, key("delegation")],
  [{ name: "DelegationApproved", fields: { wallet: alice.pda, delegation: key("delegation"), token_account: key("alice usdc ata"), mint: usdc, delegate: key("settlement authority"), amount: new BN(50_000_000), expires_at: new BN(1768000000) } }],
);
ownerCase(
  "execute_proposal_transfer",
  { TransferToken: { mint: usdc, recipient: bob.pda, amount: new BN(2_000_000), decimals: 6, reference: null } },
  [key("alice usdc ata"), usdc, key("bob usdc ata"), TOKEN],
  [{ name: "OwnerTransfer", fields: { wallet: alice.pda, mint: usdc, amount: new BN(2_000_000), recipient: bob.pda, reference: null } }],
  { origin: agent, nonce: 9 },
);
ownerCase("execute_proposal_limits", { UpdateAgentLimits: { agent, limits: limitsRenewed } }, [key("agent policy")], [], { origin: agent, nonce: 10 });

// agent_transfer (emit_cpi)
{
  const args = { amount: new BN(1_500_000), recipient: bob.pda };
  const ev = { name: "AgentTransfer", fields: { wallet: alice.pda, agent, mint: usdc, amount: new BN(1_500_000), recipient: bob.pda, reference: ref, day_index: new BN(20441), spent_today: new BN(1_500_000) } };
  const accounts = accountsOf("agent_transfer", { agent, wallet: alice.pda, policy: key("agent policy"), mint: usdc, source: key("alice usdc ata"), destination: key("bob usdc ata"), reference: ref, token_program: TOKEN, event_authority: eventAuthority, program: programKey });
  const tx = buildTx("agent_transfer", [{ program: programKey, accounts, data: ixData("agent_transfer", args), cpiEvents: [ev], logName: "AgentTransfer" }], {
    tokenBalances: [{ account: key("alice usdc ata"), mint: usdc, owner: alice.pda, amount: "10", decimals: 6 }],
  });
  add("agent_transfer", "agent_transfer + AgentTransfer (emit_cpi)", tx, [{ ixIndex: 0, innerIndex: -1, instruction: "agent_transfer", args: normArgs("agent_transfer", args), events: [{ name: ev.name, fields: normEvent(ev.name, ev.fields), via: "cpi" }] }]);
}

/** A charges instruction with an emit_cpi event. */
function cpiCase(name, ixName, args, accountMap, ev, opts = {}) {
  const accounts = accountsOf(ixName, { event_authority: eventAuthority, program: programKey, ...accountMap });
  const tx = buildTx(name, [{ program: programKey, accounts, data: ixData(ixName, args), cpiEvents: ev ? [ev] : [], logName: ixName }], opts.tx);
  add(name, `${ixName}${ev ? ` + ${ev.name} (emit_cpi)` : ""}`, tx, [
    { ixIndex: 0, innerIndex: -1, instruction: ixName, args: normArgs(ixName, args), events: ev ? [{ name: ev.name, fields: normEvent(ev.name, ev.fields), via: "cpi" }] : [] },
  ]);
}
const paid = (path, payer) => ({
  name: "ChargePaid",
  fields: { charge: chargePda, wallet: bob.pda, reference: ref, mint: usdc, amount: new BN(4_000_000), label_hash: sha("label"), payer, source: key("payer usdc ata"), destination: key("bob usdc ata"), path, created_at: new BN(1766290000), paid_at: new BN(1766300000) },
});
cpiCase("agent_pay_charge", "agent_pay_charge", { amount: new BN(4_000_000) }, { agent, wallet: alice.pda, policy: key("agent policy"), charge: chargePda, rent_payer: relayer, mint: usdc, source: key("payer usdc ata"), destination: key("bob usdc ata"), reference: ref, token_program: TOKEN }, paid(2, alice.pda), {
  tx: { tokenBalances: [{ account: key("payer usdc ata"), mint: usdc, owner: alice.pda, amount: "1", decimals: 6 }] },
});
cpiCase("pay_charge", "pay_charge", { amount: new BN(4_000_000) }, { payer: key("outside payer"), charge: chargePda, rent_payer: relayer, mint: usdc, source: key("payer usdc ata"), destination: key("bob usdc ata"), reference: ref, token_program: TOKEN }, paid(0, key("outside payer")));
const created = (kind, creator) => ({
  name: "ChargeCreated",
  fields: { charge: chargePda, wallet: bob.pda, reference: ref, mint: usdc, amount: new BN(3_000_000), label_hash: sha("label"), creator_kind: kind, creator, created_at: new BN(1766300000) },
});
cpiCase("create_charge_agent", "create_charge", { amount: new BN(3_000_000), label_hash: sha("label") }, { payer: relayer, signer: agent, config, wallet: bob.pda, authority: key("agent policy"), charge: chargePda, mint: usdc, reference: ref, instructions: IX_SYSVAR, system_program: SYSTEM }, created(1, agent));
cpiCase("create_charge_session", "create_charge", { amount: new BN(3_000_000), label_hash: sha("label") }, { payer: relayer, signer: relayer, config, wallet: bob.pda, authority: sessionPda, charge: chargePda, mint: usdc, reference: ref, instructions: IX_SYSVAR, system_program: SYSTEM }, created(2, sessionPda));
cpiCase("revoke_charge_agent", "revoke_charge", {}, { signer: agent, config, wallet: bob.pda, authority: key("agent policy"), charge: chargePda, rent_payer: relayer, reference: ref, instructions: IX_SYSVAR }, {
  name: "ChargeRevoked",
  fields: { charge: chargePda, wallet: bob.pda, reference: ref, mint: usdc, amount: new BN(3_000_000), label_hash: sha("label"), by_kind: 1, by: agent, revoked_at: new BN(1766300100) },
});
cpiCase("close_charge_session", "close_charge_session", {}, { session: sessionPda, wallet: alice.pda, rent_payer: relayer }, null);
cpiCase("expire_delegation", "expire_delegation", {}, { delegation: key("delegation"), wallet: alice.pda, token_account: key("alice usdc ata"), rent_payer: relayer, token_program: TOKEN }, {
  name: "DelegationRevoked",
  fields: { wallet: alice.pda, delegation: key("delegation"), token_account: key("alice usdc ata"), mint: usdc, delegate: key("settlement authority"), reason: 1, at: new BN(1768000001) },
});

// init_config / update_config (emit!)
{
  const rps = [{ rp_id_hash: sha("niaraglobal.com"), origin: "https://wallet.niaraglobal.com" }];
  const args = { chain_tag: "solana:devnet", relying_parties: rps };
  const ev = { name: "ConfigUpdated", fields: { admin: key("admin"), chain_tag: "solana:devnet", relying_parties: rps } };
  const tx = buildTx("init_config", [{ program: programKey, accounts: accountsOf("init_config", { admin: key("admin"), config, program: programKey, system_program: SYSTEM }), data: ixData("init_config", args), logs: [ev], logName: "InitConfig" }]);
  add("init_config", "init_config + ConfigUpdated", tx, [{ ixIndex: 0, innerIndex: -1, instruction: "init_config", args: normArgs("init_config", args), events: [{ name: ev.name, fields: normEvent(ev.name, ev.fields), via: "log" }] }]);
  const args2 = { relying_parties: rps, new_admin: key("admin 2") };
  const ev2 = { name: "ConfigUpdated", fields: { admin: key("admin 2"), chain_tag: "solana:devnet", relying_parties: rps } };
  const tx2 = buildTx("update_config", [{ program: programKey, accounts: accountsOf("update_config", { admin: key("admin"), config, system_program: SYSTEM }), data: ixData("update_config", args2), logs: [ev2], logName: "UpdateConfig" }]);
  add("update_config", "update_config + ConfigUpdated", tx2, [{ ixIndex: 0, innerIndex: -1, instruction: "update_config", args: normArgs("update_config", args2), events: [{ name: ev2.name, fields: normEvent(ev2.name, ev2.fields), via: "log" }] }]);
}

// Two invocations in one transaction (a compute budget instruction first) and a CPI from another program.
{
  const a1 = { amount: new BN(1_000_000), recipient: bob.pda };
  const e1 = { name: "AgentTransfer", fields: { wallet: alice.pda, agent, mint: usdc, amount: new BN(1_000_000), recipient: bob.pda, reference: ref, day_index: new BN(20441), spent_today: new BN(1_000_000) } };
  const e2 = { name: "AgentTransfer", fields: { wallet: alice.pda, agent, mint: usdc, amount: new BN(2_000_000), recipient: bob.pda, reference: ref, day_index: new BN(20441), spent_today: new BN(3_000_000) } };
  const a2 = { amount: new BN(2_000_000), recipient: bob.pda };
  const accounts = accountsOf("agent_transfer", { agent, wallet: alice.pda, policy: key("agent policy"), mint: usdc, source: key("alice usdc ata"), destination: key("bob usdc ata"), reference: ref, token_program: TOKEN, event_authority: eventAuthority, program: programKey });
  const tx = buildTx("two invocations and a cpi", [
    { program: COMPUTE_BUDGET, accounts: [], data: Buffer.from([2, 0x40, 0x0d, 0x03, 0x00]) },
    { program: programKey, accounts, data: ixData("agent_transfer", a1), cpiEvents: [e1], logName: "AgentTransfer" },
    { program: OTHER_PROGRAM, accounts: [programKey, ...accounts], data: Buffer.from([9, 9]), inner: [{ program: programKey, accounts, data: ixData("agent_transfer", a2), cpiEvents: [e2] }] },
  ]);
  add("multi_and_cpi", "compute budget, agent_transfer at index 1, another program calling agent_transfer at index 2 (inner 0)", tx, [
    { ixIndex: 1, innerIndex: -1, instruction: "agent_transfer", args: normArgs("agent_transfer", a1), events: [{ name: e1.name, fields: normEvent(e1.name, e1.fields), via: "cpi" }] },
    { ixIndex: 2, innerIndex: 0, instruction: "agent_transfer", args: normArgs("agent_transfer", a2), events: [{ name: e2.name, fields: normEvent(e2.name, e2.fields), via: "cpi" }] },
  ]);
}

// Forged events: another program logs a "Program data:" line with our event, and a call into our program with the
// event tag but not signed by the event authority. Neither may become an event of the record.
{
  const forged = { name: "OwnerTransfer", fields: { wallet: alice.pda, mint: null, amount: new BN(999_000_000_000), recipient: key("thief"), reference: null } };
  const args = { pubkey: p256("carol"), credential_id_hash: sha("credential carol") };
  const carol = walletPda("carol");
  const ev = { name: "WalletCreated", fields: { wallet: carol.pda, passkey: p256("carol") } };
  const tx = buildTx("forged", [
    { program: OTHER_PROGRAM, accounts: [programKey], data: Buffer.from([1]), forgedLogs: [forged], forgedCpi: [{ ...forged, authority: key("fake authority") }] },
    { program: programKey, accounts: accountsOf("create_wallet", { payer: relayer, wallet: carol.pda, system_program: SYSTEM }), data: ixData("create_wallet", args), logs: [ev], logName: "CreateWallet" },
  ]);
  add("forged_events", "an event logged by another program and an unsigned event-tagged call are ignored", tx, [
    { ixIndex: 0, innerIndex: 0, instruction: null, args: null, events: [] },
    { ixIndex: 1, innerIndex: -1, instruction: "create_wallet", args: normArgs("create_wallet", args), events: [{ name: ev.name, fields: normEvent(ev.name, ev.fields), via: "log" }] },
  ]);
}

// A failed transaction: nothing.
{
  const args = { amount: new BN(1), recipient: bob.pda };
  const accounts = accountsOf("agent_transfer", { agent, wallet: alice.pda, event_authority: eventAuthority, program: programKey });
  add("failed", "a failed transaction decodes to no invocation", buildTx("failed", [{ program: programKey, accounts, data: ixData("agent_transfer", args) }], { err: { InstructionError: [0, { Custom: 6000 }] } }), []);
}

// An instruction the IDL does not know (a later program version).
{
  const tx = buildTx("unknown", [{ program: programKey, accounts: [relayer], data: Buffer.from("0102030405060708ff", "hex") }]);
  add("unknown_instruction", "a discriminator the vendored IDL does not have", tx, [{ ixIndex: 0, innerIndex: -1, instruction: null, args: null, events: [] }]);
}

// Truncated log: the emit! events after the cut are missing, the instruction is still decoded.
{
  const action = { TransferSol: { recipient: bob.pda, lamports: new BN(5), reference: null } };
  const args = { action, nonce: new BN(11), expires_at: new BN(1766300600), client_data: clientData };
  const accounts = [...accountsOf("execute", { payer: relayer, config, wallet: alice.pda, instructions: IX_SYSVAR, system_program: SYSTEM }), bob.pda];
  const events = [
    { name: "OwnerTransfer", fields: { wallet: alice.pda, mint: null, amount: new BN(5), recipient: bob.pda, reference: null } },
    { name: "OwnerActionExecuted", fields: { wallet: alice.pda, nonce: new BN(11), kind: 0, approvals: 1 } },
  ];
  const tx = buildTx("truncated", [{ program: programKey, accounts, data: ixData("execute", args), logs: events, logName: "Execute" }], { truncate: 3 });
  add("truncated_logs", "log cut after the first event", tx, [{ ixIndex: 0, innerIndex: -1, instruction: "execute", args: normArgs("execute", args), events: [{ name: events[0].name, fields: normEvent(events[0].name, events[0].fields), via: "log" }] }]);
}

// ── Wallet accounts: 313, 534 and 806 bytes ─────────────────────────────────────
const walletDisc = Buffer.from(idl.accounts.find((a) => a.name === "Wallet").discriminator);
const passkeys = [{ pubkey: p256("alice"), credential_id_hash: sha("credential alice") }];
const u64 = (n) => new BN(n).toArrayLike(Buffer, "le", 8);
const i64 = (n) => new BN(n).toTwos(64).toArrayLike(Buffer, "le", 8);
const vec = (items) => Buffer.concat([Buffer.from(new Uint32Array([items.length]).buffer), ...items]);
const pad = (b, n) => Buffer.concat([b, Buffer.alloc(n - b.length)]);
const passkeyBytes = passkeys.map((p) => coder.types.encode("Passkey", p));
const legacy = pad(Buffer.concat([walletDisc, alice.id, vec(passkeyBytes), u64(4), Buffer.from([alice.bump])]), 313);
const dayCounter = pad(
  Buffer.concat([walletDisc, alice.id, vec(passkeyBytes), u64(5), Buffer.from([alice.bump]), Buffer.from([2]), i64(20440), u64(1_000_000_000), u64(1), vec([Buffer.concat([usdc.toBuffer(), u64(100_000_000), u64(3)])])]),
  534,
);
const window = { entries: [0, 1, 2, 3].map(() => ({ at: new BN(0), amount: new BN(0) })) };
const current = pad(
  await coder.accounts.encode("Wallet", {
    id: alice.id,
    passkeys,
    nonce: new BN(6),
    bump: alice.bump,
    approval_threshold: 2,
    sol_daily_allowance: new BN(1_000_000_000),
    sol_window: window,
    allowances: [{ mint: usdc, amount: new BN(100_000_000), window }],
  }),
  806,
);
const accounts = {
  address: alice.pda.toBase58(),
  layouts: [
    { size: 313, base64: legacy.toString("base64"), expect: { layout: 313, nonce: "4", approvalThreshold: 1, solDailyAllowance: "0", allowances: [] } },
    { size: 534, base64: dayCounter.toString("base64"), expect: { layout: 534, nonce: "5", approvalThreshold: 2, solDailyAllowance: "1000000000", allowances: [{ mint: usdc.toBase58(), amount: "100000000" }] } },
    { size: 806, base64: current.toString("base64"), expect: { layout: 806, nonce: "6", approvalThreshold: 2, solDailyAllowance: "1000000000", allowances: [{ mint: usdc.toBase58(), amount: "100000000" }] } },
  ],
  id: alice.id.toString("hex"),
  passkeys: passkeys.map((p) => ({ pubkey: p.pubkey.toString("hex"), credential_id_hash: p.credential_id_hash.toString("hex") })),
};
for (const l of accounts.layouts) if (Buffer.from(l.base64, "base64").length !== l.size) throw new Error(`layout ${l.size}: built ${Buffer.from(l.base64, "base64").length} bytes`);

const header = {
  note: "SYNTHETIC fixtures: deterministic keys and signatures, never on any chain. Built by scripts/build-wallet-fixtures.mjs with Anchor's Borsh coder from the vendored IDL.",
  encoder: `@anchor-lang/core ${anchorPkg.version}`,
  idl: { source: idlEntry.source, commit: manifest.commit, sha256: idlEntry.sha256 },
  program: PROGRAM,
  eventAuthority: eventAuthority.toBase58(),
};
mkdirSync(new URL("../test/fixtures/wallet/", import.meta.url), { recursive: true });
writeFileSync(new URL("../test/fixtures/wallet/transactions.json", import.meta.url), `${JSON.stringify({ ...header, cases }, null, 1)}\n`);
writeFileSync(new URL("../test/fixtures/wallet/accounts.json", import.meta.url), `${JSON.stringify({ ...header, ...accounts }, null, 1)}\n`);
console.log(`${cases.length} transaction fixtures, 3 account layouts — ${header.encoder}, IDL ${idlEntry.sha256.slice(0, 12)}`);
