# Deploying R2 (both NiaraSettlement contracts on every EVM chain)

What ships: the Exchange settlement source reads several NiaraSettlement contracts per
EVM chain, each from its own start block (`EXCHANGE_<P>_SETTLEMENTS`, format in the
README, "Several settlement contracts per network"). The retired contract's history stays
indexed, and trades from the redeployed contract are added once the Exchange wires it.

- **No migration.** `exchange_settlements.contract_address` exists since migration 016.
  The per-contract checkpoints are new `registro_checkpoints` rows,
  `fonte = 'exchange-<network>@<address>'`, and need no schema change.
- **No new secret.** RPC URLs, `_CASHBACK_DISTRIBUTOR`, `_SETTLEMENT` and `_START_BLOCK` stay
  as they are.
- **Where it deploys from:** the same as R1b (docs/deploy-r1b.md). Railway project
  `niara-register`, service `Niara-Register`, root `/indexer`, branch `main`. The R2 commits
  sit on `r1-cu-reduction` after 46f64c3, so merging that branch into `main` deploys them.

## Values per chain (with evidence)

Source: `C:\Users\henri\niara-contracts` at `477b109`. `broadcast/` is gitignored there, so
the evidence is the local `run-latest.json` files below plus the transaction hashes, which
anyone can look up on the chain's explorer. Every receipt listed has `status 0x1`.

Note: the niara-contracts README still lists the redeploy addresses under "PLANNED". The
broadcast receipts show that phase 1 ran on 2026-12-19 on all three chains. Its README needs
an update, in that repository.

| Chain | Contract | Address | CREATE block | CREATE transaction | File |
|---|---|---|---|---|---|
| Base Sepolia (84532) | NiaraSettlement, **retired** | `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F` | 59342270 | `0x382175c214bc6aeeef0f371e630e7587140ccf962a4762818cef3b8025aeff1c` | `broadcast/Deploy.s.sol/84532/run-latest.json` |
| | NiaraSettlement, **new** | `0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE` | 73630354 | `0x00320b9ed188e4e5a83cb4fa03f5b00126c86f3e2ef750d8667db800a0829cc2` | `broadcast/RedeploySettlement.s.sol/84532/run-latest.json` (run of 2026-12-19 02:39 UTC) |
| Robinhood Chain testnet (46630) | NiaraSettlement, **retired** | `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F` | 153889914 | `0x38c417247e4dceee75506da2c59278cb21d3f7a606219d31903eb6169f534a23` | `broadcast/Deploy.s.sol/46630/run-latest.json` |
| | NiaraSettlement, **new** | `0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE` | 166711699 | `0xe2b932053d1ab7b55657ef18334a9358148d28a4371a50ca630140030e164980` | `broadcast/RedeploySettlement.s.sol/46630/run-latest.json` (2026-12-19 10:01 UTC) |
| Tempo Moderato (42431) | NiaraSettlement, **retired** | `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F` | 44456032 | `0x9f8ebcea75cb8cf4627736b6ab4f937b6d97651e6d674074233026e7cfad953e` | `broadcast/Deploy.s.sol/42431/run-latest.json` |
| | NiaraSettlement, **new** | `0x1cdc41ce1b19cB2dabD07d1e413AC5736782c33F` | 49799524 | `0x3ee0889167eba6bd4625d264b2f310a38d6a9699ca901ed9ec537a6b858d2883` | `broadcast/RedeploySettlement.s.sol/42431/run-latest.json` (2026-12-19 19:53 UTC) |
| all three | CashbackDistributor, **unchanged** | `0x4b10fF1a44Aca4118F75b1f326cC2EE46b73ADD4` | | | `Deploy.s.sol` receipts. The redeploy only proposes `SETTLEMENT_ROLE` for the new contract on it (`proposeGrantRole` to `0x4b10…`) |
| HyperEVM testnet (998) | none | | | | `broadcast/Deploy.s.sol/998/` has only `dry-run/` |

The retired start blocks are the ones already on Railway as `_START_BLOCK` (README table of
2026-11-25). The redeploy also created a new P2PEscrow (`0x003134CA…51d7` on Base and
Robinhood, `0x3F1C65FD…1ad5` on Tempo). The Register reads no P2PEscrow event, so it needs
no variable.

### The variables to add (Railway → `Niara-Register` → Variables)

```
EXCHANGE_BASE_SEPOLIA_SETTLEMENTS=0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F:59342270,0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE:73630354
EXCHANGE_ROBINHOOD_SETTLEMENTS=0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F:153889914,0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE:166711699
EXCHANGE_TEMPO_SETTLEMENTS=0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F:44456032,0x1cdc41ce1b19cB2dabD07d1e413AC5736782c33F:49799524
```

- **Keep** `EXCHANGE_<P>_SETTLEMENT` (`0x14C6…0B6F`) and `EXCHANGE_<P>_START_BLOCK`. Once the
  list is set they are no longer read for scanning. `_SETTLEMENT` still tells the indexer which
  address the existing network cursor covered, so the retired contract resumes there instead
  of re-reading its history (about 3,300 `eth_getLogs`, about 200k CU, if it were removed
  before R2 first ran).
- **No end block for the retired contracts.** Once phase 2 revokes its distributor role, the
  old contract cannot emit `Settled` again (every `settle` reverts; niara-contracts README,
  "Redeploying NiaraSettlement"). Keeping its address in the array costs nothing (see the CU
  section). If you want one anyway, add it after phase 2: `:<block>` = the block of the phase-2
  transaction that revoked the old contract's `SETTLEMENT_ROLE` on the distributor
  (`broadcast/RedeploySettlement.s.sol/<chain>/executeRedeploy-latest.json`).
