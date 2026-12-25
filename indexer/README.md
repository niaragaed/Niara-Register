# Niara Register: Indexer

A long-running worker that reads real on-chain events from every network Niara Register supports and writes them to the Register's Postgres database (Supabase). It is **not a source of truth**. It only mirrors what has already happened on-chain.

## What it indexes

Each source has its own checkpoint in `registro_checkpoints`:

| Source | Network | What |
|---|---|---|
| **`pmes`** | Ethereum Sepolia | Events of the Niara SMEs `OfertaCaptacao` contracts listed in `registro_ofertas` (see `niara-contracts-PMEs/src/captacao/OfertaCaptacao.sol`): `Aporte` (investment), `OfertaEncerrada` (offering closed), `OfertaCancelada` (cancelled), `CotasResgatadas` (shares redeemed), `RecursosLiberados` (funds released), `Reembolso` (refund). |
| **`orquestrador`** | Ethereum Sepolia | `OfertaCompletaCriada` from the `OfertaOrquestrador` (self-service offering creation, `src/orquestracao/OfertaOrquestrador.sol`). Each new offering is saved to `registro_ofertas` with the next number (12, 13… in creation order), becomes an "Offering created" row in the ledger and joins the `pmes` batch. Its earlier events are fetched by a backfill, which stores its progress in the same table and resumes if the process stops. |
| **`assinaturas`** | Ethereum Sepolia | `DocumentoRegistrado` (document registered) from `RegistroAssinaturas`. |
| **`base-sepolia-assinaturas`**, **`robinhood-testnet-assinaturas`**, **`hyperevm-testnet-assinaturas`**, **`tempo-testnet-assinaturas`** | Base Sepolia, Robinhood Chain Testnet, HyperEVM Testnet, Tempo Testnet | `DocumentoRegistrado` from the same `RegistroAssinaturas`, deployed at the same address. See [Additional EVM networks](#additional-evm-networks-evm-signaturests). |
| **`solana-assinaturas`** | Solana devnet | `DocumentoRegistrado` from the `niara-register-solana` program (`9RPHqLou…`). See [Solana sources](#solana-sources-solanats-and-pmes-solanats). |
| **`pmes-solana`** | Solana devnet | Offering and investment events from the `niara-pmes-solana` program (`FKefGFhU…`), written to the same SMEs ledger as Sepolia. See [Solana sources](#solana-sources-solanats-and-pmes-solanats). |
| **`wallet-solana-devnet`** | Solana devnet | Every successful transaction of the Niara Wallet program (`62hYjowY…`), one row per invocation in `wallet_records` (migration 019). See [Niara Wallet records](#niara-wallet-records-wallet-ts). |

The list of Sepolia offerings comes from the database (`registro_ofertas`, migration 004), not from an environment variable. The 11 legacy offerings are added by the migration's seed, and the orchestrator's offerings are added by the indexer itself. `OFERTAS_ONCHAIN` is no longer read.

Each event becomes a row in `registro_transacoes` (SMEs ledger) or `registro_assinaturas` (document ledger). Writes are idempotent per `(tx_hash, log_index)`, or per `(network, hash_sha256)` for documents, so the worker can stop and restart without duplicating or losing anything.

### RPC usage: one loop per chain (`chain-loop.ts`, `chain-rpc.ts`)

Every Register source on a chain runs in the same tick, on the chain's [network profile](#network-profiles-profilests) schedule: on Sepolia the v1 batch and `sepolia-v2`; on each other EVM network `<network>-assinaturas` and `<network>-v2`; on Solana `solana`, `solana-v2`, `pmes-solana` and `wallet-solana-devnet`. On an EVM chain a tick reads the head **once** (`eth_blockNumber`) and sends **one** `eth_getLogs` over every source's addresses and the union of their next ranges; each source then runs its own cycle, served from that response, and saves its own checkpoint. When the sources' ranges do not fit in one request (one source far behind), each catches up with its own calls until they line up again. A source that throws is logged and skipped for that tick; it never stops the others. The Exchange settlement sources keep their own loops (single-instance lease, `finalized` head), on the same profile schedule.

Inside the v1 batch, the three Sepolia sources are normally at the same block and move together. Events are split by address, and the three checkpoints are saved together.

A source that is behind (the orchestrator's initial scan, or a backfill) is caught up in separate calls, **after** each cycle's normal batch: at most `CHUNKS_ATRASO_POR_CICLO` calls, spaced by `ATRASO_INTERVALO_MS`. An error during catch-up does not affect the normal batch. New events keep coming in every cycle, and catch-up resumes from the saved point on the next cycle.

Rate limits (HTTP 429 / "compute units per second"): ethers' silent retry is turned off. Every RPC call goes through `rate-limit.ts`, which waits 1 s, 2 s, 4 s… (capped at 30 s, up to 6 attempts) and logs one line per wait. Once the attempts run out, only that part of the cycle is aborted.

## Network profiles (`profiles.ts`)

`NETWORK_PROFILE` (`testnet`, the default, or `mainnet`) sets, per chain family, the poll interval, the idle backoff, the `eth_getLogs` range ceiling and the confirmations of every Register and Exchange loop on that chain. Schedule: a tick that ends behind the head runs the next one at once; a tick that found events resets the interval to the base; each tick with no events doubles it, up to the idle ceiling; an error keeps the current interval.

| Profile | Family | Poll | Idle backoff up to | Range | Confirmations | Overlap |
|---|---|---|---|---|---|---|
| `testnet` | ethereum, base, robinhood, hyperevm, tempo | 30 s | 5 min | 10,000 | 5, 5, 20, 2, 2 | 12, 30, 240, 60, 120 |
| `testnet` | solana | 30 s | 5 min | — | commitment `finalized` | — |
| `mainnet` (not enabled anywhere) | ethereum | 12 s | 24 s | 10,000 | 3 | 12 |
| `mainnet` | base, robinhood, hyperevm, tempo, solana | 4 s | 8 s | 10,000 | 10, 40, 2, 2, `finalized` | 30, 240, 60, 120, — |

**No missed and no duplicated events.** Each EVM chain keeps its profile's confirmations behind the head. Every `eth_getLogs` also re-reads the overlap (about a minute of blocks) below its start, in the same call: a log that a lagging node left out of an earlier response is read and written then, and logs already delivered are not handed back. Logs seen in those blocks are remembered with their block hash, so a later read that puts one in another block is a reorg below the cursor: `[indexer] <network>: REORG below the cursor at block N … (transactions)`, also counted per chain. A remembered log that is simply absent is logged as "not returned again". Rows are never deleted automatically: every write is insert-or-ignore on a stable key (`(rede, hash_sha256)`, `(tx_hash, log_index)`, `(rede, hash_registro, versao_contrato, assinante_endereco)`, `(rede, tx_hash, log_index)`), so a re-read never duplicates. A reorg that re-includes a transaction with another log index would add a second row to the SMEs ledger or the transferable-record events. The confirmation depth makes that unlikely, and the alert names the transaction to check.

Cost projection and the reasoning behind the values: [`docs/alchemy-usage.md`](docs/alchemy-usage.md). Overrides, highest first: a source's own existing variable (`POLL_INTERVAL_MS`, `BLOCK_RANGE_CHUNK`, `<PREFIX>_POLL_INTERVAL_MS`, `<PREFIX>_BLOCK_RANGE_CHUNK`, `<PREFIX>_CONFIRMACOES`, `SOLANA_POLL_INTERVAL_MS`, `EXCHANGE_…_POLL_INTERVAL_MS`, `EXCHANGE_…_MAX_BLOCK_RANGE`), then `PROFILE_<FAMILY>_POLL_MS`, `PROFILE_<FAMILY>_IDLE_MAX_MS`, `PROFILE_<FAMILY>_MAX_BLOCK_RANGE`, `PROFILE_<FAMILY>_CONFIRMATIONS`, `PROFILE_<FAMILY>_OVERLAP_BLOCKS`, `PROFILE_<FAMILY>_DAILY_CU_BUDGET` (family in capitals: `ETHEREUM`, `BASE`, `ROBINHOOD`, `HYPEREVM`, `TEMPO`, `SOLANA`). Startup prints one `[indexer] profile …` line per network and one `profile override: …` line for every override that is set: **unset a stale one** (e.g. `HYPEREVM_BLOCK_RANGE_CHUNK=10`, `BLOCK_RANGE_CHUNK=10`) or it keeps the old cost.

**Projection and push.** Before → after → mainnet CU per day, and WebSockets and webhooks compared with polling: [`docs/alchemy-usage.md`](docs/alchemy-usage.md), F1 and F3. Recommendation: keep polling on testnet; with the `mainnet` profile, add one WebSocket log subscription per chain as a **trigger only** (a notification schedules the chain's normal tick once the block is confirmed), with the adaptive poll kept as the gap filler.

### One active indexer (`lease.ts`)

Exactly one replica polls. At startup every replica tries to take the `register-indexer` row of `exchange_indexer_lease` (migration 016, the same function as the Exchange lease, TTL `EXCHANGE_LEASE_TTL_SECONDS`, default 90 s) and renews it every TTL/3. Only the holder runs the Register chain loops. Every chain loop checks the lease before each tick, and the other replicas serve the HTTP API only and keep retrying: `[indexer] lease register-indexer held by another instance — standing by`. A holder that cannot renew stops polling at 2/3 of the TTL, before the row can expire. On SIGTERM the holder frees the row (`shutdown.ts`), so the next deployment takes over on its next attempt, at most TTL/3 later. This needs Node to be the container's main process and a drain time on Railway (see [Continuous operation](#continuous-operation-production)). A holder that dies without freeing it is replaced after the TTL. Each time a replica takes the lease, its sources re-read their cursors from the database before the first tick, because the previous holder moved them. The Exchange loops now do the same. `GET /health` shows `indexer: { lease, holder, active }` for the replica that answers.

### Daily CU budget per chain (`cu-budget.ts`)

Every JSON-RPC request is charged **before it is sent**, at Alchemy's price for its method (`eth_getLogs` 60, `eth_getBlockByNumber` 20, `eth_blockNumber` 10, `eth_call` 26, `getSignaturesForAddress` 40, `getTransaction` 40, `getSlot` 20, `getAccountInfo` 10; a method missing from the table counts 26, with one warning). One meter per chain, shared by every source on it in the process (Register, Exchange settlements, the API's head reader). At 80% of the day's budget: `[budget] <network>: N of B CU spent today (80%)`. At 100%: `[budget] <network>: daily CU budget reached … polling paused until <next UTC midnight>`; that chain's loops stop ticking and any request still issued fails without reaching the network. **Other chains keep polling.** At 00:00 UTC: `[budget] <network>: new UTC day …, polling resumed`.

**Budgets come from the team's monthly envelope** (`cu-plan.ts`, arithmetic in [`docs/alchemy-usage.md`](docs/alchemy-usage.md), G). The Alchemy plan gives 50M CU per month to the whole team. Reserves for the Niara Wallet (5M), the Exchange engine (15M) and a safety margin (5M) leave the Register a **monthly allocation of 25M CU**, across every chain and replica. This is the guard that keeps the team inside the plan: `[budget] Register: … of the monthly allocation spent (80%)` at 80%, and at 100% every Register chain pauses until the 1st of the next UTC month (the last resort). A warning also fires once a day when the month runs more than 1.5× ahead of its pro-rata line. Each chain's **daily budget** is `min(1.5 × its busy-day projection, allocation / 5)`. A busy day is an event every 5 s on every source with polling at the 30 s base, and it reaches about two thirds of the budget, so it neither warns nor pauses:

| Chain (testnet) | Busy day | Daily budget |
|---|---|---|
| Sepolia | 547,200 CU | 850,000 |
| Base Sepolia, Robinhood, HyperEVM, Tempo (Register + Exchange) | 1,123,200 CU | 1,700,000 |
| Solana devnet (Register + Exchange + Wallet records) | 3,572,640 CU | 5,000,000 (the allocation / 5 cap; the busy day is 71% of it) |

On the `mainnet` profile (4 s polling) every daily budget hits the allocation / 5 cap (5M; Ethereum 1.3M). Polling mainnet would spend the monthly allocation in a few days: it needs the WebSocket trigger (F3) or a larger plan. Envelope variables: `CU_MONTHLY_ENVELOPE` (50,000,000), `CU_RESERVE_WALLET` (5,000,000), `CU_RESERVE_EXCHANGE_ENGINE` (15,000,000), `CU_RESERVE_SAFETY` (5,000,000); startup prints the arithmetic (`[budget] monthly envelope …`). Override a chain's daily budget with `PROFILE_<FAMILY>_DAILY_CU_BUDGET` (`0` turns the guard off; the CU are still counted). **The count is shared and persisted** (migration 018): every replica adds its charges to `indexer_cu_usage`, one row per (chain, UTC day, method), every 10 s, once at startup (which reads today's count before the first request) and at shutdown, through `indexer_cu_add`, which increments atomically and returns every chain's day and month totals. Each meter compares the shared total plus its own unsent charges with the budget, so a restart or another replica continues the same day's count. Without the migration or the database, the replica logs `[budget] shared CU counter not reachable (…)` once, keeps counting in memory and retries; the charges are sent once the table answers. `GET /health` reads the table (below).

## Additional EVM networks (`evm-signatures.ts`)

The same `RegistroAssinaturas` (`0x5627…d93a`) on **Base Sepolia**, **Robinhood Chain Testnet** (chain ID 46630), **HyperEVM Testnet** (chain ID 998) and **Tempo Testnet** (chain ID 42431). Each network has its own provider (without ethers' silent retry), its own checkpoint (`<network>-assinaturas`) and its own loop, running in parallel with Sepolia and Solana. Each cycle goes from the checkpoint up to `head − confirmations`, in chunks, up to 20 chunks, saving the checkpoint after each chunk. The date comes from the event's own `timestamp` field.

| Network | RPC (Alchemy only, required) | Chunk | Confirmations | Migration |
|---|---|---|---|---|
| `base-sepolia` | `BASE_SEPOLIA_RPC_URL` = `https://base-sepolia.g.alchemy.com/v2/<key>` | profile (10,000) | profile (5) | 006 |
| `robinhood-testnet` | `ROBINHOOD_RPC_URL` = `https://robinhood-testnet.g.alchemy.com/v2/<key>` | profile (10,000) | profile (20; ~250 ms blocks) | 007 |
| `hyperevm-testnet` | `HYPEREVM_RPC_URL` = `https://hyperliquid-testnet.g.alchemy.com/v2/<key>` | profile (10,000) | profile (2) | 008 |
| `tempo-testnet` | `TEMPO_RPC_URL` = `https://tempo-moderato.g.alchemy.com/v2/<key>` (~0.5 s blocks, deterministic finality) | profile (10,000) | profile (2) | 009 |

Chunk and confirmations come from the [network profile](#network-profiles-profilests). There is no public default: a network whose variable is unset or not its Alchemy endpoint does not start (see [RPC variables](#rpc-variables)); the others run. The adaptive range adopts any lower cap the provider states in its refusal.

Run a network's migration **before** deploying the indexer with that network.

**Provider refusals and timeouts.** `eth_getLogs` goes through `chunking.ts`: `BLOCK_RANGE_CHUNK` (per network) is the ceiling of an adaptive range. When the provider refuses a range (block-range cap, too many results, response size, HTTP 413) or times out (`-32000 execution aborted (timeout = 5s)`, HTTP 504, client abort), the range is halved and retried, with a wait after each timeout (`BACKOFF_BASE_MS`, doubling, capped by `BACKOFF_TETO_MS`), down to `MIN_BLOCK_RANGE_CHUNK` (default 1; per network `<PREFIX>_MIN_BLOCK_RANGE_CHUNK`, for the v2 source `<PREFIX>_V2_MIN_BLOCK_RANGE_CHUNK`); after 10 successes in a row it doubles again. After a timeout, the halved range is also a ceiling for the next 500 successful ranges, so the range does not grow straight back into the size that timed out (on the public HyperEVM RPC each timeout costs 5–7 s plus the wait). This also applies to the v2 sources (`hyperevm-testnet-v2` and the others). A 429 is not a range problem and keeps going through the rate-limit backoff.

**Parallel ranges.** `<PREFIX>_GETLOGS_CONCURRENCY` (default 1 = one at a time, for every network) runs that many ranges at once for the v1 and v2 sources of a network (`parallel-scan.ts`). It was built for the public HyperEVM RPC, which answers one 10-block `eth_getLogs` in ~4.7 s while the chain makes ~1 block/s; on Alchemy, with 10,000-block ranges, one at a time is enough. The checkpoint only moves over a contiguous prefix of completed ranges, one save per range; a failed range ends the prefix and is planned again. A 429 or a timeout halves the concurrency (and, for a timeout, the range), and it grows back by one after 3 clean rounds. Every cycle that has not reached the head logs `blocks/s, N blocks behind, ETA`.

Per-network variables, prefixed with `BASE_`, `ROBINHOOD_`, `HYPEREVM_` or `TEMPO_`: `REGISTRO_ASSINATURAS_ENDERECO`, `START_BLOCK`, `BLOCK_RANGE_CHUNK`, `MIN_BLOCK_RANGE_CHUNK`, `PEDACOS_POR_CICLO`, `INTERVALO_PEDACOS_MS`, `CONFIRMACOES`, `POLL_INTERVAL_MS`, `GETLOGS_CONCURRENCY`, `DESATIVADO=1`. RPC: `BASE_SEPOLIA_RPC_URL` / `ROBINHOOD_RPC_URL` / `HYPEREVM_RPC_URL` / `TEMPO_RPC_URL`.

## Solana sources (`solana.ts` and `pmes-solana.ts`)

The Solana sources share the Solana chain loop, in parallel with the EVM chains, one after the other in each tick. An error in one source never stops the others or another chain, and an error on Solana never brings the process down. Each tick, per source:

1. `getSignaturesForAddress(program)` (commitment `finalized`, pages of 1,000) with `until` = the newest signature already processed (`solana-cursor.ts`), so an idle poll returns an empty page; the checkpoint slot stays the stop condition. The signature is stored in `registro_checkpoints.ultima_assinatura` (`supabase/migrations_017_checkpoint_last_signature.sql`); until that migration runs, the sources log one line and poll without `until`, as before.
2. For each successful transaction, it extracts the program's events from the logs, **only** when the `Program data:` line was emitted inside our own program's frame (tracked through the `invoke` stack). Another program cannot forge a ledger row by citing our address.
3. **Documents (`solana-assinaturas`):** it checks the event against the PDA account `["assinatura", hash]` and writes what is **in the account** to `registro_assinaturas`, with `rede = 'solana-devnet'`, the `slot`, `bloco = null` and the hash as `0x…` (the same format as Sepolia).
   **SMEs (`pmes-solana`):** it decodes the offering events (`OfertaCriada`, `Aporte`, `OfertaEncerrada`, `OfertaCancelada`, `CotasResgatadas`, `RecursosLiberados`, `Reembolso`) and writes them to the same SMEs ledger (`registro_transacoes`, source `pmes`, `rede = 'solana-devnet'`). Offerings go to `registro_ofertas`, numbered separately per network. Amounts use the same format as Sepolia: MockBRL with 6 decimals, whole shares, base58 addresses.
4. It saves the checkpoint as the highest processed slot.

Documents are idempotent per `(rede, hash_sha256)`, which requires `supabase/migrations_005_signatures_multichain.sql`. SMEs on Solana require `supabase/migrations_010_pmes_solana.sql`. **Deploy order:** run the migration in Supabase **before** deploying the indexer with that source. The Sepolia upsert also uses `rede,hash_sha256` since migration 005.

| Variable | Default | |
|---|---|---|
| `SOLANA_RPC_URL` | (required) | `https://solana-devnet.g.alchemy.com/v2/<key>`. Alchemy only: unset or another host → the four Solana Register sources (`solana-assinaturas`, `solana-v2`, `pmes-solana`, `wallet-solana-devnet`) do not start. |
| `SOLANA_PROGRAM_ID` | `9RPHqLouFjoUbPdcmA1GyHMeDoWvjZMuCyYFPBWLmTcR` | Register program |
| `SOLANA_START_SLOT` | `509235000` | Deploy slot; starting point when there is no checkpoint |
| `SOLANA_POLL_INTERVAL_MS` | profile (`30000`) | Base interval; idle backoff from the profile |
| `SOLANA_DESATIVADO` | (unset) | `1` turns off only the document source |
| `SOLANA_V2_START_SLOT` | `514107228` | Slot of the devnet upgrade that added `register_v2`; starting point of the v2 source when there is no checkpoint |
| `SOLANA_V2_DESATIVADO` | (unset) | `1` turns off only the v2 source (records + transferable records) |
| `<PREFIX>_V3_REGISTRY` | (unset) | `SignatureRegistryV3` address on that EVM network (`SEPOLIA`, `BASE`, `ROBINHOOD`, `HYPEREVM`, `TEMPO`). Scanned by the same `<network>-v2` loop. Set it before the first v3 registration; otherwise lower that source's checkpoint to the v3 deploy block once. Solana v3 events (`DocumentRegisteredV3`) need no variable. v3 rows have `versao_contrato = 3` and `hash_relatorio_orb`: run `supabase/migrations_014_v3_commit_reveal_orb.sql` and `015` first (v3 rows are one per hash and signer). |
| `<PREFIX>_V2_RETIRED_AT` | (unset) | Unix time of the v3 deploy block on that EVM network (same value as `V2_RETIRED_AT` in the site). v2 rows after it get `apos_aposentadoria_v2 = true` (possible mempool copies; not counted). |
| `PMES_SOLANA_PROGRAM_ID` | `FKefGFhUmgXBM1xCtSFBWpoNnp3wuPJs6Yddpsp67J2y` | Niara SMEs program |
| `PMES_SOLANA_START_SLOT` | `0` | With no checkpoint, reads the program's whole history (it has few transactions) |
| `PMES_SOLANA_POLL_INTERVAL_MS` | profile (`30000`) | |
| `PMES_SOLANA_DESATIVADO` | (unset) | `1` turns off only the SMEs source |

## Niara Wallet records (`wallet-*.ts`)

Every successful on-chain transaction of the Niara Wallet (wallet as a service): money in and out, charges, what agents did and how wallets are set up. The Wallet page of the Register (`/wallet`) reads it. What a record holds, field by field with its on-chain source, and how each instruction maps to a kind and to the Statement / Charges / Agent / Account categories: [`docs/wallet-records.md`](docs/wallet-records.md). Deploy steps and rollback: [`docs/deploy-r3.md`](docs/deploy-r3.md).

- **Source of truth, vendored.** `vendor/niara-wallet/` holds the IDL (`client/idl/niara_wallet.json`) and the list of deployed binaries (`app/src/lib/program-binaries.json`) from niara-wallet `main` b132c8d, with `SOURCE.json` (commit, program, network, and each file's sha256 and git blob id). The files are read only through `wallet-idl.ts`, which refuses one whose sha256 differs from the manifest. To update: copy the files with `git show <commit>:<path>` from niara-wallet, update `SOURCE.json`, regenerate the fixtures (`node scripts/build-wallet-fixtures.mjs <path to niara-wallet>`, which uses Anchor's own Borsh coder from that checkout), and run `npm test`.
- **Scan** (`wallet-solana.ts`), in the Solana chain loop (lease, meter, budgets): `getSignaturesForAddress(program)` at `finalized` with `until` = the newest processed signature, oldest first, at most `WALLET_SOLANA_MAX_TX_PER_TICK` `getTransaction` a tick (a slot is always finished), the rest of the listed backlog kept in memory. **Failed transactions are not recorded**: they moved no money and changed no state, and are skipped without a `getTransaction`.
- **Decoding** (`wallet-idl.ts`, `wallet-decode.ts`): instructions and their accounts with the IDL; events both from `emit!` ("Program data:" lines, read only inside the program's own log frames) and `emit_cpi!` (the program's self-call signed by its `__event_authority` PDA), so another program cannot forge one. A CPI into the program from another program is an invocation too. An instruction the IDL does not know is still recorded, as `unknown_instruction`.
- **Rows** (`wallet-classify.ts`, `wallet-db.ts`): one per invocation, insert-or-ignore on `(network, signature, ix_index, inner_index)` (`inner_index` −1 for a top-level instruction), so a re-scan, a restart or a second replica never writes twice. Only on-chain data: no contact, KYC, e-mail or device name exists on-chain, and none is read. Devnet rows are `testnet = true`.
- **Program guard** (`wallet-guard.ts`): at start (each time the lease is taken) the deployed binary is hashed (ProgramData after its 45-byte header, trailing zeros trimmed) and compared with the vendored list; then every `WALLET_PROGRAM_CHECK_MS` the 45-byte header is read again and a changed slot or authority triggers a new hash. An unknown or unreadable program pauses **this source only**, with one log line (`[wallet] solana-devnet: program guard — …`) and `/health` `wallet[].guard`; its cursor stays, so it resumes where it stopped once the binary is known again (vendor the new IDL and binary list, then redeploy).
- **More chains** (`wallet-config.ts`): one entry of `WALLET_DEPLOYMENTS` per chain the Wallet is deployed on (EVM Base, then Robinhood Chain and HyperEVM at the same address, then Tempo), plus a decoder for a new family. The table, the page and the categories already carry the network.

| Variable | Default | |
|---|---|---|
| `WALLET_SOLANA_DISABLED` | (unset) | `1` turns the source off. |
| `WALLET_SOLANA_START_SLOT` | `0` | First slot read when there is no checkpoint (0: the whole history). |
| `WALLET_SOLANA_SIGNATURE_LIMIT` | `1000` | Page size of `getSignaturesForAddress`, 1–1000. |
| `WALLET_SOLANA_MAX_TX_PER_TICK` | `10` | `getTransaction` calls per tick, at most. |
| `WALLET_SOLANA_POLL_INTERVAL_MS` | the profile's | Base poll. |
| `WALLET_PROGRAM_CHECK_MS` | `600000` | Program guard interval, at least 60000. |

RPC: `SOLANA_RPC_URL` (Alchemy, as the other Solana Register sources). CU: 40 per tick, 40 per transaction, 10–20 per new mint, the guard 1,440 a day; about 13k CU a day idle ([`docs/alchemy-usage.md`](docs/alchemy-usage.md), G1).

## Exchange settlements (`exchange-*.ts`)

The Global Registry (`/global-registry` in the site) is an independent on-chain record of Niara Exchange settlements. Every row is read **directly from each network** by this indexer; nothing comes from the Exchange's database (`niara-exchange-dev`) or its order service API.

Sources (read-only; never edit those repositories):

| Network (slug) | What is read | Where the address and start point come from |
|---|---|---|
| `solana-devnet` | `Settled` event of the `niara_exchange` program, emitted with `emit_cpi!` (an inner instruction of the program to itself, signed by its `__event_authority` PDA) | niara-exchange-solana: `declare_id!` in `programs/niara_exchange/src/lib.rs`; deploy slot in `docs/devnet-deploy.md` |
| `base-sepolia`, `robinhood-testnet`, `tempo-testnet` | `Settled` from every `NiaraSettlement` of the network, the retired one and its redeploy (matchId is `bytes16`, not indexed), and the `FeeRecorded` that `CashbackDistributor.recordFee` emits in the same transaction (the cashback; `Settled` has no cashback field) | niara-contracts: `broadcast/Deploy.s.sol/<chainId>/run-latest.json` (first deployment) and `broadcast/RedeploySettlement.s.sol/<chainId>/run-latest.json` (redeploy), CREATE receipts; the README "v1 deployments" section |
| `hyperevm-testnet` | same as the other EVM networks | **not deployed** (niara-contracts has only a dry run for chain 998): in the config, off until `EXCHANGE_HYPEREVM_ENABLED=1` |

Values at the time of writing (2026-11-25), to copy into the Railway variables:

| Variable | Value | Source |
|---|---|---|
| `EXCHANGE_SOLANA_PROGRAM_ID` | `B311xH3PcEx86gdRbuinrGrh1r9G2qzjDCji8uc6eD9v` | niara-exchange-solana `ed7d32c`, `lib.rs` and `Anchor.toml` |
| `EXCHANGE_SOLANA_START_SLOT` | `521888257` | deploy transaction slot, `docs/devnet-deploy.md` |
| `EXCHANGE_BASE_SEPOLIA_SETTLEMENT` / `_CASHBACK_DISTRIBUTOR` | `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F` / `0x4b10fF1a44Aca4118F75b1f326cC2EE46b73ADD4` | niara-contracts `ffbfa68`, `broadcast/Deploy.s.sol/84532/run-latest.json` |
| `EXCHANGE_BASE_SEPOLIA_START_BLOCK` | `59342270` | NiaraSettlement CREATE receipt (84532) |
| `EXCHANGE_ROBINHOOD_SETTLEMENT` / `_CASHBACK_DISTRIBUTOR` | same two addresses | `broadcast/Deploy.s.sol/46630/run-latest.json` |
| `EXCHANGE_ROBINHOOD_START_BLOCK` | `153889914` | NiaraSettlement CREATE receipt (46630) |
| `EXCHANGE_TEMPO_SETTLEMENT` / `_CASHBACK_DISTRIBUTOR` | same two addresses | `broadcast/Deploy.s.sol/42431/run-latest.json` |
| `EXCHANGE_TEMPO_START_BLOCK` | `44456032` | NiaraSettlement CREATE receipt (42431) |

After the NiaraSettlement redeploy (phase 1 on 2026-12-19), each EVM network also gets `EXCHANGE_<P>_SETTLEMENTS`, the retired contract and the new one. The exact values, their evidence (`broadcast/RedeploySettlement.s.sol/<chainId>/run-latest.json`) and the order relative to the Exchange's phase 2 are in [docs/deploy-r2.md](docs/deploy-r2.md):

| Variable | Value |
|---|---|
| `EXCHANGE_BASE_SEPOLIA_SETTLEMENTS` | `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F:59342270,0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE:73630354` |
| `EXCHANGE_ROBINHOOD_SETTLEMENTS` | `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F:153889914,0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE:166711699` |
| `EXCHANGE_TEMPO_SETTLEMENTS` | `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F:44456032,0x1cdc41ce1b19cB2dabD07d1e413AC5736782c33F:49799524` |

Required per network (a network with any of them missing is logged as "not configured" and skipped; nothing is guessed):

- Solana: `EXCHANGE_SOLANA_RPC_URL`, `EXCHANGE_SOLANA_PROGRAM_ID`, `EXCHANGE_SOLANA_START_SLOT`.
- EVM, with the prefixes `EXCHANGE_BASE_SEPOLIA_`, `EXCHANGE_ROBINHOOD_`, `EXCHANGE_TEMPO_`, `EXCHANGE_HYPEREVM_`: `RPC_URL`, `CASHBACK_DISTRIBUTOR`, and either `SETTLEMENTS` or (until it is set) `SETTLEMENT` + `START_BLOCK`.

**Several settlement contracts per network (`EXCHANGE_<P>_SETTLEMENTS`).** The Exchange redeployed `NiaraSettlement` (on-chain deadline; the `Settled` event is unchanged). Old trades stay on the retired address and new ones come from the new address, so each EVM network lists every settlement contract with the blocks it is read in:

```
EXCHANGE_<P>_SETTLEMENTS=<address>:<startBlock>[:<endBlock>],<address>:<startBlock>[:<endBlock>],...
```

- `startBlock`: the contract's CREATE receipt block. Nothing is read from that address below it.
- `endBlock` (optional, inclusive): the last block read from a retired contract. Leave it out to keep reading the address; a retired contract emits nothing once its role is revoked, and it costs no extra CU (see below).
- Commas between entries, colons inside one, spaces ignored, any hex case, each address at most once. A malformed list makes the network "not configured" (`missing EXCHANGE_<P>_SETTLEMENTS (malformed: entry 2: ...)`); the other networks keep running.
- **Fallback:** while `SETTLEMENTS` is unset, `SETTLEMENT` + `START_BLOCK` work as before (one open-ended contract). Once `SETTLEMENTS` is set it wins, and those two are no longer required. **Keep `SETTLEMENT` set anyway**: it names the one address the pre-R2 network cursor covered (next point).

How the scan uses it:

- **One `eth_getLogs` per range** whatever the number of contracts: `address` is the array of every contract that still needs blocks of that range, plus the distributor. An `eth_getLogs` costs the same per call whatever its addresses (60 CU in the cost model of `cu-plan.ts`, see `docs/alchemy-usage.md`), so the CU profile of R1 does not change.
- **A checkpoint per contract**, `registro_checkpoints.fonte = 'exchange-<network>@<address>'` (lowercase): the last block read from that address. The network cursor `exchange-<network>` is the lowest checkpoint among the contracts still being read, so every block below it was read for every contract (the API's `lastSynced`/`lag` and a rollback to the previous version read it).
- **A contract without a checkpoint**: the address in `SETTLEMENT` resumes from the network cursor, which before R2 covered exactly that address. Any other address is read from its `startBlock`, in the same ranges: for the blocks the others already covered, only that contract and the distributor are asked. So a contract added late is never skipped (no gap at the switch), and the network cursor goes back to its start block until it has caught up.
- **No duplicates:** each row keeps the address it came from (`contract_address`); a `Settled` is stored only above its contract's checkpoint and inside its window; writes are upserts on `(network, tx_hash, log_index)`.
- **Restart:** the cursors are saved after each range in one upsert, so a restart resumes every contract where it stopped.
- **CashbackDistributor:** one per network. The redeploy kept it (it granted the new contract its role), so `FeeRecorded` of both contracts comes from the same address.
- **P2PEscrow:** this indexer reads no P2PEscrow event, so its redeploy needs no variable here.

RPC URLs are Railway secrets (they may carry a provider key).

**Finality.** Solana reads everything at commitment `finalized`. EVM networks scan up to the RPC's `finalized` block (Base Sepolia, Robinhood Chain testnet, Tempo testnet and HyperEVM testnet all answered the tag on 2026-11-25); if an RPC rejects it, that cycle uses latest − `CONFIRMATIONS`.

**EVM scan.** One `eth_getLogs` per range over the settlement contracts and the distributor with topic0 `Settled` OR `FeeRecorded`. Each `Settled` is paired with the first later `FeeRecorded` of the same transaction, from the configured distributor, with the same asset, payment token and fee (`settle` reverts unless `recordFee` succeeds when the fee is above zero). A `Settled` with a fee and no such `FeeRecorded` stops that network with an error instead of storing a guessed cashback. When an RPC refuses a range, the range is halved (down to one block) and grows back after five successes. Block time comes from the block; symbol and decimals from the token (`symbol()`, `decimals()`).

**Solana scan.** `getSignaturesForAddress(program)` back to the cursor slot (with `until` = the newest processed signature, migration 017), then `getTransaction` (encoding `json`) for each successful transaction. The program emits `Settled` with `emit_cpi!`, so the event is an inner instruction of the program to itself (`EVENT_IX_TAG` + discriminator + Borsh fields) whose only account is the `__event_authority` PDA; only those are read, so a log line or another program cannot fake one. Symbol and decimals come from the mint (Token-2022 metadata extension).

**No taker side.** Neither chain records which order arrived last: EVM `settle(matchId, assetToken, paymentToken, buyer, seller, assetAmount, paymentAmount)` is called by the operator and `Settled` carries the same fields; the Solana `settle` instruction is signed only by the operator, its arguments are the match id, quantity and price, and buyer/seller are fixed account positions. The Register shows buyer and seller only, never a taker taken from the Exchange (contracts v2 list: emit the taker side in `Settled`).

**Stored** in `exchange_settlements` (`supabase/migrations_016_exchange_settlements.sql`): network, tx hash / signature, log index, block / slot, block time, match id, asset (address, symbol, decimals), payment token, base quantity, lots, price, notional, fee, cashback, buyer, seller. Unique on `(network, tx_hash, log_index)`; writes are upserts, so a re-scan changes nothing. Amounts are integers in base units. The lot size is an off-chain Exchange market parameter and is not in any event, so **one lot = one whole token** (`base quantity / 10^decimals`), the lot of every Exchange market so far; **price** = notional per lot, in payment base units. Cursors: `registro_checkpoints`, `fonte = 'exchange-<network>'`, and on EVM one `'exchange-<network>@<address>'` per settlement contract.

**One network never blocks another:** each has its own loop, cursor and RPC; an error is logged and retried next cycle.

**Single instance.** Railway can run several replicas and overlaps deployments. Only the holder of the `exchange_indexer_lease` row (taken and renewed every TTL/3 through `exchange_indexer_try_lease`, freed on SIGTERM by `shutdown.ts`) runs the settlement sources; the read API runs on every replica. The Register loops use the same mechanism under their own lease name (see [One active indexer](#one-active-indexer-leasets)).

### Public read API (`exchange-api.ts`)

The same process serves a read-only HTTP API on `PORT` (Railway sets it once the service has a public domain; 8080 otherwise), on every replica:

| Route | Returns |
|---|---|
| `GET /v1/settlements?network=&wallet=&limit=&cursor=` | `{ items, nextCursor }`, newest first (block time, then id). `network` is a slug, `wallet` an EVM address (any hex case) or a Solana public key: only settlements where it is the buyer or the seller (400 if it is neither format), `limit` 1–100 (default 50), `cursor` the previous page's `nextCursor` (opaque). |
| `GET /v1/settlements/{network}/{tx}` | `{ network, txHash, indexed, items }`: every settlement of that transaction; **404** with `indexed: false` when it is not indexed (yet). |
| `GET /v1/networks` | per network: `indexed` (configured and on), `contract` (where new settlements come from), `contracts` (EVM: every settlement contract read, `{ address, from, to }`, `to` null when open-ended; Solana: the program), `unit` (`block`/`slot`), `lastSynced`, `syncedAt`, `head` (the finalized block/slot the indexer scans up to, read from the RPC and cached 30 s; `null` if unknown) and `lag` (`head − lastSynced`, `null` if either is unknown). |
| `GET /health` | Always 200 (a failing check would restart the replica): `{ ok: true, profile, indexer, budgets, reorgs, wallet }`. `indexer`: `lease`, `holder` and `active` (this replica runs the Register loops). `budgets`: `source` (`database`, the shared `indexer_cu_usage` table, or `memory` when it cannot be read), `day` (UTC), `month` (`allocation`, `used`, `percent`, `paused`, `resumesAt`) and per chain `network`, `budget`, `used`, `percent`, `paused`, `pausedBy` (`day` or `month`), `resumesAt`, `persisted`, `calls`, `byMethod` (`{ calls, cu }` per method, all replicas) and `monthUsed`. `reorgs`: per EVM chain `overlapBlocks`, `reorgs`, `missing` (logs not returned again) and `lastReorg` (`{ at, block, transactions }` or `null`), for this replica. `wallet`: per Wallet source `network`, `source`, `program`, `paused`, `guard` (`status` `unchecked` / `known` / `unknown` / `unreadable`, `binary`, `sha256`, `size`, `deployedSlot`, `programData`, `checkedAt`, `reason`), `checkpoint` (slot) and `pending` (listed, not yet read). |

Amounts are integers in base units, as strings (`baseQuantity`, `notional`, `fee`, `cashback`, `sellerReceives`), plus `lots` and `price` as above and the asset / payment token with `symbol` and `decimals`. CORS allows only the origins in `API_CORS_ORIGINS` (comma-separated; default `https://register.niaraglobal.com,https://niara-register.vercel.app`). GET and OPTIONS only, no credentials. `EXCHANGE_API_DISABLED=1` turns it off.

Run migration 016 in the Register's Supabase project (`niara-register-dev`) **before** deploying this version. Without it the settlement sources log "did not start" every minute; the other sources are unaffected.

**Backfill throughput.** One cycle keeps fetching ranges until the cursor reaches the safe head (the `finalized` block, or latest − confirmations) or the cycle budget is spent, instead of one range per poll; a cycle that stops on the budget starts the next one at once. The range is adaptive (`chunking.ts`): it doubles after 3 successful ranges up to `MAX_BLOCK_RANGE`, and is halved, down to `MIN_BLOCK_RANGE`, when the RPC refuses it or times out (the same classification as the Register's loops, with a wait after each timeout). These settings are separate from the Register's `BLOCK_RANGE_CHUNK`. A limit the provider states in its refusal (Alchemy free tier: HTTP 400 `-32600 … up to a 10 block range … should work: [a, b]`; Base public RPC: HTTP 413 `-32614 eth_getLogs is limited to a 200 range`) becomes the range's ceiling at once. Any other failure that is not a 429 or an unreachable node also halves the range, so an unknown provider message cannot freeze a source. The cursor is saved after every successful range.

**`eth_getLogs` range.** Alchemy is the only provider (`rpc-guard.ts`). Measured read-only on 2026-11-27: Alchemy's free tier caps every network at 10 blocks per call (about 50–70 blocks/s here); the stated cap becomes the range's ceiling at once. While behind, the source logs a progress line every `PROGRESS_EVERY_CHUNKS` ranges: block, head, blocks behind, blocks/s, current range and ETA.

| Variable (prefix `EXCHANGE_{BASE_SEPOLIA, ROBINHOOD, TEMPO, HYPEREVM}_`) | Default | |
|---|---|---|
| `MAX_BLOCK_RANGE` | profile (10,000) | Ceiling of the adaptive range |
| `MIN_BLOCK_RANGE` | `1` | Floor of the adaptive range |
| `CYCLE_BUDGET_MS` (all networks: `EXCHANGE_CYCLE_BUDGET_MS`) | `45000` | Time after which a cycle stops starting new ranges (a range in flight finishes) |
| `RANGES_PER_CYCLE` | none | Optional hard cap of ranges per cycle (was 20 / 30) |
| `PROGRESS_EVERY_CHUNKS` (all networks: `EXCHANGE_PROGRESS_EVERY_CHUNKS`) | `50` | Progress line every N ranges while behind; `0` turns it off |
| `RANGE_INTERVAL_MS` | `0` (HyperEVM `1000`) | Pause between ranges of a cycle |

Expected backfill time is bounded by the provider, not by this code: it is the remaining blocks ÷ (range ÷ the `eth_getLogs` round trip). On an RPC answering an empty range in about 0.5 s, and with the provider accepting the ceiling, that is roughly: Base Sepolia 4.8 M blocks ≈ 4 min at 10,000 per call (≈ 20 min if the provider caps at 2,000; ≈ 3 h if it caps at 200); Robinhood 4.5 M ≈ 2 min at 20,000 (≈ 7.5 min at a 5,000 cap); Tempo 1.7 M ≈ 1.5 min at 10,000. These are estimates from the observed block counts, not measurements; the progress line gives the real figure per network.

Optional: `<PREFIX>FINALITY` (`finalized`, the default, or `depth`), `<PREFIX>CONFIRMATIONS` (depth mode, and the fallback when an RPC rejects the `finalized` tag), `<PREFIX>MAX_BLOCK_RANGE`, `<PREFIX>MIN_BLOCK_RANGE`, `<PREFIX>CYCLE_BUDGET_MS`, `<PREFIX>PROGRESS_EVERY_CHUNKS`, `<PREFIX>RANGES_PER_CYCLE`, `<PREFIX>RANGE_INTERVAL_MS`, `<PREFIX>POLL_INTERVAL_MS`, `<PREFIX>DISABLED=1`; `EXCHANGE_SOLANA_POLL_INTERVAL_MS`, `EXCHANGE_SOLANA_DISABLED=1`; `EXCHANGE_POLL_INTERVAL_MS` (all networks, default: the profile's base interval, with its idle backoff); `EXCHANGE_INDEXER_DISABLED=1` (every settlement source off; the API keeps running); `EXCHANGE_LEASE_TTL_SECONDS` (default 90).

## RPC variables

**Alchemy is the only RPC provider** (`rpc-guard.ts`). Each source reads exactly one variable, which must be the Alchemy endpoint of that source's network: `https://<slug>.g.alchemy.com/v2/<key>`. There are no public defaults. At startup:

- one line per row below, `[indexer] RPC — <sources>: <VARIABLE> = https://<host>/***` (path and query hidden), with `→ refused (<reason>; needs https://<slug>.g.alchemy.com/v2/<key>)` or `not set → not started (needs …)` when it will not run;
- for each refused Register variable, one line `[indexer] rpc_not_alchemy sources=<sources> variable=<VARIABLE> host=<host> expected=<slug>.g.alchemy.com — not started` (Exchange sources: the same with `[exchange]`). The reason is `rpc_not_alchemy` (another host, or not https), `rpc_wrong_network` (another network's Alchemy host), `rpc_no_key` (no `/v2/<key>` path) or `rpc_missing` (unset). The line carries the host only: the key, the path and the query never reach the log;
- the refused sources do not start; every other source runs;
- a warning for any `*_RPC_URL` variable that nothing reads (a misspelt name is otherwise ignored).

`rpc-sources.ts` holds the table; `test/rpc-sources.test.ts` checks it against the config and `test/rpc-guard.test.ts` checks the guard.

| Sources | Variable | Alchemy endpoint (slug) |
|---|---|---|
| Ethereum Sepolia v1 (`pmes`, `orquestrador`, `assinaturas`) and `sepolia-v2` | `ALCHEMY_API_KEY` (the key only; the code builds the URL) | `https://eth-sepolia.g.alchemy.com/v2/<key>` (`eth-sepolia`) |
| `base-sepolia-assinaturas`, `base-sepolia-v2` | `BASE_SEPOLIA_RPC_URL` | `https://base-sepolia.g.alchemy.com/v2/<key>` (`base-sepolia`) |
| `robinhood-testnet-assinaturas`, `robinhood-testnet-v2` | `ROBINHOOD_RPC_URL` | `https://robinhood-testnet.g.alchemy.com/v2/<key>` (`robinhood-testnet`) |
| `hyperevm-testnet-assinaturas`, `hyperevm-testnet-v2` | `HYPEREVM_RPC_URL` | `https://hyperliquid-testnet.g.alchemy.com/v2/<key>` (`hyperliquid-testnet`) |
| `tempo-testnet-assinaturas`, `tempo-testnet-v2` | `TEMPO_RPC_URL` | `https://tempo-moderato.g.alchemy.com/v2/<key>` (`tempo-moderato`) |
| `solana-assinaturas`, `solana-v2`, `pmes-solana`, `wallet-solana-devnet` | `SOLANA_RPC_URL` | `https://solana-devnet.g.alchemy.com/v2/<key>` (`solana-devnet`) |
| `exchange-solana-devnet` | `EXCHANGE_SOLANA_RPC_URL` | `https://solana-devnet.g.alchemy.com/v2/<key>` (`solana-devnet`) |
| `exchange-base-sepolia` | `EXCHANGE_BASE_SEPOLIA_RPC_URL` | `https://base-sepolia.g.alchemy.com/v2/<key>` (`base-sepolia`) |
| `exchange-robinhood-testnet` | `EXCHANGE_ROBINHOOD_RPC_URL` | `https://robinhood-testnet.g.alchemy.com/v2/<key>` (`robinhood-testnet`) |
| `exchange-tempo-testnet` | `EXCHANGE_TEMPO_RPC_URL` | `https://tempo-moderato.g.alchemy.com/v2/<key>` (`tempo-moderato`) |
| `exchange-hyperevm-testnet` | `EXCHANGE_HYPEREVM_RPC_URL` (not `EXCHANGE_HYPERLIQUID_…`) | `https://hyperliquid-testnet.g.alchemy.com/v2/<key>` (`hyperliquid-testnet`) |

The slugs are from Alchemy's chain table, https://www.alchemy.com/docs/reference/node-supported-chains (read 2026-12-20):

> | Ethereum | Ethereum Sepolia | https://eth-sepolia.g.alchemy.com/v2/API_KEY |
> | Base | Base Sepolia | https://base-sepolia.g.alchemy.com/v2/API_KEY |
> | Robinhood Chain | Robinhood Testnet | https://robinhood-testnet.g.alchemy.com/v2/API_KEY |
> | HyperEVM | Hyperliquid Testnet | https://hyperliquid-testnet.g.alchemy.com/v2/API_KEY |
> | Tempo | Tempo Moderato | https://tempo-moderato.g.alchemy.com/v2/API_KEY |
> | Solana | Solana Devnet | https://solana-devnet.g.alchemy.com/v2/API_KEY |

If the key's Alchemy app restricts networks, enable each network above in the Alchemy dashboard: the guard checks the URL, not the dashboard, so a network the app does not serve starts and then fails its requests.

`SEPOLIA_RPC_URL` (comma-separated Alchemy Sepolia URLs; default: the `ALCHEMY_API_KEY` URL) is read only by `scripts/verify-integrity.ts`, which refuses non-Alchemy URLs the same way. The log mask (`safe-log.ts`) hides Alchemy `/v2/<key>`, Infura `/v3/<key>`, QuickNode tokens and `?api-key=` / `?key=` / `?token=` query values.

## Tests

`npm test` runs every file in `test/` listed in `package.json`. **No test calls an RPC**: every chain is a mock.

- **`lease.test.ts`** tests the single active indexer with an in-memory lease that follows `exchange_indexer_try_lease`: with two instances only the holder's chain loop ticks; when the holder stops, the lease moves and the other polls; a holder that dies is replaced only after the TTL; a holder that cannot renew stops before the row expires; and the cursors are re-read each time the lease is taken.
- **`web3-jayson.test.ts`** runs a real `@solana/web3.js` `Connection` against a local mock on 127.0.0.1, one success and one JSON-RPC error: web3.js 1.x was written for jayson 4 and the overrides give it jayson 5.
- **`shutdown.test.ts`** tests the shutdown sequence: every step runs, one failing does not stop the others, a hung one is abandoned at the limit, a second signal is ignored; and that the lease release and the last CU flush report a failure instead of hiding it.
- **`container.test.ts`** checks the `Dockerfile`: `CMD` in exec form with neither npm nor a shell, and the copied files against the import graph of `index.ts`. It then runs the exact `CMD` argv on a fixture and sends it SIGTERM. Windows has no SIGTERM, so that part prints `SKIPPED (win32)` there; run it on Linux or WSL.
- **`cu-plan.test.ts`** tests the budgets derived from the monthly envelope: the arithmetic, the busy-day projection and daily budget per chain, a full busy day through a meter (no warning, no pause), and the monthly allocation guard (pace warning, 80% warning, every chain paused at 100%, resumed next month).
- **`cu-persist.test.ts`** tests the shared CU counter with an in-memory store that follows `indexer_cu_add`: another replica and a restart continue the same day's count (and pause on the shared total), a flush in flight never double-counts, an unreachable store keeps counting in memory and sends everything once when it is back, deltas from before midnight keep their day, and `/health` reads the table.
- **`cu-budget.test.ts`** tests the daily CU budget with an injected clock: CU per method, the 80% warning, the pause at 100% (a paused request never reaches the network), only that chain pausing, resuming on the next UTC day, the wiring into ethers, `@solana/web3.js` and the Exchange JSON-RPC (against a local mock server on 127.0.0.1), and the `/health` fields.

- **`wallet-dry-run.test.ts`** tests the Wallet dry run with a fake RPC and a fake Supabase client that records every call: zero writes of any kind and only `wallet_records` read, the refusal of every service-role key, the RPC refusal without the URL, the whole history over several cycles, `--from-slot`, FORGED / ALTERED / MISSING on crafted cases (and no false alarm on the database's own formats), the CU stop, the closed program guard, and the agent-limit lineage against the live indexer.
- **`wallet.test.ts`** tests the Niara Wallet source with synthetic transactions built from the vendored IDL by Anchor's own coder (`test/fixtures/wallet`, `scripts/build-wallet-fixtures.mjs`), a mocked RPC and an in-memory database: the vendored files against their sha256, git blob ids and commit; every discriminator recomputed; the decoding of every instruction, owner action, proposal, agent and charge path, CPI, forged event, failed, unknown and truncated case; the program guard (known, unknown, unreadable, header recheck, upgrade, budget errors); the per-tick cap, slot boundary, `until`, idempotency, a restart after a failed cursor write, pause and resume; the category of every kind; and the CU of an idle tick and of the guard.
- **`solana.test.ts`** tests event decoding and attribution offline (an event forged by another program is ignored), and, only with `SOLANA_TEST_NETWORK=1` and `SOLANA_RPC_URL` set, one cycle against devnet with an in-memory database.
- **`evm-signatures.test.ts`** tests the additional EVM networks' loop with an in-memory RPC and database: chunks, the confirmation margin, the address filter and resuming after an error.
- **`pmes-solana.test.ts`** tests the SMEs-on-Solana event decoding offline; set `PMES_SOLANA_TEST_RPC` to also run cycles against a real RPC.
- **`backlog.test.ts`** uses a fake RPC, fake tokens and an in-memory database, so it touches neither the network nor Supabase. It simulates a long catch-up with intermittent 429s and a burst that exhausts the backoff, and checks that the normal batch keeps writing new events during catch-up and that, at the end, there are no gaps and no duplicates.

## Running

```bash
cd indexer
npm install
# create .env with: ALCHEMY_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
npm start
```

Before running, apply `../supabase/schema.sql` and the `../supabase/migrations_0*.sql` files, in order, to the Register's Supabase project (Supabase SQL editor). Without migration 004 the indexer does not start, because the offering list lives there.

### Dry run

`npx tsx index.ts --dry-run` (or `DRY_RUN=1`) reads the chain and the database for real but writes nothing, not even checkpoints. The Exchange and Register sources run until they catch up with the chain and print the offerings and the rows they would insert, with a per-offering reconciliation (investments = total at closing = amount to the issuer + fee). The Wallet source runs **one** cycle only (up to `WALLET_SOLANA_MAX_TX_PER_TICK` transactions): it does not catch the Wallet up and says nothing about the rows already in `wallet_records`. For that, use the Wallet dry run below.

#### Wallet dry run

`scripts/wallet-dry-run.ts` re-derives every Wallet record from the whole program history (slot 0, or `--from-slot=N`) with the indexer's own decoder, classifier and source, and compares the result with `wallet_records` read with the public key. It is read-only by construction: the Supabase client is built from `SUPABASE_URL` + `SUPABASE_READ_KEY` only, and the script refuses to start (exit 2) when `SUPABASE_SERVICE_ROLE_KEY` (or any variable named like a service-role key) is set in the shell, or when the read key decodes as `role=service_role` or starts with `sb_secret_`; the database object it hands to the source keeps records and cursors in memory, reports "no checkpoint", takes no lease and never touches `registro_checkpoints` or the CU store; the only database call is a `SELECT` on `wallet_records`. Placeholders only below: put your own values.

**Environment.** `.env` is never loaded into the process. The script reads `SUPABASE_URL`, `SUPABASE_READ_KEY`, `SOLANA_RPC_URL` and the `WALLET_*` variables from the shell, and nothing else. **Only `SOLANA_RPC_URL` is read from `indexer/.env`**, and only when the shell does not set it (the shell wins); every other line of that file is ignored, so a `.env` that holds the indexer's service-role key can stay where it is. A service-role key exported in the shell still makes the script refuse to start.

PowerShell:

```powershell
cd indexer
$env:SUPABASE_URL = "https://<project>.supabase.co"
$env:SUPABASE_READ_KEY = "<publishable key>"
$env:SOLANA_RPC_URL = "https://solana-devnet.g.alchemy.com/v2/<key>"
npx tsx scripts/wallet-dry-run.ts --max-cu=1000000 --report=wallet-dry-run.json
```

bash:

```bash
cd indexer
SUPABASE_URL=https://<project>.supabase.co \
SUPABASE_READ_KEY=<publishable key> \
SOLANA_RPC_URL=https://solana-devnet.g.alchemy.com/v2/<key> \
  npx tsx scripts/wallet-dry-run.ts --max-cu=1000000 --report=wallet-dry-run.json
```

Options: `--max-cu=N` (default 1,000,000, at most the 5,000,000 daily cap; the run stops once the in-memory CU meter reaches it), `--from-slot=N` (start mid-history: only stored rows from that slot are compared), `--report=<file>.json`. The RPC must be the network's Alchemy endpoint (`rpc-guard.ts`); on a refusal only the reason code and host are printed, never the URL.

**Agent lineage.** Telling `agent_renewed` from `agent_limits_changed` needs the agent's previous limits. From slot 0 every earlier record is in the run itself, so the database is never asked. With `--from-slot=N`, the previous limits of an agent not yet seen in the run come only from `wallet_records` rows **strictly before slot N** (`slot < N`): never from a row the run is re-deriving, or a later update could flip the kind and make the check circular.

**CU.** The CU are metered **in memory only**, by the indexer's own meter with the `--max-cu` cap: they are **not** added to the Register's CU counter in the database (`indexer_cu_usage`), so the indexer's daily budget does not see them, but they **do** count toward the Alchemy monthly quota. Order of magnitude for a whole-history run: 20 (program guard) + 40 per `getSignaturesForAddress` page (one page per 1,000 signatures, plus the final empty listing) + 40 per successful transaction (`getTransaction`; failed signatures cost nothing more) + 10–20 per mint whose decimals or symbol the transactions do not carry. The current devnet history needs one listing page while it holds fewer than 1,000 signatures, so the run costs about 40 CU per transaction: about 4,100 CU for 100 transactions, 40,000 CU for 1,000, 400,000 CU for 10,000, far under the default `--max-cu` of 1,000,000. The repository does not record the program's signature count: look it up on the Solana explorer (program `62hYjo…XYSA`, devnet) before the run if you want the exact figure; the run prints the CU it used at the end.

Output: one line per derived record (`network signature#ix/inner kind [categories] wallet=… agent=…`), the records per kind, then `FORGED` (in the database, not derived), `ALTERED` (a field differs; the fields are listed) and `MISSING` (derived, not in the database) with their totals, and the CU used.

| Exit | Meaning |
|---|---|
| 0 | FORGED = ALTERED = MISSING = 0: the table is exactly what the chain produces |
| 1 | at least one FORGED, ALTERED or MISSING row |
| 2 | refused to start: service-role key present, missing Supabase variables, an RPC that is not the Alchemy endpoint of the network, a bad argument |
| 3 | the program guard is not open (its status and reason are printed); nothing was read |
| 4 | `--max-cu` reached before the history was complete; nothing was compared |
| 5 | unexpected error (RPC or database) |

What it proves: the rows in `wallet_records` are exactly those the vendored decoder derives from the finalized chain today, row by row and field by field (amounts, dates, agent, Nia-Orb sides, kinds, categories, `details`, `args`, `accounts`, `events`). It does not prove the decoder is right (that is `test/wallet.test.ts` against the IDL's own coder) and it compares failed transactions only by their absence (they have no row).

### Backfilling `dados`

### Integrity check

`scripts/verify-integrity.ts` checks the public mirror against the chains, read-only, with the **public** read key (never the service-role key):

```bash
SUPABASE_URL=https://<project>.supabase.co SUPABASE_READ_KEY=<anon / publishable key> \
  npx tsx scripts/verify-integrity.ts --report=integrity.json
```

It re-derives the rows with the indexer's own sources (in-memory database) and reports every row that the chain does not produce (**FORGED**), whose fields differ (**ALTERED**) or that the chain produces but the database lacks (**MISSING**). Solana programs are re-read in full; EVM networks at the blocks the rows point to, so a forged or altered row is always caught, while a deleted EVM row in another block is not (re-index from the deploy blocks if in doubt). Sepolia offerings must be in the versioned seed or created on-chain by the orchestrator. Checkpoints are compared with the chain tips when readable. Exit code 0 = everything matches. `--self-test` checks, without any database, that a forged, an altered and a deleted row are all caught.

`npx tsx scripts/backfill-data.ts` fills the `dados` column of rows written before migration 003, always reading from the chain. It is a dry run by default; `--write` applies it. `--sample=N` and `--numbers=12,8,7` choose which rows are printed.

### Optional variables

Environment variable names are kept as they were (some are in Portuguese, e.g. `CHUNKS_ATRASO_POR_CICLO`) so existing deployments keep working.

| Variable | Default | |
|---|---|---|
| `POLL_INTERVAL_MS` | profile (`30000`) | Base interval between cycles (idle backoff from the profile) |
| `BLOCK_RANGE_CHUNK` | profile (`10000`) | Ceiling of blocks per `eth_getLogs` on Sepolia (v1 and v2) |
| `CHUNKS_ATRASO_POR_CICLO` | `60` | Max calls per cycle for catch-up and backfill |
| `ATRASO_INTERVALO_MS` | `300` | Pause between catch-up calls (~3/s, ~250 CU/s) |
| `BACKOFF_TENTATIVAS` / `BACKOFF_BASE_MS` / `BACKOFF_TETO_MS` | `6` / `1000` / `30000` | Backoff on 429 |
| `START_BLOCK` | `0` | Starting block of the `pmes` source when there is no checkpoint |
| `ORQUESTRADOR_ENDERECO` / `START_BLOCK_ORQUESTRADOR` | `0xde9c…96e5` / `11733723` | |
| `REGISTRO_ASSINATURAS_ENDERECO` / `START_BLOCK_ASSINATURAS` | `0x5627…d93a` / `11691290` | |

## Continuous operation (production)

This process must always be running (a `while (true)` polling loop). It is not serverless or a cron job, so it does not run on Vercel, which does not support long-running processes. In production it runs on **Railway** as a worker service (Root Directory `/indexer`, built from [`Dockerfile`](Dockerfile), **no start command in the service settings**), deployed from the `main` branch; the deploy order for the CU-reduction release, with a rollback per step, is in [`docs/deploy-r1b.md`](docs/deploy-r1b.md). Other options:

- **Render** (worker service)
- **Fly.io** (`fly launch` with the same `Dockerfile`)
- A VM with `systemd` or `pm2` restarting the process if it stops

**Stopping cleanly.** When a deployment is replaced, Railway sends SIGTERM to the container's main process. The `Dockerfile` runs `node --import tsx index.ts` directly, because `npm start` puts npm and a shell in front and the signal never reaches Node. `shutdown.ts` then frees both leases and flushes the CU counter (5 s at most) and logs each outcome. Two Railway settings matter: `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=15` (the default is 0 s before SIGKILL), and an empty start command, since one would override the image's `CMD`. Steps and expected logs: [`docs/deploy-r3e.md`](docs/deploy-r3e.md).

Whichever option you choose, set the same variables as the `.env` file in the service environment.

## Node version

The image pins Node by **exact version and digest** ([`Dockerfile`](Dockerfile)): `node:x.y.z-bookworm-slim@sha256:…`. Never use a floating tag (`22`, `22-bookworm-slim`, `lts`): a rebuild could change the runtime with no commit and no test. `package.json` declares `"engines": { "node": "^22.20.0 || >=24.5.0" }`, the same as the Exchange engine, and `test/container.test.ts` fails when `FROM` is not pinned this way or is outside that range.

- **Security releases:** repin on every Node security release of the line in use ([announcements](https://nodejs.org/en/blog/vulnerability)).
- **End of Node 22:** its support ends on **2027-04-30** ([release schedule](https://github.com/nodejs/Release)). Move to Node 26 LTS together with the Exchange engine, right after the E4d window and before that date.

Steps of an upgrade or repin:

1. Read the **index digest** of the new tag from the registry (the multi-platform one, not a single platform's). With Docker, `docker buildx imagetools inspect node:x.y.z-bookworm-slim` prints it as `Digest`. Without Docker:

   ```bash
   TOKEN=$(curl -s "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull" | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
   curl -sI -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.oci.image.index.v1+json" \
     https://registry-1.docker.io/v2/library/node/manifests/x.y.z-bookworm-slim | grep -i docker-content-digest
   ```

   The official tag is rebuilt when its Debian base changes, so the same version gets a new digest over time. An older index digest keeps resolving to the older build; repinning to the new one picks up those base updates.

2. Put the version and the digest in `FROM`.
3. Full gate: `npx tsc --noEmit && npm test` here; `npm run lint -- --max-warnings=0 && npm test && npm run build` at the repository root.
4. SIGTERM test on Linux (or WSL) with the **new** version: `npx tsx test/container.test.ts`.
5. Deploy.
6. Check the handover in the logs: the old instance releases both leases and the new one takes them ([`docs/deploy-r3e.md`](docs/deploy-r3e.md), step 3).

## Dependency audit

Run both audits here **and** at the repository root before every release; both must report 0 vulnerabilities:

```bash
npm run audit:prod                 # npm audit --omit=dev --audit-level=low
npm run audit:all                  # npm audit --audit-level=low, dev dependencies included
```

They ask the npm registry, so they need the network and are not part of `npm test`. Fix what they report with an upgrade or a narrow entry in `overrides`; never with `npm audit fix --force`, an ignore list or a higher `--audit-level`. Then `npm ls --all` must report nothing `invalid`.

The current `overrides`:

- `jayson` 5: `@solana/web3.js` 1.x asks for jayson 4, which brings vulnerable `stream-json` and `uuid`. Remove it with web3.js 1.x.
- `ws` 7 and 8: the first releases with the pong memory-exhaustion fix. `ws` 7 declares `utf-8-validate` 5 as an optional peer, but the tree has 6 (from `rpc-websockets`), which exports the same function; the nested entry says so. Keep `ws@^8` first: `isomorphic-ws` accepts any `ws`, npm 10 (the image's) gives it the first entry that matches, and with `ws@^7` first `npm ci` refuses the lockfile.

After changing an override, run `npm ci` with the image's npm version too, not only with the local one: they resolve overrides differently.

## Polling interval

The network profile sets it (see [Network profiles](#network-profiles-profilests)). On testnet an idle chain is polled every 5 min, and a chain with activity every 30 s. Each EVM tick costs one `eth_blockNumber` and one `eth_getLogs` per chain, and each Solana tick one `getSignaturesForAddress` per Solana source, so the interval sets the monthly Alchemy usage.

## Future extensions (out of scope for this version)

- Index `EmissaoGateway` (share minting) and `LiquidacaoSecundaria` (secondary market): same logic, different ABI and address.
