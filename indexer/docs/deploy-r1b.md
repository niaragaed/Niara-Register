# Deploying R1 + R1b (indexer CU reduction)

What ships: the R1 network profiles and chain loops, one active indexer (lease
`register-indexer`), the CU counter shared by every replica in Postgres
(migration 018), daily budgets derived from the 50M CU/month envelope, and
Alchemy-only RPC. Branch `r1-cu-reduction`, on top of `main` (eb407ff).

**Where it deploys from.** Railway project `niara-register`, service `Niara-Register`,
environment `production`: source `niaragaed/Niara-Register`, branch **`main`**, root
directory `/indexer`, watch pattern `/indexer/**`, 1 replica. The deployment live on
2026-12-20 is `51bf9dcf` (commit eb407ff, branch main). So **merging
`r1-cu-reduction` into `main` is the deploy** (step 4). Do steps 1–3 first.

Before step 1, write down the current value of every variable that step 1 or 2
changes (Railway → service → Variables). The rollbacks put those values back.

**Precondition: migration 016 is applied.** The lease functions come from it:
`exchange_indexer_try_lease` / `exchange_indexer_release_lease`. The Register loops
reuse them under the name `register-indexer`. Without them no replica ever takes the
lease, and the Register loops stand by forever (the HTTP API still runs). The
Exchange sources already need 016 and run in production today, so it should be
there. Check in the SQL editor of `niara-register-dev`:

```sql
select proname from pg_proc where proname in ('exchange_indexer_try_lease', 'exchange_indexer_release_lease');  -- 2 rows
```

---

## 1. Set the Alchemy variables on Railway

Each source refuses any URL that is not its network's Alchemy endpoint (`rpc-guard.ts`).
In Railway → `Niara-Register` → Variables, use the format `https://<slug>.g.alchemy.com/v2/<key>`:

| Variable | Value | Today on Railway |
|---|---|---|
| `ALCHEMY_API_KEY` | the key only (Sepolia v1 + `sepolia-v2`; the code builds `https://eth-sepolia.g.alchemy.com/v2/<key>`) | set |
| `BASE_SEPOLIA_RPC_URL` | `https://base-sepolia.g.alchemy.com/v2/<key>` | **missing: add** |
| `ROBINHOOD_RPC_URL` | `https://robinhood-testnet.g.alchemy.com/v2/<key>` | **missing: add** |
| `HYPEREVM_RPC_URL` | `https://hyperliquid-testnet.g.alchemy.com/v2/<key>` | set: check that the host is `hyperliquid-testnet.g.alchemy.com` |
| `TEMPO_RPC_URL` | `https://tempo-moderato.g.alchemy.com/v2/<key>` | **missing: add** |
| `SOLANA_RPC_URL` | `https://solana-devnet.g.alchemy.com/v2/<key>` | **missing: add** |
| `EXCHANGE_SOLANA_RPC_URL` | `https://solana-devnet.g.alchemy.com/v2/<key>` | set: check the host |
| `EXCHANGE_BASE_SEPOLIA_RPC_URL` | `https://base-sepolia.g.alchemy.com/v2/<key>` | set: check the host |
| `EXCHANGE_ROBINHOOD_RPC_URL` | `https://robinhood-testnet.g.alchemy.com/v2/<key>` | set: check the host |
| `EXCHANGE_TEMPO_RPC_URL` | `https://tempo-moderato.g.alchemy.com/v2/<key>` | set: check the host |
| `EXCHANGE_HYPEREVM_RPC_URL` | `https://hyperliquid-testnet.g.alchemy.com/v2/<key>` (the source stays off until `EXCHANGE_HYPEREVM_ENABLED=1`) | set: check the host |

Slugs: README "RPC variables", quoted from https://www.alchemy.com/docs/reference/node-supported-chains.
If the Alchemy app restricts networks, enable Base Sepolia, Robinhood Testnet, Hyperliquid
Testnet, Tempo Moderato, Ethereum Sepolia and Solana Devnet on it.

Optional, only to change the envelope (defaults in `cu-plan.ts`): `CU_MONTHLY_ENVELOPE`
(50000000), `CU_RESERVE_WALLET` (5000000), `CU_RESERVE_EXCHANGE_ENGINE` (15000000),
`CU_RESERVE_SAFETY` (5000000).

**Stage these changes; do not apply them on their own.** A variable change applied by
itself redeploys the *current* code (eb407ff). That code polls Base, Robinhood, Tempo and
the Solana Register loops the old way, so the new Alchemy URLs would move that heavier
polling onto the Alchemy budget. Apply the staged variables together with step 4. If they
were applied early by mistake, go to step 4 the same day, or roll back as below.

*Rollback:* delete the four added variables and put back the recorded values of any you
edited. On eb407ff, the sources without a variable fall back to their old public defaults.
On the new code, they log `rpc_missing` and do not start; the other sources run.

## 2. Remove stale overrides

These were set for the public RPCs or the old fixed ranges, and now override the network profile:

| Variable | Today on Railway | Action |
|---|---|---|
| `BLOCK_RANGE_CHUNK` | set | delete (Sepolia v1 + v2 range; the profile gives 10,000 with the adaptive range) |
| `HYPEREVM_BLOCK_RANGE_CHUNK` | not listed | delete if present |
| `HYPEREVM_GETLOGS_CONCURRENCY` | set | delete (built for the public HyperEVM RPC; the default is 1) |
| `EXCHANGE_ROBINHOOD_MAX_BLOCK_RANGE` | set | delete (the adaptive range adopts any cap Alchemy states) |
| `POLL_INTERVAL_MS` | set | delete unless that Sepolia interval is meant (the profile: 30 s, idle backoff to 300 s) |

