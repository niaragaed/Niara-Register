-- Migration 017: last processed Solana signature per indexer source.
--
-- The Solana sources (solana-assinaturas, solana-v2, pmes-solana and
-- exchange-solana-devnet) list new transactions with getSignaturesForAddress.
-- With the last processed signature they pass `until`, so an idle poll returns
-- an empty page instead of the newest 1,000 signatures. The slot in
-- ultimo_bloco stays the cursor; this column only narrows the request.
--
-- Run ONCE in the Supabase SQL Editor of the Register's project
-- (niara-register-dev). Idempotent. The indexer works without it: until the
-- column exists it logs one line and polls without `until`, as before. EVM
-- sources leave the column null.

alter table registro_checkpoints add column if not exists ultima_assinatura text;

comment on column registro_checkpoints.ultima_assinatura is
  'Solana sources: base58 signature of the newest transaction already processed (getSignaturesForAddress until). Null for EVM sources.';
