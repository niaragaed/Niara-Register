-- Migration 019: Niara Wallet records.
--
-- Every successful transaction of the Niara Wallet program (wallet as a
-- service), one row per invocation of the program, written only by the
-- Register indexer (indexer/wallet-*.ts), which reads each chain directly
-- (Solana devnet today: program 62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA).
-- Everything in a row is on-chain data: the decoded instruction (arguments and
-- accounts) and the program's events. No contact, KYC, e-mail or device name
-- exists anywhere in this table. Field-by-field sources:
-- indexer/docs/wallet-records.md.
--
-- Run ONCE in the Supabase SQL Editor of the Register's project
-- (niara-register-dev), BEFORE deploying the indexer version with the Wallet
-- source. Idempotent. Cursors reuse registro_checkpoints
-- (fonte = 'wallet-<network>', ultima_assinatura from migration 017).
--
-- Rollback (removes the Wallet ledger; the indexer must not run the Wallet
-- source any more, WALLET_SOLANA_DISABLED=1 or the previous version):
--   drop table if exists wallet_records;
--   delete from registro_checkpoints where fonte like 'wallet-%';

create table if not exists wallet_records (
  id bigint generated always as identity primary key,
  -- Slug of the chain (solana-devnet; later base-sepolia, tempo-testnet, ...).
  -- No fixed list: a new chain is configuration in the indexer.
  network text not null check (network ~ '^[a-z0-9-]+$'),
  -- Solana: base58 signature. EVM (later): 0x-prefixed lowercase hash.
  signature text not null check (signature ~ '^([1-9A-HJ-NP-Za-km-z]{64,88}|0x[0-9a-f]{64})$'),
  -- Position of the top-level instruction in the message.
  ix_index integer not null check (ix_index >= 0),
  -- -1: the top-level instruction is the program's own; >= 0: a call into the
  -- program from another program, at this position of that instruction's inner list.
  inner_index integer not null default -1 check (inner_index >= -1),
  slot bigint,
  block_number bigint,
  block_time timestamptz not null,
  -- Every row of a testnet is marked: the page shows TESTNET on it.
  testnet boolean not null,
  program_id text not null,
  -- IDL instruction name (execute, agent_transfer, pay_charge, ...), or 'unknown'.
  instruction text not null,
  -- WalletAction variant of execute / execute_proposal (TransferToken, AddAgent, ...).
  action text,
  kind text not null,
  -- Subset of statement, charges, agent, account (empty: program configuration, undecoded).
  categories text[] not null default '{}'
    check (categories <@ array['statement', 'charges', 'agent', 'account']::text[]),
  -- The Niara wallet acted on (its PDA).
  wallet text,
  -- Paying and receiving sides of a money movement.
  from_address text,
  to_address text,
  -- The agent key that signed, proposed, created or revoked, or the agent configured.
  agent text,
  by_agent boolean not null default false,
  -- Mint (Solana) / token (EVM); null with an amount = the native coin (SOL).
  mint text,
  -- Integer in base units.
  amount numeric(78, 0) check (amount is null or amount >= 0),
  decimals smallint check (decimals is null or decimals between 0 and 36),
  -- From the mint itself (Token-2022 metadata or Metaplex metadata); null if it has none.
  symbol text,
  reference text,
  -- Kind-specific on-chain fields (limits, handle, threshold, charge, label hash, ...).
  details jsonb not null default '{}'::jsonb,
  -- The decoded instruction and events, as read (audit trail).
  args jsonb,
  accounts jsonb not null default '{}'::jsonb,
  events jsonb not null default '[]'::jsonb,
  indexed_at timestamptz not null default now(),
  constraint wallet_records_tx_ix_unique unique (network, signature, ix_index, inner_index),
  constraint wallet_records_slot_or_block check (slot is not null or block_number is not null)
);

create index if not exists wallet_records_time_idx on wallet_records (block_time desc, id desc);
create index if not exists wallet_records_network_time_idx on wallet_records (network, block_time desc, id desc);
create index if not exists wallet_records_categories_idx on wallet_records using gin (categories);
create index if not exists wallet_records_wallet_idx on wallet_records (wallet);
create index if not exists wallet_records_from_idx on wallet_records (from_address);
create index if not exists wallet_records_to_idx on wallet_records (to_address);
create index if not exists wallet_records_mint_idx on wallet_records (mint);
create index if not exists wallet_records_signature_idx on wallet_records (network, signature);
-- Agent renewals look up the agent's previous limits (indexer/wallet-db.ts).
create index if not exists wallet_records_agent_idx on wallet_records (network, wallet, agent, slot desc, id desc);
-- "Agent of @alias": payment keys registered and released (details.handle).
create index if not exists wallet_records_alias_idx on wallet_records (network, wallet, slot)
  where kind in ('alias_registered', 'alias_released');

-- Public, read-only mirror (same rules as migrations 013 and 016): anyone may
-- read, only the indexer (service role, which bypasses RLS) writes.
alter table wallet_records enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies where tablename = 'wallet_records' and policyname = 'wallet_records_public_read'
  ) then
    create policy wallet_records_public_read
      on wallet_records for select to anon, authenticated using (true);
  end if;
end $$;

revoke insert, update, delete, truncate on wallet_records from anon, authenticated;

-- Check after running:
--   select rowsecurity from pg_tables where tablename = 'wallet_records';   -- true
--   select count(*) from wallet_records;                                    -- 0 before the first deploy
