# Indexer Alchemy usage: diagnosis, reconciliation and projection

Written 2026-12-20 from the code at commit `eb407ff` (before the changes this document goes with)
and the Alchemy dashboard of team Niara for 2026-12-01 → 2026-12-19 (plan Pay As You Go, 50M CU
per month, shared with the Niara Wallet).

## Alchemy compute-unit costs used here

From Alchemy's official table, <https://www.alchemy.com/docs/reference/compute-unit-costs>
(read 2026-12-20):

| Method | CU per call | Table |
|---|---|---|
| `eth_getLogs` | 60 | EVM |
| `eth_blockNumber` | 10 | EVM |
| `eth_getBlockByNumber` | 20 | EVM |
| `eth_call` | 26 | EVM |
| `eth_chainId` | 0 | EVM |
| `eth_subscribe` | 10 | EVM |
| `getSignaturesForAddress` | 40 | Solana: Standard JSON-RPC Methods |
| `getTransaction` | 40 | Solana |
| `getSlot` | 20 | Solana |
| `getAccountInfo` | 10 | Solana |

The cost is per call: an `eth_getLogs` over 1 block and over 10,000 blocks cost the same 60 CU,
and so do one address and twenty. Webhooks and WebSocket subscriptions are billed by bandwidth
instead.

## A1. Every RPC call the indexer makes, per chain (before)

Loops sleep only when a cycle ends up to date. A loop that is behind starts the next cycle at
once. "Cycle" below means one turn of that loop.

### Ethereum Sepolia: `ALCHEMY_API_KEY` (Alchemy). 2 loops

| Loop | Call | When | Range / filter | Code |
|---|---|---|---|---|
| v1 batch (`pmes`, `assinaturas`, `orquestrador`) | `eth_blockNumber` | every cycle | — | `indexer.ts:497` |
| | `eth_getLogs` | every cycle with a new block | from the leading checkpoint + 1 to **latest** (no confirmations), chunks of `BLOCK_RANGE_CHUNK` = 500; addresses: every offering + RegistroAssinaturas + OfertaOrquestrador, no topics | `indexer.ts:353`, `indexer.ts:375-386`, `config.ts:149` |
| | `eth_getBlockByNumber` | once per block that has an event | — | `indexer.ts:143` |
| | `eth_call` (decimals, symbol, moeda, metadata) | per event, cached per offering | — | `indexer.ts:112-118`, `tokens.ts` |
| | `eth_getLogs` (catch-up, backfill) | only when a source is behind or a new offering needs a backfill | up to 60 calls per cycle (`CHUNKS_ATRASO_POR_CICLO`), 300 ms apart | `indexer.ts:397-468`, `config.ts:155-156` |
| | sleep | 30 s (`POLL_INTERVAL_MS`) | | `index.ts:642`, `config.ts:146` |
| `sepolia-v2` | `eth_blockNumber` | every cycle | — | `v2.ts:275` |
| | `eth_getLogs` | every cycle with a new safe block | checkpoint + 1 → latest − 5, chunks of 500; addresses: SignatureRegistryV2, V3, TransferableRecordRegistry | `v2.ts:296-305`, `config.ts:294-295` |
| | `eth_getBlockByNumber` | per block with a transferable-record event | — | `v2.ts:250` |
| | sleep | 30 s (`POLL_INTERVAL_MS`) | | `index.ts:447`, `config.ts:119` |

Two loops on the same chain read the same head and send two `eth_getLogs` per 30 s.

### HyperEVM testnet: `HYPEREVM_RPC_URL` (Alchemy since about 2026-12-01). 2 loops

| Loop | Call | When | Range / filter | Code |
|---|---|---|---|---|
| `hyperevm-testnet-assinaturas` | `eth_blockNumber` | every cycle | — | `evm-signatures.ts:124` |
| | `eth_getLogs` | per **10-block** range, 4 at once, up to 30 ranges per cycle, 1 s between rounds | checkpoint + 1 → latest − 2; address RegistroAssinaturas | `evm-signatures.ts:127-142`, `parallel-scan.ts:224-286`, `config.ts:255-260` |
| | sleep | 30 s (`HYPEREVM_POLL_INTERVAL_MS`) when up to date | | `index.ts:517`, `config.ts:61` |
| `hyperevm-testnet-v2` | `eth_blockNumber` | every cycle | — | `v2.ts:275` |
| | `eth_getLogs` | per **10-block** range, 4 at once | checkpoint + 1 → latest − 2; addresses V2, V3, ETR | `v2.ts:277-294`, `config.ts:331-335` |
| | `eth_getBlockByNumber` | per block with an ETR event | — | `v2.ts:250` |
| | sleep | 30 s (`POLL_INTERVAL_MS`) | | `index.ts:447` |