Keep the deployment variables (`EXCHANGE_*_SETTLEMENT`, `_CASHBACK_DISTRIBUTOR`,
`_START_BLOCK`, `EXCHANGE_SOLANA_PROGRAM_ID`, `_START_SLOT`, `SUPABASE_*`, `PORT`).
Stage these changes with step 1.

*Rollback:* re-add each deleted variable with its recorded value. Each one shows up as a
`profile override:` line at startup again.

## 3. Apply migrations 017 and 018

In the Supabase SQL editor of the Register's project (`niara-register-dev`), in this order:

1. `supabase/migrations_017_checkpoint_last_signature.sql`: adds the
   `registro_checkpoints.ultima_assinatura` column, so the Solana sources poll with `until`.
   Idempotent.
2. `supabase/migrations_018_indexer_cu_usage.sql`: adds the `indexer_cu_usage` table and the
   `indexer_cu_add(date, jsonb)` function. That function is the CU counter shared by every
   replica: an atomic upsert-increment per (network, day, method). RLS is on, and only
   `service_role` may execute the function. Idempotent.

Checks, from the migration file:

```sql
select column_name from information_schema.columns where table_name = 'registro_checkpoints' and column_name = 'ultima_assinatura';  -- 1 row
select tablename, rowsecurity from pg_tables where tablename = 'indexer_cu_usage';  -- true
select has_function_privilege('anon', 'indexer_cu_add(date,jsonb)', 'execute');     -- false
select * from indexer_cu_add(current_date, '[]'::jsonb);                            -- no rows yet
```

Both are additive. The running eb407ff code ignores them, so this step is safe before the deploy.

*Rollback:* none needed for the old code. Only to remove them (after rolling back step 4, or
with the new code accepting the fallback):

```sql
drop function if exists indexer_cu_add(date, jsonb);
drop table if exists indexer_cu_usage;          -- new code: counts in memory per replica and logs "shared CU counter not reachable"
alter table registro_checkpoints drop column if exists ultima_assinatura;  -- new code: logs "migration 017 not applied", polls without until
```

## 4. Deploy

Open a pull request from `r1-cu-reduction` to `main` and merge it. Railway builds `/indexer`
from `main` and deploys it, together with the variables staged in steps 1–2 (apply them if
Railway asks).

On the switch, the old deployment receives SIGTERM, and the new code releases its lease on
shutdown. The new instance takes `register-indexer` at once, or within the lease TTL (90 s,
`EXCHANGE_LEASE_TTL_SECONDS`) if the old one dies without releasing it.

*Rollback:* in Railway → Deployments, redeploy `51bf9dcf` (eb407ff), then revert the merge on
`main` so the next push does not bring it back. Migrations 017/018 can stay. The old code runs
with the step-1 variables: Base, Robinhood, Tempo and the Solana Register loops then poll
Alchemy at the old rate. Remove those four variables too if the rollback is meant to last
(step 1 rollback).

## 5. Check

Railway → the new deployment → Logs, right after startup:

- **`[indexer] RPC —`**: one line per source, each `= https://<slug>.g.alchemy.com/***`. None may
  say `→ refused (…)` or `not set → not started`. There must be no line starting with
  `[indexer] rpc_` or `[exchange] rpc_` (`rpc_not_alchemy`, `rpc_wrong_network`, `rpc_no_key`,
  `rpc_missing`). Each such line names the variable and the host to fix, then needs a redeploy.
  The `exchange-hyperevm-testnet` row may say `not set` only if `EXCHANGE_HYPEREVM_RPC_URL` was
  removed on purpose.
- **`profile override:`**: none, or only the ones kept on purpose in step 2.
- **Profile and budget lines**:
  ```
  profile testnet — sepolia: poll 30 s, idle backoff up to 300 s, range 10000, confirmations 5, overlap 12, CU budget 850000/day
  profile testnet — base-sepolia: … CU budget 1700000/day        (also robinhood-testnet, hyperevm-testnet, tempo-testnet)
  profile testnet — solana-devnet: poll 30 s, idle backoff up to 300 s, commitment finalized, CU budget 4150000/day
  [budget] monthly envelope 50M − Wallet 5M − Exchange engine 15M − safety 5M = Register allocation 25M CU/month (…)
  ```
- **Lease**: `[indexer] lease register-indexer taken (<holder>)` on exactly one replica (with
  more replicas, the others log `held by another instance — standing by`).
- **Must not appear**: `[budget] shared CU counter not reachable (migration 018 …)` (018 is
  missing) and `registro_checkpoints.ultima_assinatura missing (migration 017 not applied)`.
  A `[budget] … pauses at 100%` warning on the first day means the shared count is high: check
  `/health`.

Then `GET https://<service domain>/health`:

```jsonc
{
  "ok": true,
  "profile": "testnet",
  "indexer": { "lease": "register-indexer", "holder": "…", "active": true },
  "budgets": {
    "source": "database",                 // "memory" = the shared counter cannot be read (018)
    "day": "YYYY-MM-DD",
    "month": { "allocation": 25000000, "used": …, "percent": …, "paused": false, … },
    "chains": [ { "network": "sepolia", "budget": 850000, "used": …, "pausedBy": null, … }, … ]
  },
  "reorgs": [ … ]
}
```

On the first idle day, about 222k CU in total (docs/alchemy-usage.md F1: Sepolia ~20k,
HyperEVM ~20k + Exchange, Base, Robinhood and Tempo ~43k each, Solana ~52k). Compare
`budgets.chains[].used` with the Alchemy dashboard the next day. Both count the same calls;
small differences come from the head reader of `GET /v1/networks`.

*Rollback:* a failed check is fixed by its own step (a variable: step 1 or 2; a migration:
step 3). A broken deploy: step 4's rollback.
