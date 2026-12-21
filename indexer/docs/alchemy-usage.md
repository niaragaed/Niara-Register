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
| | sleep | 30 s (`POLL_INTERVAL_MS`) | | `index.ts:359`, `config.ts:146` |
| `sepolia-v2` | `eth_blockNumber` | every cycle | — | `v2.ts:275` |
| | `eth_getLogs` | every cycle with a new safe block | checkpoint + 1 → latest − 5, chunks of 500; addresses: SignatureRegistryV2, V3, TransferableRecordRegistry | `v2.ts:296-305`, `config.ts:294-295` |
| | `eth_getBlockByNumber` | per block with a transferable-record event | — | `v2.ts:250` |
| | sleep | 30 s (`POLL_INTERVAL_MS`) | | `index.ts:164`, `config.ts:119` |

Two loops on the same chain read the same head and send two `eth_getLogs` per 30 s.

### HyperEVM testnet: `HYPEREVM_RPC_URL` (Alchemy since about 2026-12-01). 2 loops

| Loop | Call | When | Range / filter | Code |
|---|---|---|---|---|
| `hyperevm-testnet-assinaturas` | `eth_blockNumber` | every cycle | — | `evm-signatures.ts:124` |
| | `eth_getLogs` | per **10-block** range, 4 at once, up to 30 ranges per cycle, 1 s between rounds | checkpoint + 1 → latest − 2; address RegistroAssinaturas | `evm-signatures.ts:127-142`, `parallel-scan.ts:53-115`, `config.ts:255-260` |
| | sleep | 30 s (`HYPEREVM_POLL_INTERVAL_MS`) when up to date | | `index.ts:234`, `config.ts:61` |
| `hyperevm-testnet-v2` | `eth_blockNumber` | every cycle | — | `v2.ts:275` |
| | `eth_getLogs` | per **10-block** range, 4 at once | checkpoint + 1 → latest − 2; addresses V2, V3, ETR | `v2.ts:277-294`, `config.ts:331-335` |
| | `eth_getBlockByNumber` | per block with an ETR event | — | `v2.ts:250` |
| | sleep | 30 s (`POLL_INTERVAL_MS`) | | `index.ts:164` |

A refused or timed-out range is halved and retried (`chunking.ts:203-231`,
`parallel-scan.ts:93-111`). A 429 waits 1 s, 2 s, 4 s and so on, up to 6 attempts
(`rate-limit.ts:40-58`).

### Solana devnet. Exchange source on Alchemy, 3 Register loops on `SOLANA_RPC_URL`

| Loop | Call | When | Code |
|---|---|---|---|
| `exchange-solana-devnet` (`EXCHANGE_SOLANA_RPC_URL`) | `getSlot` (finalized) | every cycle | `exchange-solana.ts:131` |
| | `getSignaturesForAddress` (limit 1000, `before` pagination down to the cursor slot) | every cycle | `exchange-solana.ts:45-70` |
| | `getTransaction` | per new signature | `exchange-solana.ts:86` |
| | `getAccountInfo` | per mint, first time seen | `exchange-solana.ts:75` |
| | sleep | 30 s (`EXCHANGE_SOLANA_POLL_INTERVAL_MS`) | `exchange.ts:93`, `exchange-config.ts:173` |
| `solana-assinaturas`, `solana-v2` (same program, two loops), `pmes-solana` | `getSignaturesForAddress` (limit 1000, down to the checkpoint slot) | every cycle, each loop | `solana.ts:199-219`, `v2.ts:463-480`, `pmes-solana.ts:230` |
| | `getTransaction`, `getAccountInfo` | per new signature / event | `solana.ts:222,232`, `v2.ts:483,500`, `pmes-solana.ts:246,364` |
| | sleep | 30 s (`SOLANA_POLL_INTERVAL_MS`, `PMES_SOLANA_POLL_INTERVAL_MS`) | `index.ts:256,179,274` |