A refused or timed-out range is halved and retried (`chunking.ts:203-231`,
`parallel-scan.ts:262-281`). A 429 waits 1 s, 2 s, 4 s and so on, up to 6 attempts
(`rate-limit.ts:306-324`).

### Solana devnet. Exchange source on Alchemy, 3 Register loops on `SOLANA_RPC_URL`

| Loop | Call | When | Code |
|---|---|---|---|
| `exchange-solana-devnet` (`EXCHANGE_SOLANA_RPC_URL`) | `getSlot` (finalized) | every cycle | `exchange-solana.ts:508` |
| | `getSignaturesForAddress` (limit 1000, `before` pagination down to the cursor slot) | every cycle | `exchange-solana.ts:422-446` |
| | `getTransaction` | per new signature | `exchange-solana.ts:461` |
| | `getAccountInfo` | per mint, first time seen | `exchange-solana.ts:451` |
| | sleep | 30 s (`EXCHANGE_SOLANA_POLL_INTERVAL_MS`) | `exchange.ts:93`, `exchange-config.ts:173` |
| `solana-assinaturas`, `solana-v2` (same program, two loops), `pmes-solana` | `getSignaturesForAddress` (limit 1000, down to the checkpoint slot) | every cycle, each loop | `solana.ts:199-219`, `v2.ts:463-480`, `pmes-solana.ts:230` |
| | `getTransaction`, `getAccountInfo` | per new signature / event | `solana.ts:222,232`, `v2.ts:483,500`, `pmes-solana.ts:246,364` |
| | sleep | 30 s (`SOLANA_POLL_INTERVAL_MS`, `PMES_SOLANA_POLL_INTERVAL_MS`) | `index.ts:462,539,557` |

The public API's `GET /v1/networks` also reads `getSlot` (Solana) or the finalized block (EVM) for
each Exchange network, cached for 30 s, only when someone opens the page (`exchange-head.ts:561-595`).

### Other EVM networks (Base Sepolia, Robinhood, Tempo) and Exchange EVM sources

