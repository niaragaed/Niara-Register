# Deploying R3 (Niara Wallet records and the Wallet page)

What ships:

- **Indexer:** a new Solana source, `wallet-solana-devnet`. It records every successful
  transaction of the Niara Wallet program `62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA`
  (devnet), one row per invocation, in `wallet_records`. It runs behind a program guard
  (README, "Niara Wallet records").
- **Site:** the `/wallet` page with filters and a transaction page per record, plus "Wallet"
  in the header, in EN and PT.

The field-to-source table is in [`wallet-records.md`](wallet-records.md). The CU are in
[`alchemy-usage.md`](alchemy-usage.md), G1.

- **One migration:** `supabase/migrations_019_wallet_records.sql`. It adds the table, its
  indexes and RLS (public read, writes by `service_role` only). The cursors reuse
  `registro_checkpoints` (`fonte = 'wallet-solana-devnet'`, `ultima_assinatura` from
  migration 017), so no other change is needed.
- **No new secret, and no required variable.** The source reads `SOLANA_RPC_URL`, which is
  already the Alchemy devnet endpoint of the Solana Register sources. Every `WALLET_*`
  variable has a default (README table).
- **Where it deploys from:** the same as R1b and R2. Railway project `niara-register`,
  service `Niara-Register`, root `/indexer`, branch `main`; the site is on Vercel
  (`register.niaraglobal.com`), from `main`. The R3 commits sit on `r1-cu-reduction` after
  R2 (7fff1a8), so merging that branch into `main` deploys R2 and R3 together. Do R2's steps
  (docs/deploy-r2.md) first, or in the same window, in its order.

## Order

1. Migration 019 (Supabase).
2. Indexer (Railway), with the merge.
3. Site (Vercel), from the same merge.

The site can safely go out before the indexer, because the page reads only
`wallet_records`. With no table it says "not available yet on this instance (its database
table has not been created)", and with the table but no rows it says that no record
matches. Neither looks like a real record. The indexer must not run before the migration:
it would log `migration 019 (wallet_records) not applied` on every write and retry each
tick without moving its cursor. Nothing is lost, but it costs CU on every attempt.

## 1. Apply migration 019

In the Supabase SQL editor of the Register's project (`niara-register-dev`), run
`supabase/migrations_019_wallet_records.sql`. It is idempotent.

Checks:

```sql
select tablename, rowsecurity from pg_tables where tablename = 'wallet_records';               -- true
select policyname, cmd from pg_policies where tablename = 'wallet_records';                    -- wallet_records_public_read, SELECT
select has_table_privilege('anon', 'wallet_records', 'insert');                                -- false
select conname from pg_constraint where conrelid = 'wallet_records'::regclass and contype = 'u'; -- wallet_records_tx_ix_unique
select count(*) from wallet_records;                                                           -- 0
```

The running code does not read the table, so this step is safe before the deploy.

*Rollback* (after rolling back step 2, so nothing writes to the table):

```sql
drop table if exists wallet_records;
delete from registro_checkpoints where fonte like 'wallet-%';
```

## 2. Deploy the indexer

Open a pull request from `r1-cu-reduction` to `main` and merge it. Railway builds
`/indexer` from `main`.

Optional variables, to set only if you want something other than the defaults:

| Variable | Default | When to change it |
|---|---|---|
| `WALLET_SOLANA_START_SLOT` | `0` (the program's whole history) | To skip old history. Reading it all once costs 40 CU per transaction, plus 40 per 1,000 signatures listed. |
| `WALLET_SOLANA_MAX_TX_PER_TICK` | `10` | A long backfill goes at 10 transactions per tick: about 28,800 a day at the 30 s busy poll, and 2,880 at the 5 min idle poll. |
| `WALLET_PROGRAM_CHECK_MS` | `600000` | The guard costs 10 CU per check. |
| `WALLET_SOLANA_DISABLED` | (unset) | `1` turns the source off. |

What the log should show after the switch (the holder replica):

```
[indexer] RPC — solana-assinaturas, solana-v2, pmes-solana, wallet-solana-devnet: SOLANA_RPC_URL = https://solana-devnet.g.alchemy.com/***
[wallet] solana-devnet: program 62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA — checkpoint (wallet-solana-devnet) slot -1, up to 10 transaction(s) per tick, program guard every 600s against the vendored binaries
[wallet] solana-devnet: program guard — deployed binary w7j-2026-12-16 (sha256 e74be95a…, slot …) is known — Wallet source running
[wallet] solana-devnet: N transaction(s), M record(s) saved — checkpoint slot …
```

`GET /health` then has `wallet[0].guard.status = "known"`, `paused: false`, and a
`checkpoint` that moves.

If the guard line instead says **`is not in the vendored list`**, the Wallet program was
upgraded after niara-wallet b132c8d. The Wallet source pauses: it lists nothing and its
cursor stays. Every other source runs. To resume it, vendor the new IDL and
`program-binaries.json` from niara-wallet (README, "Source of truth, vendored"), regenerate
the fixtures, run `npm test` and deploy. The source resumes from its cursor, so nothing is
skipped. **`could not be read`** means an RPC or account problem: the source retries on
each guard interval and resumes by itself.

*Rollback:*

- **Wallet source only:** set `WALLET_SOLANA_DISABLED=1` (Railway redeploys with it). The
  other sources are untouched and the rows stay.
- **Whole deploy:** in Railway → Deployments, redeploy the previous deployment, then revert
  the merge on `main` so the next push does not bring it back. That also reverts R2 (see
  docs/deploy-r2.md for its own rollback).

## 3. Deploy the site

Vercel builds `main` after the merge. `/wallet` and `/wallet/<network>/<signature>` are
server-rendered on request and read `wallet_records` with the public (anon) key, which RLS
limits to `select`. No new site variable is needed.

Checks:

- At 1024 px and wider the header is one line, "Wallet" after "Transferable Records", in EN
  and PT. Below 1024 px it is in the Menu.
- `/wallet` shows the TESTNET badge and the records newest first. The category, asset,
  date and address filters change the URL. A record links to its transaction page, which
  links to the Solana explorer (`?cluster=devnet`).
- Switching to PT changes the labels, the dates (`20/12/2026, 12:29`) and the amounts
  (`12,50 NTUSDC`).

*Rollback:* in Vercel → Deployments, promote the previous production deployment. The
indexer and the table do not depend on the site.

## 4. Check the data against the chain

```sql
select kind, categories, count(*) from wallet_records group by 1, 2 order by 3 desc;
select signature, ix_index, inner_index, kind, amount, symbol from wallet_records order by block_time desc limit 20;
select fonte, ultimo_bloco, ultima_assinatura from registro_checkpoints where fonte = 'wallet-solana-devnet';
```

Pick any recent signature and open it on the Solana explorer. The explorer's Wallet
instructions should match the rows by `ix_index`, with `inner_index` −1 for top-level
instructions. Failed transactions have no row, by design.

### Post-deploy check: the Wallet dry run

Once the indexer has caught up (the checkpoint is at the chain's tip), prove that the
whole table is what the chain produces. The script re-derives every record from slot 0
with the deployed code, read-only, and compares it with `wallet_records` read with the
**public** key (a service-role key in the environment makes it refuse to start):

```powershell
cd indexer
$env:SUPABASE_URL = "https://<project>.supabase.co"
$env:SUPABASE_READ_KEY = "<publishable key>"
$env:SOLANA_RPC_URL = "https://solana-devnet.g.alchemy.com/v2/<key>"
npx tsx scripts/wallet-dry-run.ts --max-cu=1000000 --report=wallet-dry-run.json
```

Expect exit 0 and `FORGED 0 · ALTERED 0 · MISSING 0`. Exit 1 lists the rows to look at;
3 means the program guard is not open (the deployed binary is not in the vendored list);
4 means `--max-cu` was reached before the history was complete. The run costs about 40 CU
per signature plus 20 for the guard, well under the daily cap; it takes no lease and
writes nothing. `index.ts --dry-run` is not this check: it runs one Wallet cycle only.
Details: [`../README.md`](../README.md#wallet-dry-run).

## CU impact

| | Per day |
|---|---|
| Idle (288 ticks × 40 + the guard's 1,440) | 12,960 |
| Busy bound (2,880 × 40 + 17,280 transactions × 40 + 1,440) | 807,840 |
| Solana busy day, all sources | 2,764,800 → 3,572,640 |
| Solana daily budget | 4,150,000 → 5,000,000 (the allocation / 5 cap; a busy day is 71% of it, under the 80% warning) |

The monthly allocation (25M) is unchanged. An idle month adds about 0.40M.