- **HyperEVM**, once its v1 deployment is broadcast (no variable today, the source stays off):
  `EXCHANGE_HYPEREVM_SETTLEMENTS=<NiaraSettlement>:<its CREATE block>` from
  `broadcast/Deploy.s.sol/998/run-latest.json`, plus `_CASHBACK_DISTRIBUTOR`, `_RPC_URL`
  (Alchemy) and `EXCHANGE_HYPEREVM_ENABLED=1`. The addresses in the niara-contracts plan are
  PLANNED and depend on the deployer's nonce: take them from the receipts only.

## Order, relative to the Exchange's E4d window

The new contract emits nothing until phase 2 (`executeRedeploy`) grants its roles: the
operator's `SETTLEMENT_OPERATOR_ROLE` and the distributor's `SETTLEMENT_ROLE`. From phase 2
on, every trade settles through the new address. So the variables go in **before phase 2 on
each chain**.

Before step 1, write down the current Exchange variables (`EXCHANGE_*`), so the rollbacks can
put them back.

### 1. Deploy the R2 code, variables unchanged

Merge into `main` (with R1b if it is not merged yet; its deploy order comes first).

Checks, on the active replica's logs and in the SQL editor of `niara-register-dev`:

- `[exchange] base-sepolia: NiaraSettlement 0x14c6…0b6f from 59342270 (EXCHANGE_BASE_SEPOLIA_SETTLEMENT), CashbackDistributor 0x4b10…, finalized`,
  and the same for Robinhood and Tempo.
- Each chain gets a contract checkpoint equal to its network cursor:

  ```sql
  select fonte, ultimo_bloco, atualizado_em from registro_checkpoints where fonte like 'exchange-%' order by fonte;
  -- exchange-base-sepolia and exchange-base-sepolia@0x14c6f9ded6c97f67149b4305c57331f9d3820b6f: same block (and so on per chain)
  ```

**Rollback:** redeploy the deployment that was live before step 1 (Railway → Deployments). It
reads the network cursor only, and that cursor has the same meaning as before. The
`…@0x14c6…` rows are ignored; delete them if you like
(`delete from registro_checkpoints where fonte like 'exchange-%@%';`).

### 2. Set the three `_SETTLEMENTS` variables, before phase 2

One staged change in Railway, so one redeploy.

Checks:

- Startup: `NiaraSettlement 0x14c6… from 59342270; 0xfdef… from 73630354 (EXCHANGE_BASE_SEPOLIA_SETTLEMENTS)`.
- Once per chain: `contract 0xfdef… has no checkpoint yet: read from block 73630354 (N blocks below the network cursor)`.
  The new contract is read from its deploy block (the catch-up below). While that runs,
  `GET /v1/networks` shows a larger `lag` and a lower `lastSynced` for that chain. Both return
  to normal within a few cycles.
- `GET /v1/networks`: each EVM chain has two entries in `contracts`, and `contract` is the new
  address.
- SQL: `exchange-<network>@<new address>` reaches `exchange-<network>`. No new settlement row
  is expected yet: the new contract cannot settle before phase 2.

If a chain's phase 2 already happened when this step runs, nothing is lost. The catch-up
reads the new contract from its deploy block, and the trades appear when it finishes.

**Rollback (before phase 2):** delete the three `_SETTLEMENTS` variables. The single
`_SETTLEMENT` takes over, and the old contract resumes from its own checkpoint. The new
contract emitted nothing, so there is nothing to undo; its checkpoint row is harmless.

**Rollback (after phase 2):** do not delete the list: that would stop reading the new
contract. If the R2 code itself has to go, set `EXCHANGE_<P>_SETTLEMENT` to the new address on
each chain that went through phase 2, then redeploy the pre-R2 deployment. It resumes from the network
cursor, which is the lowest checkpoint, so nothing after it is skipped. It reads only the new
address, and the old one can no longer settle.

### 3. Exchange E4d, phase 2 (the Exchange's step, not this repository's)

On each chain, after step 2's checks are green there.

### 4. After phase 2, per chain

The first trade appears with the new address:

```sql
select network, contract_address, count(*), max(block_number) from exchange_settlements
where network in ('base-sepolia', 'robinhood-testnet', 'tempo-testnet') group by 1, 2 order by 1, 2;
```

Old rows keep `0x14c6…`. New rows have the new address and start after the phase-2 block.
The site's `/global-registry/{network}/{tx}` already shows each row's own contract.

## CU impact

- **Steady state: unchanged.** Each range is still one `eth_getLogs`, now with an address
  array (retired + new + distributor). The cost model charges a flat 60 CU per call whatever
  the addresses (`cu-plan.ts`, docs/alchemy-usage.md), and the head read per cycle is
  unchanged. The extra checkpoint rows are a Supabase write in the same upsert, not RPC.
- **One-off catch-up at step 2.** The new contract is read from its deploy block up to the
  network cursor, at 10,000 blocks per call. Per day between the deploy (2026-12-19) and step
  2, using the block times of profiles.ts:

  | Chain | Blocks/day | `eth_getLogs`/day of delay | CU/day of delay |
  |---|---|---|---|
  | Base Sepolia (2 s) | 43,200 | 5 | 300 |
  | Robinhood (~250 ms) | ~345,600 | 35 | 2,100 |
  | Tempo (~0.5 s) | ~172,800 | 18 | 1,080 |

  Example: step 2 on 2026-12-23, about 4 days after the deploy, costs about 14k CU in total
  (plus a 20 CU head read per cycle). That is under 1% of one chain's 1.7M daily budget and
  0.06% of the 25M monthly Register allocation.
- **Step 1:** no extra call.