These use the same code as HyperEVM, with chunks of 200, 2000 and 5000. Each network has 2 Register
loops, plus one Exchange loop per network with `eth_getBlockByNumber("finalized")` and `eth_getLogs`
over 2 addresses and 2 topics (`exchange-evm.ts:190,330`). None of them shows on the Alchemy
dashboard, so their RPCs are not this Alchemy app (see [Gaps](#gaps-and-findings)).

### Cursors and restarts

- Every source keeps its cursor in `registro_checkpoints` (`db.ts:225` read, `db.ts:242` upsert;
  Exchange: `exchange-db.ts:147,153`). It is saved after every range (`evm-signatures.ts:117`,
  `v2.ts:269`), every batch (`indexer.ts:382`), or at the end of a Solana cycle (`solana.ts:275`).
- On restart each source reads its cursor back (`indexer.ts:519-524`, `evm-signatures.ts:79`,
  `v2.ts:237`, `solana.ts:195`, `exchange-solana.ts:419`) and resumes there: **no rescan**. What
  is lost is in-memory only: the learned range size and concurrency (`chunking.ts`), and the
  token and mint caches.
- During a deploy, Railway runs the old and new instances side by side for a while. The Register
  loops have no lease, so both instances poll during that overlap. Only the Exchange sources are
  single-instance (`exchange.ts:49-63`).

### The Dec 1–2 spike (about 9M CU/day)

- No indexer commit landed after 2026-11-27 (`git log`), so no code change caused it.
- Cursors are persistent and restarts resume (above), so it was not a rescan.
- The per-network totals put all of it on HyperEVM: Sepolia 7.25M ≈ 19 × 0.40M and Solana
  3.1M ≈ 19 × 0.17M, so HyperEVM used about 37.7M − 17 × 1.26M ≈ 16.3M over Dec 1–2, ≈ 8.1M/day.
  That is ≈ 6.9M/day above steady state, or ≈ 115,000 extra `eth_getLogs` per day.
- That matches a backlog catch-up at 10 blocks per call: ≈ 1.1M blocks a day on top of the
  head. Before Alchemy, both HyperEVM sources were on the public RPC, which reached at most about
  5.4 blocks/s with frequent 5 s timeouts (README, "Parallel ranges"; commit `3a3410f`), so they
  were behind when `HYPEREVM_RPC_URL` moved to Alchemy. A source that is behind does not sleep
  (`index.ts:447,517`) and runs 4 ranges at once.
- This is an inference from the arithmetic and the code. Railway's logs for Dec 1–2 would
  confirm it with the `blocks/s, N blocks behind, ETA` lines (`parallel-scan.ts:305-310`).

### Why HyperEVM costs about 3× Sepolia

- **Range ceiling of 10 blocks** (`config.ts:255,331`). It was set for the public HyperEVM RPC,
  which times out above about 10 blocks (`config.ts:250-254`). Alchemy Pay As You Go accepts
  10,000 blocks on testnets ("All Other Chains", eth_getLogs page).
- **Block rate about 1 block/s** (`config.ts:259`, measured 2026-11-27) against 12 s on Sepolia.
  At 10 blocks per call, cost grows with blocks: ≥ 86,400 / 10 = 8,640 `eth_getLogs` per
  source per day, whatever the poll interval. On Sepolia one call per 30 s covers about 2.5
  blocks, so cost grows with cycles: 2,880 per source per day.
- **Two loops** (v1 and v2) on the same chain, each with its own head read and its own getLogs.
- Retries are not the cause. A 429 or a timeout costs at most a few retries, and the per-method
  numbers below leave no room for many.

## A2. Calls and CU per day from the code, reconciled with the dashboard

Nominal 30 s sleep gives 2,880 cycles per loop per day. The dashboard's `eth_blockNumber` count
implies a real period of about 33.5 s (sleep plus cycle time), about 2,580 cycles. Per-day
dashboard figures are the Dec 3–19 steady state unless noted.

| Chain | Method | Calls/day (code) | CU/call | CU/day (code) | Dashboard | Note |
|---|---|---|---|---|---|---|
| HyperEVM | `eth_blockNumber` | 2 loops × 2,580 = 5,160 | 10 | 52k | | |
| HyperEVM | `eth_getLogs` | ≥ 2 × 8,640 = 17,280, ≈ 20,000 with the partial range each cycle ends on | 60 | 1.04M–1.20M | | about 8.6 blocks per call on average |
| **HyperEVM total** | | | | **1.09M–1.25M** | **1.26M** | ✓ |
| Sepolia | `eth_blockNumber` | 2 × 2,880 | 10 | 58k | | |
| Sepolia | `eth_getLogs` | 2 × 2,880 | 60 | 346k | | plus a `getBlock` per event block, negligible |
| **Sepolia total** | | | | **403k** | **0.40M** | ✓ |
| Solana | `getSlot` | 1 × 2,711 | 20 | 54k | getSlot 1.03M / 19 d = 54.2k | same call count as below |
| Solana | `getSignaturesForAddress` | 1 × 2,711 | 40 | 108k | 2.06M / 19 d = 108.4k | |
| **Solana total** | | | | **163k** | **0.17M** | ✓ only the Exchange source |
| All | `eth_blockNumber` | 4 loops × 2,580 = 10,320 | 10 | 103k | 1.96M / 19 d = 103k | ✓ |
| All | `eth_getLogs` | | 60 | 1.39M–1.55M steady | 43.0M / 19 d = 2.26M (includes Dec 1–2) | ✓ with the spike above |

### Gaps and findings

1. **The Register's own Solana loops are not on this Alchemy app.** `getSignaturesForAddress`
   and `getSlot` have the same call count (2,711/day, one 31.9 s loop). Only
   `exchange-solana.ts:508` plus `:426` call both once per cycle. The three Register Solana loops
   would add ≥ 3 × 2,880 × 40 = 346k CU/day of `getSignaturesForAddress`, and that is missing. So
   `SOLANA_RPC_URL` points elsewhere: the default `https://api.devnet.solana.com`
   (`config.ts:183`) or another provider. Either breaks "Alchemy is the only provider". The
   startup line `[indexer] RPC — solana (Register v1), solana-v2, pmes-solana: …` in Railway shows
   which host (key redacted).
2. **Base, Robinhood and Tempo are not on Alchemy either.** No Register traffic from them reaches
   the dashboard. Their defaults are public RPCs (`config.ts:215,230,267`). An Exchange source on
   Base via Alchemy alone would cost ≥ 2,880 × 80 = 230k CU/day, and Base shows 18k in 19 days.
3. **Base 18k CU.** No Register loop produces that little. The team total (48.08M) minus the
   Register app (48.04M) leaves 40k CU for the other app, so the 18k is most likely the Wallet's.
4. **Sepolia v1 reads up to `latest`** (`indexer.ts:375-386`, no confirmations), while
   `sepolia-v2` keeps 5. A Sepolia reorg could leave a v1 row for a block that no longer exists.

## B. Network profiles (after)

`NETWORK_PROFILE` (default `testnet`) selects one set of values per chain family (`profiles.ts`),
used by every Register and Exchange loop on that chain:

- `pollIntervalMs`: the base interval, used right after events are found.
- `idleMaxMs`: each tick with no events doubles the interval, up to this.
- `maxBlockRange`: the `eth_getLogs` range ceiling. The adaptive controller still halves it on a
  refusal and adopts a limit the provider states (`chunking.ts`).
- `confirmations`: blocks kept behind the head. The Sepolia v1 batch now uses it too; it read up
  to `latest` before.

A tick that ends behind the head runs the next one at once (catch-up). A tick that found events
resets the interval to the base. An error keeps the current interval, so a failing RPC is never
hammered.

| Family (testnet chain) | poll | idle backoff | `eth_getLogs` range | confirmations |
|---|---|---|---|---|
| ethereum (Sepolia) | 30 s | 30 → 60 → 120 → 240 → 300 s | 10,000 | 5 (1 min) |
| base (Base Sepolia) | 30 s | same | 10,000 | 5 (10 s) |
| robinhood (Robinhood testnet) | 30 s | same | 10,000 | 20 (5 s) |
| hyperevm (HyperEVM testnet) | 30 s | same | 10,000 (was 10) | 2 |
| tempo (Tempo testnet) | 30 s | same | 10,000 | 2 |
| solana (devnet) | 30 s | same | — | commitment `finalized` |

Why 10,000: the eth_getLogs page (<https://www.alchemy.com/docs/reference/eth-getlogs>) gives Pay
As You Go 10,000 blocks for "All Other Chains" (the testnets) and "unlimited" for Ethereum, Base,
Robinhood, HyperEVM and Tempo mainnets. The dashboard banner announces a 10K cap on some networks
from February 1. 10,000 fits both, and a refusal is still handled. The 5 min idle ceiling comes from
the F1 projection: it keeps the whole Register under 0.3M CU/day even with every chain on Alchemy.

The `mainnet` profile (values in F1) is defined but not enabled anywhere.

## C. Efficiency, whatever the profile

1. **One `eth_getLogs` per chain per tick** (`chain-rpc.ts`, `chain-loop.ts`). The chain loop asks
   every source for its next range (`plan(head)` in `indexer.ts`, `evm-signatures.ts`, `v2.ts`)
   and sends one request over the union of the ranges and of every watched address: offerings,
   RegistroAssinaturas, OfertaOrquestrador, SignatureRegistryV2/V3, TransferableRecordRegistry.
   Each source's own `getLogs` is then answered from that response. Topics are not filtered: the
   CU price is the same, and an address filter already returns exactly the contracts' events. The
   range is the profile's 10,000, which fits the Pay As You Go limit for testnets and the dashboard's
   "10K blocks on some networks from Feb 1" notice. A refused range is halved, and a limit the
   provider states in its refusal becomes the ceiling (`chunking.ts`).
2. **One head read per chain per tick.** `getBlockNumber()` is memoized for the tick, and every
   source on the chain gets the same head. A failed read is not memoized. A tick with no new safe
   block sends no `eth_getLogs` at all.
3. **Cursors in the database** (`registro_checkpoints`, unchanged): saved after every range, read
   back on restart. Nothing is rescanned. Only a real gap is fetched separately: a source behind
   the others, or a new offering's backfill.
4. **Solana `until`** (`solana-cursor.ts`). `getSignaturesForAddress` passes
   `until` = the newest processed signature, now stored in
   `registro_checkpoints.ultima_assinatura` (migration 017). An idle poll then returns an empty
   page instead of the newest 1,000 signatures. `limit` stays 1,000, the method's maximum: CU are
   per call, so the largest page means the fewest calls when catching up. Paging always goes down
   to the cursor, because the API cannot return the oldest new signatures first. The slot guard
   stays as the stop condition when the signature is unknown. Applies to all four Solana sources.

The Exchange settlement sources (Base, Robinhood, Tempo and, once deployed, HyperEVM) keep their
own `eth_getLogs` and their `finalized` head. They run only on the lease holder, and the Register
loops run on every replica. Today none of those networks is on Alchemy, and the Exchange's
HyperEVM source is off, so on Alchemy this changes nothing. F1 counts them separately.

## D. Correctness: no missed and no duplicated events

- **Confirmations per chain** (profile): every EVM source reads up to head − confirmations, and
  the Sepolia v1 batch does too now. Solana reads at commitment `finalized`.
- **Overlap window** (`chain-rpc.ts`): every `eth_getLogs` starts `overlapBlocks` below the
  requested range (about a minute of blocks), in the same call, so it costs no extra CU. The
  common way to miss a log is a load-balanced RPC whose `eth_getLogs` node lags the node that gave
  the head. The overlap reads that log on the next tick. From the overlap part only logs not
  delivered before, or now in another block, go back to the sources, so there is no repeated
  write and no false "events found".
- **Reorg detection**: logs seen in the last 4 overlap windows are remembered as
  (transaction, content) → block hash. A re-read that returns one under another block hash means
  a reorg below the cursor. It is logged with the transactions and counted per chain. A log
  that disappears is reported as "not returned again", since a reorg that dropped it and a
  lagging node look the same from one response.
- **Idempotent writes**: every table uses insert-or-ignore on a stable key, so re-reads and
  restarts never duplicate. Residual case: a reorg that re-includes a transaction with a
  different log index adds a second row in tables keyed by `(tx_hash, log_index)`, that is the SMEs
  ledger and the transferable-record events. Document tables are keyed by content. Confirmations
  make this unlikely, and the alert names the transaction. Rows are never deleted automatically
  on one node's word.
- **Tests** (`test/correctness.test.ts`, `test/chain.test.ts`, `test/profiles.test.ts`): restart
  mid-range, a lagging node with and without overlap, a reorg (moved and dropped logs), idle
  backoff then a burst through the chain loop, a refused range split to the provider's stated
  limit with no gap, Solana pagination with `until` across pages and a restart.
- **Health**: `GET /health` reports the reorg counters per EVM chain (`reorgs`, `missing`,
  `lastReorg`), next to the CU budgets (E).

## E. Daily CU budget per chain (`cu-budget.ts`)

- **What is counted**: every JSON-RPC request, before it is sent, at the price in the table
  above, on all three transports: the ethers providers (`FetchRequest.preflightFunc`, so a
  batch body is charged per method), the `@solana/web3.js` connections (their `fetch` option)
  and the Exchange JSON-RPC (wrapper). One meter per chain per process, shared by the Register
  sources, the Exchange source and the API's head reader of that chain.
- **Thresholds**: 80% logs one warning; 100% pauses the chain. Its loop (`runChainLoop`, or the
  Exchange `run`) stops ticking and sleeps in steps of at most 10 minutes until the next UTC
  day. A request issued anyway throws `BudgetPausedError` without reaching the network. That
  error is never retried as a rate limit, and it never shrinks the `eth_getLogs` range. The
  other chains are unaffected. At 00:00 UTC the counter resets and polling resumes.
- **Defaults** (profile `dailyCuBudget`, override `PROFILE_<FAMILY>_DAILY_CU_BUDGET`, 0 = off):
  sized from F2, several times the expected spend, so only a runaway stops a chain.
- **Health**: `/health` returns `budgets` (per chain: day, budget, used, percent, paused,
  resumesAt, calls, CU and calls per method) and `reorgs`. It always answers 200: a failing
  health check would make Railway restart the replica, which would reset the counters.
- **Limits, deliberate**: the counter is in memory. A restart starts the day at zero, so a crash
  loop can spend up to one budget per restart, and each replica counts only its own requests
  (the Register loops run on every replica, the Exchange only on the lease holder). The
  dashboard stays the authority for the team total. Persisting the counter would need a
  table (a migration) and cross-replica coordination for a guard that, at the defaults, sits
  well above the expected spend. The counter also counts requests to a non-Alchemy URL at
  Alchemy's price, which only makes the guard stricter there.
- **Tests** (`test/cu-budget.test.ts`): CU per method and batch parsing; the warning at 80%, once;
  the pause at 100% and the request that is never sent; one chain paused while another keeps
  ticking through the real chain loop; resuming at 00:00 UTC with an injected clock;
  `withBackoff` and `fetchAdaptive` not retrying or shrinking on a spent budget; the ethers,
  web3.js and Exchange JSON-RPC wiring against a local mock server; the `/health` fields, and
  `/health` staying 200 when the extra fields fail.
