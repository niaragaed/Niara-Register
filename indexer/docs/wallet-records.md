# Niara Wallet records: every field and its on-chain source

`wallet_records` (migration 019) holds one row per invocation of the Niara Wallet program in a
successful transaction. The indexer reads each row from the chain (getTransaction, commitment
`finalized`) and nothing else: no Wallet database, no Wallet API. The vendored IDL
(`indexer/vendor/niara-wallet/niara_wallet.json`, niara-wallet b132c8d) decodes it. The program
source cited below is niara-wallet `programs/niara_wallet/src` at that commit.

**Never in a record, because it is not on-chain:** contacts (end-to-end encrypted on the user's
devices), KYC or KYB data, e-mail, phone, device names, charge labels and messages (only their
hash is on-chain), fiat values, anything typed in the Wallet app that the program does not store.

## Columns

| Column | On-chain source |
|---|---|
| `network` | The chain read (`solana-devnet`). |
| `signature` | `transaction.signatures[0]`. |
| `ix_index` | Position of the top-level instruction in `transaction.message.instructions`. |
| `inner_index` | `-1` for a top-level instruction of the program; otherwise the position of the call in `meta.innerInstructions[ix_index]` (the program was called by another program). |
| `slot`, `block_time` | `slot`, `blockTime` of the transaction. |
| `testnet` | `true` for every testnet (Solana devnet, Base Sepolia, Robinhood Chain Testnet, HyperEVM Testnet, Tempo Testnet). The page shows **TESTNET** on every such row. |
| `program_id` | The program's address (the IDL's `address`, checked by the program guard). |
| `instruction` | The IDL instruction whose 8-byte discriminator starts the instruction data; `unknown` when none matches. |
| `action` | `execute` / `execute_proposal`: the `WalletAction` variant in the instruction arguments (`actions.rs`). |
| `kind`, `categories` | Derived from `instruction`, `action` and the events (table below). |
| `wallet` | The instruction's `wallet` account (the Wallet PDA `["wallet", id]`). For `create_wallet`, `WalletCreated.wallet`. For `pay_charge` (no wallet account), `ChargePaid.wallet`. Null for program configuration. |
| `from_address`, `to_address` | Money movements only (below). |
| `agent` | The agent key: the `agent` signer account (`agent_transfer`, `agent_pay_charge`), `execute_proposal`'s `origin` argument, `ChargeCreated.creator` / `ChargeRevoked.by` when `creator_kind` / `by_kind` is 1 (agent), or the `agent` field of `AddAgent` / `UpdateAgentLimits` / `RevokeAgent`. |
| `by_agent` | `true` when an agent initiated the record: `agent_transfer`, `agent_pay_charge`, `execute_proposal` (`AgentProposalExecuted`), `create_charge` / `revoke_charge` with kind 1 (`state.rs charge_by::AGENT`). |
| `mint` | The `mint` account or the action's / event's `mint` field; null with an amount = SOL. |
| `amount` | The instruction's `amount` / `lamports` argument (u64, base units); for a revoked charge, `ChargeRevoked.amount`. |
| `decimals` | `TransferToken.decimals` (the owners signed it, `transfer_checked` enforces it); else the transaction's own `pre/postTokenBalances[].uiTokenAmount.decimals` for that mint; else the mint account (`getAccountInfo`, jsonParsed); 9 for SOL. |
| `symbol` | The mint's Token-2022 metadata extension, else its Metaplex metadata account (`["metadata", metaqbxx…, mint]`); `SOL` for lamports; null when the mint has neither. The Wallet app's display names (US$, €, R$) are app configuration, not on-chain, and are not used. |
| `reference` | The `reference` account / argument (Solana Pay reference key). |
| `details` | Kind-specific fields (below), all from the arguments or events. |
| `args`, `accounts`, `events` | The decoded instruction arguments, its accounts by IDL name, and the events it emitted, as read (audit trail; not shown on the page). |

## Kinds and categories

Categories follow the Wallet app (`app/src/lib/activity-view.ts`, W6f): **Statement** = money in or
out, **Charges** = a charge's life, **Agent** = an agent acted or was configured, **Account** = the
rest of the wallet's settings. A row can be in several categories.