The public API's `GET /v1/networks` also reads `getSlot` (Solana) or the finalized block (EVM) for
each Exchange network, cached for 30 s, only when someone opens the page (`exchange-head.ts:15-54`).

### Other EVM networks (Base Sepolia, Robinhood, Tempo) and Exchange EVM sources

These use the same code as HyperEVM, with chunks of 200, 2000 and 5000. Each network has 2 Register
loops, plus one Exchange loop per network with `eth_getBlockByNumber("finalized")` and `eth_getLogs`
over 2 addresses and 2 topics (`exchange-evm.ts:49,189`). None of them shows on the Alchemy
dashboard, so their RPCs are not this Alchemy app (see [Gaps](#gaps-and-findings)).

### Cursors and restarts

- Every source keeps its cursor in `registro_checkpoints` (`db.ts:225` read, `db.ts:242` upsert;
  Exchange: `exchange-db.ts:147,153`). It is saved after every range (`evm-signatures.ts:117`,
  `v2.ts:269`), every batch (`indexer.ts:382`), or at the end of a Solana cycle (`solana.ts:275`).
- On restart each source reads its cursor back (`indexer.ts:519-524`, `evm-signatures.ts:79`,
  `v2.ts:237`, `solana.ts:195`, `exchange-solana.ts:42`) and resumes there: **no rescan**. What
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
  (`index.ts:164,234`) and runs 4 ranges at once.
- This is an inference from the arithmetic and the code. Railway's logs for Dec 1–2 would
  confirm it with the `blocks/s, N blocks behind, ETA` lines (`parallel-scan.ts:134-139`).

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

> Gaps 1 and 2 are closed by the Alchemy-only guard (`rpc-guard.ts`, README "RPC variables"):
> the public defaults are gone, and a Register or Exchange source whose URL is not its network's
> Alchemy endpoint logs `rpc_not_alchemy` (host only) and does not start. The line references
> below are to the code as it was when this was written.

1. **The Register's own Solana loops are not on this Alchemy app.** `getSignaturesForAddress`
   and `getSlot` have the same call count (2,711/day, one 31.9 s loop). Only
   `exchange-solana.ts:131` plus `:51` call both once per cycle. The three Register Solana loops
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
- **Shared, persisted count** (migration 018, `indexer_cu_usage`): one row per (chain, UTC day,
  method). Each replica sends its charges every 10 s, at startup (a read before the first
  request) and at shutdown through `indexer_cu_add`, an atomic insert-or-increment that
  returns every chain's day and month totals across replicas. A meter's `used` is that shared
  total plus its own unsent and in-flight charges. A restart or another replica continues the
  same day's count, and every replica pauses on the shared total. Charges since the last flush
  (at most 10 s) are lost only if the process is killed without SIGTERM. Without the table, the
  replica counts in memory and retries.
- **Health**: `/health` returns `budgets` read from the table (all replicas, per method), with
  each chain's budget and pause state, plus `indexer` (lease) and `reorgs`. It always answers
  200: a failing health check would make Railway restart the replica.
- The meter also counts requests to a non-Alchemy URL at Alchemy's price.
- **Tests** (`test/cu-budget.test.ts`): CU per method and batch parsing; the warning at 80%, once;
  the pause at 100% and the request that is never sent; one chain paused while another keeps
  ticking through the real chain loop; resuming at 00:00 UTC with an injected clock;
  `withBackoff` and `fetchAdaptive` not retrying or shrinking on a spent budget; the ethers,
  web3.js and Exchange JSON-RPC wiring against a local mock server; the `/health` fields, and
  `/health` staying 200 when the extra fields fail.

## F. Projection and push alternatives

All figures are CU per day from the per-call prices above, with these per-tick costs
(after C):

- EVM Register tick: one `eth_blockNumber` (10) + one `eth_getLogs` (60) = **70**, whatever the
  number of sources on the chain. A tick with no new safe block sends no `eth_getLogs` (10).
- EVM Exchange tick: `eth_getBlockByNumber("finalized")` (20) + `eth_getLogs` (60) = **80**.
- Solana Register tick: 3 × `getSignaturesForAddress` (40) = **120**: `solana`, `solana-v2`
  and `pmes-solana` each ask once, and `until` makes an idle answer an empty page.
- Solana Exchange tick: `getSlot` (20) + `getSignaturesForAddress` (40) = **60**.
- Per event, on top: `eth_getBlockByNumber` (20) per EVM block with events that needs a
  timestamp, `getTransaction` (40) per new Solana signature, `getAccountInfo` (10) per new mint.

Ticks per day: idle at the testnet ceiling (300 s) 288; at the testnet base (30 s, an event
every tick) 2,880; mainnet 4 s / 8 s → 21,600 / 10,800; Ethereum mainnet 12 s / 24 s → 7,200 /
3,600. "Idle" means no events, so the interval sits at the ceiling. "Busy" means events in
every tick, so the interval stays at the base.

### F1. Before → after → mainnet

| Chain | Before (dashboard, Dec 3–19) | After, testnet, idle | After, testnet, busy bound | Mainnet profile, polling (idle – busy) | Mainnet, WebSocket trigger + 5 min poll (F3) |
|---|---|---|---|---|---|
| Ethereum Sepolia / mainnet | 0.40M | 20.2k | 202k | 0.25M – 0.50M | 20.2k + ~110/event |
| HyperEVM | 1.26M | 20.2k (+23.0k when the Exchange source is on) | 202k (+230k) | 1.62M – 3.24M | 43.2k + ~120/event |
| Solana (Register + Exchange) | 0.17M (Exchange only on Alchemy) | 17.3k on Alchemy today; 51.8k once the Register loops are | 518k | 1.94M – 3.89M | 51.8k + ~200/transaction |
| Base | ~0 (not this app; 18k over 19 days, likely the Wallet) | 43.2k once on Alchemy | 432k | 1.62M – 3.24M | 43.2k + ~120/event |
| Robinhood | not on Alchemy | 43.2k once on Alchemy | 432k | 1.62M – 3.24M | 43.2k + ~120/event |
| Tempo | not on Alchemy | 43.2k once on Alchemy | 432k | 1.62M – 3.24M | 43.2k + ~120/event |
| **Total** | **1.83M/day ≈ 55M/month** | **57.6k/day ≈ 1.7M/month** on today's Alchemy set (Sepolia, HyperEVM Register, Exchange Solana); **222k** with every chain on Alchemy and the Exchange HyperEVM source off, **245k** with it on | 2.4M/day, only if every chain had events every 30 s all day (the budgets of F2 stop that first) | **8.7M – 17.4M/day ≈ 260M – 520M/month** (about $130 – $250 a month at $0.50 per 1M CU up to 300M, $0.45 after) | **≈ 0.25M/day + events** |

- Today's Alchemy set falls from 1.83M to about 0.06M CU/day (−97%). HyperEVM alone falls
  from 1.26M to 20k: the 10-block range was the cost, not the polling.
- The Register's target, under 0.3M CU/day, holds with every chain on Alchemy (222k to 245k).
  An event resets a chain to 30 s, and climbing back to 300 s takes 4 ticks, so each burst of
  activity adds about 300 CU over idle.
- Written for R1, when the Register loops ran on every replica (with 2 replicas, double the
  Register part of every figure). Since R1b they run only on the holder of the
  `register-indexer` lease, like the Exchange, so the figures hold for any replica count.
- Not in the table: the public API's head reader (`GET /v1/networks`) calls the head once per 30 s
  per network while someone keeps the page open. That is at most 2,880 × 20 = 57.6k/day per
  network, and it is charged to the same budget (E).

### F2. Default daily budgets (R1; superseded by G)

These were R1's first defaults. R1b replaced them with budgets derived from the monthly
envelope (G), so that a busy testnet day does not pause a chain.

| Profile | Chain | Budget | Expected | Headroom |
|---|---|---|---|---|
| `testnet` | each EVM chain | 100,000 | 20.2k (Register) – 43.2k (with Exchange), idle | about 2.3× – 5×; a runaway like the old HyperEVM 1.26M/day stops within about 2 hours |
| `testnet` | Solana | 150,000 | 51.8k idle | about 3× |
| `mainnet` | Ethereum | 750,000 | 0.25M – 0.50M | 1.5× the busy bound |
| `mainnet` | Base, Robinhood, HyperEVM, Tempo | 4,000,000 | 1.62M – 3.24M | 1.2× the busy bound |
| `mainnet` | Solana | 5,000,000 | 1.94M – 3.89M | 1.3× the busy bound |

On testnet the sum is 650k/day (19.5M a month) with every chain on Alchemy, and 350k on today's
set: even every chain at its ceiling leaves most of the 50M monthly limit to the Wallet. The
trade-off: an EVM testnet chain that has events every 30 s for more than about 5 hours (12 on
Sepolia, which has no Exchange source) reaches its budget and waits for the next UTC day. For a
load test, raise `PROFILE_<FAMILY>_DAILY_CU_BUDGET` for that run. The mainnet budgets sit above
the busy bound, because there a real activity peak must not pause indexing. They only catch a
runaway.

### F3. WebSockets and webhooks against polling

Alchemy prices, from the compute-unit cost page and the pricing page (read 2026-12-20):

- **WebSocket subscriptions** (`eth_subscribe` "logs", Solana `logsSubscribe`): `eth_subscribe`
  costs 10 CU per call, and what the subscription delivers is billed by bandwidth, **0.04 CU per
  byte**. A log notification of about 1,000 bytes costs about 40 CU. Solana's WebSocket table on
  the same page lists ".0002" per byte, which contradicts the general 0.04 figure. Budget with
  0.04 until Alchemy confirms. Limits: 2,000 connections (paid tiers), 1,000 subscriptions per
  connection. Alchemy documents a Solana devnet WebSocket endpoint
  (`wss://solana-devnet.streaming.alchemy.com/v2/<key>`) and a Sepolia one. **No HyperEVM
  testnet WebSocket support was found in the docs.**
- **Custom Webhooks**: billed by bandwidth too, 0.04 CU per byte, so the same ~40 CU per event.
  One network per webhook, and chain support is listed on the dashboard's Chains page; it is not
  confirmed for HyperEVM testnet, Robinhood or Tempo. Webhooks need a public HTTPS endpoint on
  the indexer, signature verification on every delivery, and routing to the right replica.
- **Polling** (this indexer): 70 – 80 CU per EVM tick and 60 – 120 per Solana tick, whether or not
  anything happened. Pay As You Go: $0.50 per 1M CU up to 300M a month, $0.45 after, throughput
  10,000 CU/s. The Free tier is 30M CU a month.

What push changes:

| | Polling (testnet profile) | Polling (mainnet profile) | WebSocket trigger + slow poll | Webhooks + slow poll |
|---|---|---|---|---|
| Idle cost per EVM chain | 20 – 43k/day | 1.6 – 3.2M/day | 20 – 43k/day (the slow poll) + ~0 | same as WebSocket |
| Cost per event | ~0 extra (it rides a tick) | ~0 extra | ~40 (notification) + one 70 – 80 CU tick | ~40 + one tick |
| Latency | 30 s – 5 min + confirmations | 4 – 8 s + confirmations | confirmations only | confirmations + delivery |
| Gaps (disconnect, missed delivery) | none: the cursor reads every range | none | filled by the slow poll from the cursor | filled by the slow poll |
| Reorgs | confirmations + overlap audit | same | notifications arrive at the head (`removed: true` on a reorg); the confirmed range is still read by the poll | same |
| New surface | none | none | one outbound connection per chain | a public inbound endpoint, signature checks, replica routing |
| Availability for our chains | all | all | Sepolia and Solana devnet documented, HyperEVM testnet not | per dashboard, unconfirmed for three testnets |

**Recommendation: WebSocket subscriptions as a trigger, with polling kept as the source of
truth, adopted together with the `mainnet` profile.** One `eth_subscribe("logs")` per EVM chain
over the same addresses, and one `logsSubscribe` per Solana program (the Register, PMEs and
Exchange programs). A notification never writes anything. It only schedules that chain's
normal tick for when the event's block is `confirmations` deep, and that tick does the work with
the confirmed `eth_getLogs`, overlap, reorg audit and idempotent writes it already has. The
adaptive poll stays on at the testnet ceiling (5 min) as the gap filler after a disconnect,
a missed notification or a restart. The cursor makes the fill exact. On mainnet this costs 20k –
52k CU/day per chain plus about 110 – 200 per event, against 1.6M – 3.9M for 4 s polling, and the latency
falls to the confirmation depth. Webhooks cost the same per event, but they need an inbound
public endpoint and carry less certain chain support, so they are not recommended.

On testnet keep plain polling for now. Push would save at most the idle 57.6k CU/day of today's set
(about $0.90 a month), HyperEVM testnet has no documented WebSocket endpoint, and the budget
already caps a runaway. The trigger is worth building when the first chain moves to mainnet,
because that is where polling at 4 s would cost $130 – $250 a month.

## G. Budgets from the monthly envelope (R1b, `cu-plan.ts`)

**The envelope.** The Alchemy plan gives 50M CU per month to the whole team: the Register
indexer, the Niara Wallet and, later, the Exchange engine (a separate service). Reserves come
off first:

| | CU per month | Why |
|---|---|---|
| Envelope | 50,000,000 | the plan (`CU_MONTHLY_ENVELOPE`) |
| − Niara Wallet | 5,000,000 | the dashboard shows about 0.04M over Dec 1–19 (48.08M total − 48.04M Register), about 0.07M a month; reserved about 70× for growth (`CU_RESERVE_WALLET`) |
| − Exchange engine | 15,000,000 | not deployed yet, workload unknown; reserved generously (`CU_RESERVE_EXCHANGE_ENGINE`) |
| − Safety margin | 5,000,000 | up to 10 s of unflushed charges per replica, methods Alchemy prices differently than our table, local runs with the same key (`CU_RESERVE_SAFETY`) |
| **= Register allocation** | **25,000,000** | about 806k CU a day on average, every chain and replica |

**The busy day.** Simulation agents produce an event every few seconds. Modelled as one event
every 5 s on every source of the chain, each in its own block or transaction (no caching
between events). The poll then stays at its 30 s base all day:

| Chain | Polling: 2,880 ticks × CU per tick | Events: 17,280 × CU per event | Busy day | Daily budget = min(1.5 × busy day, 25M / 5) | Busy day / budget |
|---|---|---|---|---|---|
| Sepolia (Register) | × 70 = 201,600 | × 20 (`eth_getBlockByNumber`) = 345,600 | 547,200 | 850,000 | 64% |
| Base Sepolia, Robinhood, HyperEVM, Tempo (Register + Exchange) | × 150 = 432,000 | × 40 (one block read each side) = 691,200 | 1,123,200 | 1,700,000 | 66% |
| Solana devnet (Register + Exchange + Wallet) | × 220 = 633,600 | × 170 (`solana` and `solana-v2` both `getTransaction` 2 × 40, `getAccountInfo` 10, Exchange `getTransaction` 40, Wallet `getTransaction` 40) = 2,937,600 | 3,572,640 (with the Wallet program guard's fixed 1,440) | 5,000,000 (the cap) | 71% |
| Every chain at once | | | 8,612,640 | 12,650,000 | |

1.5× keeps a busy day under the 80% warning. The 25M / 5 cap (no chain spends more than a
fifth of the month in one day) binds on testnet only for Solana since the Wallet source (R3), whose
busy day still stays at 71%, under the warning. It binds on every chain on the `mainnet` profile,
where 4 s polling makes every busy day exceed 5M (Ethereum, at 12 s: 1.3M).

**Why a monthly guard as well.** Every chain busy at once costs 8.6M CU a day, more than five
days of the whole team's envelope. No set of daily budgets can let a busy day through and also
add up to the month. So the Register's monthly allocation is what bounds the team, with
the shared counter (`indexer_cu_add` returns every chain's month total):

- warning at 80% of 25M, once a month;
- at 100%, every Register chain pauses until the 1st of the next UTC month. This is the last
  resort: the Wallet and the Exchange engine keep their reserves;
- a warning, once a UTC day, when the month's spend is more than 1.5× its pro-rata line. A
  runaway such as December's HyperEVM 1.26M CU/day stays under its new 1.7M daily budget, but
  this warning flags it within about a day.

**How much activity fits.** With every chain on Alchemy and idle, the Register spends about
258k CU a day (F1's 245k plus the Wallet source's 13k, below), 8.0M in a 31-day month, which
leaves about 17.0M of the allocation for activity. A busy day costs over idle about 0.53M on
Sepolia, 1.08M on each EVM chain with an Exchange source, and 3.51M on Solana. That is about 15
busy EVM-chain-days, or 4 busy Solana days, or 2 days of every chain busy at once, per month,
before the monthly guard pauses anything. The biggest single cost of a busy Solana day is fetching every Register transaction
twice (`solana` and `solana-v2` watch the same program). A shared per-tick transaction cache
would cut that 2,246,400 to about 1,555,200. That is noted for the mainnet work, not needed
inside this envelope.

### G1. The Niara Wallet source (R3, `wallet-solana.ts`, `wallet-guard.ts`)

The Register now also records every Niara Wallet transaction on Solana devnet (program
`62hYjo…XYSA`), in the Solana chain loop, under the same lease, meter, daily budget and monthly
allocation. Its CU are the Register's, not the `CU_RESERVE_WALLET` reserve (that reserve is the
Wallet app's own RPC use).

| | Calls | CU |
|---|---|---|
| Each tick | 1 × `getSignaturesForAddress` (finalized, `until` = newest processed signature, limit 1000) | 40 |
| Each successful transaction | 1 × `getTransaction` (failed signatures are skipped without one) | 40 |
| Each new mint without decimals or symbol in the transaction | `getAccountInfo` on the mint, and on its Metaplex metadata when the mint has no metadata extension; cached per process | 10 – 20 |
| Program guard, at start (each time the lease is taken) | 2 × `getAccountInfo` (program, ProgramData) | 20 |
| Program guard, every `WALLET_PROGRAM_CHECK_MS` (10 min) | 1 × `getAccountInfo` with a 45-byte `dataSlice` (the ProgramData header); a full read (20) only after an upgrade | 10, so 1,440 a day |

Projection, testnet profile:

| Wallet source | Per day | Per 31-day month |
|---|---|---|
| Idle (5 min poll: 288 ticks × 40, plus the guard's 1,440) | 12,960 | 0.40M |
| Busy bound (2,880 ticks × 40 + 17,280 transactions × 40 + 1,440) | 807,840 | (paused by the monthly guard long before) |

`cu-plan.ts` adds the tick (40), the event (40) and the guard (`WALLET_GUARD_CU_PER_DAY`, as the
`fixed` line of the Solana cost model): the Solana busy day goes from 2,764,800 to 3,572,640 CU and
its daily budget from 4,150,000 to 5,000,000 (the allocation / 5 cap). `test/cu-plan.test.ts`
and `test/wallet.test.ts` pin these numbers (an idle tick is 40 CU, a day of guard rechecks
1,440).