| Instruction (action) | `kind` | Categories | `from_address` → `to_address` | `details` (source) |
|---|---|---|---|---|
| `create_wallet` | `wallet_created` | account | — | `passkey` (argument `pubkey`, the first device's P-256 key) |
| `execute(TransferSol)` | `transfer` | statement | `wallet` → `recipient` | `nonce`, `approvals` (`OwnerActionExecuted`) |
| `execute(TransferToken)` | `transfer` | statement | `wallet` → `recipient` (owner of the destination account) | as above |
| `execute(PayCharge)` | `charge_paid` | statement, charges | `wallet` → `recipient` | `charge`, `label_hash`, `path`, `created_at`, `paid_at` (`ChargePaid`) |
| `execute(CreateCharge)` | `charge_created` | charges | — (`to_address` = the charged wallet) | `charge` (`ChargeCreated`), `label_hash`, `created_by: owner` |
| `execute(RevokeCharge)` | `charge_revoked` | charges | — | `charge`, `label_hash`, `revoked_at` (`ChargeRevoked`) |
| `execute(AddAgent)` | `agent_added` | agent | — | `limits` (mints with `max_per_payment` / `daily_cap`, recipients, `expires_at`) |
| `execute(UpdateAgentLimits)` | `agent_renewed` when the limits are the same and `expires_at` is later than the agent's previous limits (the newest earlier add / update record of that agent on that wallet), else `agent_limits_changed` | agent | — | `limits`, `previous_expires_at` |
| `execute(RevokeAgent)` | `agent_revoked` | agent | — | — |
| `execute(AddPasskey)` / `(RemovePasskey)` | `passkey_added` / `passkey_removed` | account | — | `passkey` (the device's public key; the device's name is not on-chain) |
| `execute(SetPolicy)` | `policy_changed` | account | — | `threshold`, `sol_daily_allowance`, `allowances` (per mint) |
| `execute(RegisterAlias)` / `(ReleaseAlias)` | `alias_registered` / `alias_released` | account | — | `handle` (lowercased, as `normalize_handle` stores it), `alias_account` |
| `execute(OpenChargeSession)` | `charge_session_opened` | account | — | `session` (`ChargeSessionOpened`), `expires_at` |
| `execute(ApproveDelegation)` | `delegation_approved` | account | — | `delegate`, `token_account`, `expires_at`, `delegation`; `amount` |
| `execute(Revoke)` | `delegation_revoked` | account | — | `token_account`, `delegate`, `delegation`, `reason` (`DelegationRevoked`) |
| `execute(Approve)` | `token_approval` | account | — | refused since phase 2b; kept for history |
| `execute_proposal(…)` | as the action above | the action's + **agent** | as above | `proposal: true`; `agent` = `origin` (`AgentProposalExecuted.agent`) |
| `agent_transfer` | `agent_payment` | statement, agent | `wallet` account → `recipient` argument | `day_index`, `spent_today` (`AgentTransfer`) |
| `agent_pay_charge` | `charge_paid` | statement, charges, agent | `wallet` account → `ChargePaid.wallet` | as `PayCharge`, `path: agent` |
| `pay_charge` | `charge_paid` | statement, charges | `ChargePaid.payer` (any signer) → `ChargePaid.wallet` | as `PayCharge`, `path: direct` |
| `create_charge` | `charge_created` | charges (+ agent when created by an agent) | — | `charge`, `label_hash`, `created_by` (`agent` / `session`), `creator` |
| `revoke_charge` | `charge_revoked` | charges (+ agent when revoked by an agent) | — | `charge`, `revoked_by`, `by`, `revoked_at` |
| `close_charge_session` | `charge_session_closed` | account | — | `session` account (the program emits no event) |
| `expire_delegation` | `delegation_expired` | account | — | `reason` (`expired` / `stale`), `delegate`, `delegation`, `at` |
| `init_config` / `update_config` | `program_config` | none (listed under All) | — | `chain_tag`, `admin`, `relying_parties` (the program's public passkey settings) |
| anything else | `unknown_instruction` | none | — | `discriminator`, `decode_error` |

`details.logs_truncated` marks a row whose transaction log was cut by the node (events emitted
with `emit!` after the cut are missing; the instruction data is complete). `details.log_events_dropped`
marks a row whose log frames did not line up with the instructions: no `emit!` event was attributed,
rather than risk giving one to the wrong record.

## What the page shows

- **Both sides of a money movement:** the paying side (`from_address`, amount with −) and the
  receiving side (`to_address`, amount with +). A record outside the Statement shows its wallet.
- **The Nia-Orb** (`public/wallet/nia-orb-icon.svg`, vendored from niara-wallet `design/`) on every
  side of every agent record: `by_agent`, or in the Agent category (the owner configured an agent).
- **"Agent of @user"** on the receiving side of a payment an agent made: `@user` is the payer's
  payment key at the record's slot, from that wallet's own `alias_registered` / `alias_released`
  records (the handle is stored in clear in the program's Alias account). Without one: "Agent of"
  the payer's short address. The paying side reads "Agent ‹agent key› for ‹payer›".
- **Amounts** in the asset's units (`amount` / 10^`decimals`, exact, the Register's currency
  format: at least two decimals, the language's separators) with the on-chain symbol; in base units
  when the decimals are unknown.
- **Dates** in the app's language, in São Paulo time (BRT), as every date in the Register.
- **The transaction link** to the network's explorer.
