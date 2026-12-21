import "./safe-log";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import { config } from "./config";
import * as db from "./db";
import { simulated } from "./db";
import { createIndexer } from "./indexer";
import { createSolanaIndexer, SOURCE_SOLANA } from "./solana";
import { createPmesSolanaIndexer, SOURCE_PMES_SOLANA } from "./pmes-solana";
import { createEvmSignatureIndexer } from "./evm-signatures";
import { createEvmV2Indexer, createSolanaV2Indexer, SOURCE_SOLANA_V2 } from "./v2";
import { Tokens } from "./tokens";
import { Connection } from "@solana/web3.js";
import { loadExchangeConfig } from "./exchange-config";
import { createExchangeDb } from "./exchange-db";
import { startExchangeIndexer } from "./exchange";
import { startApiServer } from "./exchange-api";
import { createHeadReader } from "./exchange-head";
import { logRpcSources, redactRpcUrl } from "./rpc-sources";
import { createRpcGate } from "./rpc-guard";
import { chainProfile, describeProfiles, profileName, type IndexedNetwork } from "./profiles";
import { createSharedEvmRpc, type SharedEvmRpc } from "./chain-rpc";
import { createChainTick, runChainLoop, type ChainParticipant } from "./chain-loop";
import { createBudgetRegistry, meteredFetch, meteredJsonRpc, rpcMethods } from "./cu-budget";
import { createJsonRpc } from "./exchange-rpc";
import { createLease, type Lease } from "./lease";
import { describeEnvelope, envelope } from "./cu-plan";
import { loadWalletConfig } from "./wallet-config";
import { createWalletDb } from "./wallet-db";
import { createWalletSolanaSource, type WalletSolanaSource } from "./wallet-solana";

// Entry point: wires the core (indexer.ts) to the real dependencies (Alchemy
// RPC, Supabase, the real clock) and runs the loop.

// One provider per EVM network, shared by all of that network's sources, and
// one SharedEvmRpc on top (chain-rpc.ts): one head read and one eth_getLogs per
// chain per tick. ethers retries HTTP 429 on its own, silently, up to 12
// times; turned off here: the rate limit is handled in rate-limit.ts, with a
// known-cap backoff and logs.
const providers = new Map<string, ethers.JsonRpcProvider>();
const sharedRpcs = new Map<string, SharedEvmRpc>();

// Daily CU budget per chain (cu-budget.ts): every request is charged before it
// is sent, on the EVM providers (preflightFunc), the Solana connections
// (fetch) and the Exchange's JSON-RPC.
// The count is shared by every replica through indexer_cu_usage (migration
// 018), flushed every 10 s and at shutdown; nothing is written in a dry run.
// Daily budgets and the Register's monthly allocation both come from the
// team's monthly envelope (cu-plan.ts).
const budgets = createBudgetRegistry((network) => chainProfile(network as IndexedNetwork).dailyCuBudget, {
  store: config.dryRun ? undefined : db.cuStore,
  monthlyAllocation: envelope().allocation,
});

function evmProvider(network: string, rpcUrl: string, chainId: number): ethers.JsonRpcProvider {
  let p = providers.get(network);
  if (!p) {
    const request = new ethers.FetchRequest(rpcUrl);
    request.retryFunc = async () => false;
    const meter = budgets.meter(network);
    request.preflightFunc = async (req) => {
      meter.charge(rpcMethods(req.body));
      return req;
    };
    p = new ethers.JsonRpcProvider(request, chainId, { staticNetwork: true });
    providers.set(network, p);
  }
  return p;
}

function sharedEvmRpc(network: string, rpcUrl: string, chainId: number): SharedEvmRpc {
  let s = sharedRpcs.get(network);
  if (!s) {
    const p = evmProvider(network, rpcUrl, chainId);
    const profile = chainProfile(network as IndexedNetwork);
    s = createSharedEvmRpc(
      {
      getBlockNumber: () => p.getBlockNumber(),
      getLogs: (f) => p.getLogs(f),
      getBlock: async (b) => {
        const block = await p.getBlock(b);
        return block ? { timestamp: block.timestamp } : null;
      },
      },
      { network, overlapBlocks: profile.overlapBlocks, maxBlockRange: profile.maxBlockRange },
    );
    sharedRpcs.set(network, s);
  }
  return s;
}

const sepoliaRpc = sharedEvmRpc("sepolia", config.rpcUrl, 11155111);
const tokens = new Tokens(evmProvider("sepolia", config.rpcUrl, 11155111));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const indexer = createIndexer({
  rpc: sepoliaRpc,
  tokens,
  db,
  cfg: config,
  sleep,
});

// Alchemy only (rpc-guard.ts): a Register source whose RPC URL is not its
// network's Alchemy endpoint is not created; loop() logs one rpc_* line per
// refused variable (host only) and the other sources run.
const rpcGate = createRpcGate();

// Solana: its own loop, with web3.js's internal retry turned off; a 429 goes
// through the same withBackoff as the EVM (rate-limit.ts).
const solanaIndexer = config.solana.enabled && rpcGate.allows("solana-devnet", config.solana.rpcUrl, SOURCE_SOLANA)
  ? createSolanaIndexer({
      rpc: new Connection(config.solana.rpcUrl, {
        commitment: "finalized",
        disableRetryOnRateLimit: true,
        fetch: meteredFetch(budgets.meter("solana-devnet")),
      }) as unknown as Parameters<typeof createSolanaIndexer>[0]["rpc"],
      db,
      programId: config.solana.programId,
      startSlot: config.solana.startSlot,
      backoff: config.backoff,
      sleep,
    })
  : null;

// Niara-PMEs on Solana: another program, same Solana RPC, its own loop and checkpoint.
const pmesSolanaIndexer = config.pmesSolana.enabled && rpcGate.allows("solana-devnet", config.solana.rpcUrl, SOURCE_PMES_SOLANA)
  ? createPmesSolanaIndexer({
      rpc: new Connection(config.solana.rpcUrl, {
        commitment: "finalized",
        disableRetryOnRateLimit: true,
        fetch: meteredFetch(budgets.meter("solana-devnet")),
      }) as unknown as Parameters<typeof createPmesSolanaIndexer>[0]["rpc"],
      db,
      programId: config.pmesSolana.programId,
      startSlot: config.pmesSolana.startSlot,
      backoff: config.backoff,
      sleep,
    })
  : null;

// Additional EVM networks (Base Sepolia, Robinhood Chain Testnet, HyperEVM
// Testnet, Tempo Testnet): the same RegistroAssinaturas, each with its own
// checkpoint, on its network's shared RPC and chain loop.
const extraEvmIndexers = config.extraEvmNetworks
  .filter((n) => n.enabled && rpcGate.allows(n.network, n.rpcUrl, n.source))
  .map((n) => {
    return {
      cfg: n,
      idx: createEvmSignatureIndexer({
        network: n.network,
        source: n.source,
        rpc: sharedEvmRpc(n.network, n.rpcUrl, n.chainId),
        db,
        address: n.address,
        deployBlock: n.deployBlock,
        chunk: n.chunk,
        minChunk: n.minChunk,
        concurrency: n.concurrency,
        maxChunksPerCycle: n.maxChunksPerCycle,
        confirmations: n.confirmations,
        chunkIntervalMs: n.chunkIntervalMs,
        backoff: config.backoff,
        sleep,
      }),
    };
  });

// v2 sources: one loop per EVM network with v2 contracts configured, plus the
// Solana v2 source. Each has its own checkpoint and never blocks the others.
const v2EvmIndexers = config.v2.evm
  .filter((n) => n.enabled && rpcGate.allows(n.network, n.rpcUrl, n.source))
  .map((n) => {
    return {
      cfg: n,
      idx: createEvmV2Indexer({
        network: n.network,
        source: n.source,
        rpc: sharedEvmRpc(n.network, n.rpcUrl, n.chainId),
        db,
        registry: n.registry,
        registryV3: n.registryV3,
        v2RetiredAt: n.v2RetiredAt,
        etr: n.etr,
        deployBlock: n.deployBlock,
        chunk: n.chunk,
        minChunk: n.minChunk,
        concurrency: n.concurrency,
        maxChunksPerCycle: n.maxChunksPerCycle,
        confirmations: n.confirmations,
        chunkIntervalMs: n.chunkIntervalMs,
        backoff: config.backoff,
        sleep,
      }),
    };
  });

const solanaV2Indexer = config.v2.solana.enabled && rpcGate.allows("solana-devnet", config.solana.rpcUrl, SOURCE_SOLANA_V2)
  ? createSolanaV2Indexer({
      rpc: new Connection(config.solana.rpcUrl, {
        commitment: "finalized",
        disableRetryOnRateLimit: true,
        fetch: meteredFetch(budgets.meter("solana-devnet")),
      }) as unknown as Parameters<typeof createSolanaV2Indexer>[0]["rpc"],
      db,
      programId: config.solana.programId,
      startSlot: config.v2.solana.startSlot,
      backoff: config.backoff,
      sleep,
    })
  : null;

// ── chain loops ──────────────────────────────────────────────────────────────────
// Every Register source joins its chain's loop (chain-loop.ts): one tick per
// chain on the network profile's adaptive schedule, sources in order, an error
// in one never stopping the others.

type Schedule = { pollIntervalMs: number; idleMaxMs: number };
const chains = new Map<IndexedNetwork, { participants: ChainParticipant[]; schedules: Schedule[] }>();

function joinChain(network: IndexedNetwork, participant: ChainParticipant, schedule: Schedule, first = false): void {
  const chain = chains.get(network) ?? { participants: [], schedules: [] };
  if (first) chain.participants.unshift(participant);
  else chain.participants.push(participant);
  chain.schedules.push(schedule);
  chains.set(network, chain);
}

/** One loop per chain. A source's own poll variable can only make its chain faster, never slower. */
function startChainLoops(): void {
  for (const [network, chain] of chains) {
    const schedule = {
      pollIntervalMs: Math.min(...chain.schedules.map((s) => s.pollIntervalMs)),
      idleMaxMs: Math.max(...chain.schedules.map((s) => s.idleMaxMs)),
    };
    const tick = createChainTick({
      network,
      participants: chain.participants,
      rpc: sharedRpcs.get(network) ?? null,
      maxBlockRange: chainProfile(network).maxBlockRange,
    });
    console.log(
      `[indexer] ${network}: one loop for ${chain.participants.map((p) => p.label).join(", ")} — poll ${schedule.pollIntervalMs / 1000}s, idle backoff up to ${schedule.idleMaxMs / 1000}s`,
    );
    void runChainLoop(schedule, tick, sleep, {
      meter: budgets.meter(network),
      // Only the holder of the "register-indexer" lease polls; the others serve HTTP only.
      isActive: () => registerLease.isHeld(),
      generation: () => registerLease.generation,
      resume: async () => {
        for (const p of chain.participants) await p.start?.();
      },
    });
  }
}

function evmParticipant(
  label: string,
  idx: {
    start(): Promise<void>;
    cycle(): Promise<{ saved: number; upToDate: boolean }>;
    plan(head: number): { from: number; to: number; addresses: string[] } | null;
    checkpoint: number;
  },
  what: string,
): ChainParticipant {
  return {
    label,
    start: () => idx.start(),
    plan: (head) => idx.plan(head),
    async cycle() {
      const r = await idx.cycle();
      if (r.saved > 0) console.log(`[indexer] ${label}: ${r.saved} ${what} saved — checkpoint block ${idx.checkpoint}`);
      return { found: r.saved, upToDate: r.upToDate };
    },
  };
}

function solanaParticipant(
  label: string,
  idx: { start(): Promise<void>; cycle(): Promise<{ transactions: number; saved: number }>; checkpoint: number },
  what: string,
): ChainParticipant {
  return {
    label,
    start: () => idx.start(),
    async cycle() {
      const { transactions, saved } = await idx.cycle();
      if (transactions > 0) console.log(`[indexer] ${label}: ${transactions} new transaction(s), ${saved} ${what} saved — checkpoint slot ${idx.checkpoint}`);
      return { found: transactions, upToDate: true };
    },
  };
}

/** Starts the v2 sources. A missing migration 011 only turns them off. */
async function startV2(): Promise<void> {
  for (const n of config.v2.evm.filter((n) => !n.enabled)) {
    console.log(`[indexer] ${n.network}-v2: disabled`);
  }
  for (const v2 of v2EvmIndexers) {
    try {
      await v2.idx.start();
      console.log(`[indexer] ${v2.cfg.network}-v2: registry ${v2.cfg.registry ?? "-"} v3 ${v2.cfg.registryV3 ?? "-"} etr ${v2.cfg.etr ?? "-"} — checkpoint block ${v2.idx.checkpoint}`);
      if (config.dryRun) {
        const r = await v2.idx.cycle();
        console.log(`[dry-run] ${v2.cfg.network}-v2: ${r.saved} row(s) would be saved (up to date: ${r.upToDate})`);
      } else {
        joinChain(v2.cfg.network, evmParticipant(`${v2.cfg.network}-v2`, v2.idx, "row(s)"), v2.cfg);
      }
    } catch (error) {
      console.error(`[indexer] ${v2.cfg.network}-v2: did not start:`, error);
    }
  }
  if (solanaV2Indexer) {
    try {
      await solanaV2Indexer.start();
      console.log(`[indexer] Solana v2: checkpoint (${SOURCE_SOLANA_V2}) slot ${solanaV2Indexer.checkpoint}`);
      if (config.dryRun) {
        const r = await solanaV2Indexer.cycle();
        console.log(`[dry-run] solana-v2: ${r.transactions} transaction(s), ${r.saved} row(s) would be saved`);
      } else {
        joinChain("solana-devnet", solanaParticipant("solana-v2", solanaV2Indexer, "row(s)"), config.v2.solana);
      }
    } catch (error) {
      console.error("[indexer] Solana v2: did not start:", error);
    }
  } else if (!config.v2.solana.enabled) {
    console.log("[indexer] Solana v2: disabled (SOLANA_V2_DESATIVADO=1)");
  }
}

/**
 * Niara Wallet sources (wallet-*.ts): one per chain the Wallet runs on, in that
 * chain's Register loop (same profile, lease, CU meter and budget guard). A
 * missing migration 019 or a program the guard does not know only turns the
 * Wallet source off; the other sources run.
 */
const walletSources: { cfg: ReturnType<typeof loadWalletConfig>[number]; source: WalletSolanaSource }[] = [];
async function startWallet(): Promise<void> {
  let configs: ReturnType<typeof loadWalletConfig>;
  try {
    configs = loadWalletConfig();
  } catch (error) {
    console.error("[wallet] configuration refused — Wallet sources off:", (error as Error).message);
    return;
  }
  for (const cfg of configs) {
    if (!cfg.enabled) {
      console.log(`[wallet] ${cfg.network}: disabled (${cfg.envPrefix}DISABLED=1)`);
      continue;
    }
    if (!rpcGate.allows(cfg.network, cfg.rpcUrl, cfg.source)) continue;
    try {
      const source = createWalletSolanaSource({
        cfg,
        rpc: meteredJsonRpc(budgets.meter(cfg.network), createJsonRpc(cfg.rpcUrl)),
        db: createWalletDb(db.supabase, exchangeDb, { dryRun: config.dryRun }),
        backoff: config.backoff,
        sleep,
      });
      // Cursor only: the program guard runs when this replica holds the lease (the chain loop's resume), or now in a dry run.
      await source.start({ guard: config.dryRun });
      walletSources.push({ cfg, source });
      console.log(
        `[wallet] ${cfg.network}: program ${cfg.address} — checkpoint (${cfg.source}) slot ${source.checkpoint}, up to ${cfg.maxTransactionsPerTick} transaction(s) per tick, program guard every ${cfg.guardIntervalMs / 1000}s against the vendored binaries`,
      );
      if (config.dryRun) {
        const r = await source.cycle();
        console.log(`[dry-run] wallet ${cfg.network}: ${r.transactions} transaction(s), ${r.saved} record(s) would be saved${r.paused ? " (paused by the program guard)" : ""}`);
      } else {
        joinChain(
          cfg.network,
          {
            label: cfg.source,
            start: () => source.start(),
            async cycle() {
              const r = await source.cycle();
              if (r.transactions > 0) console.log(`[wallet] ${cfg.network}: ${r.transactions} transaction(s), ${r.saved} record(s) saved — checkpoint slot ${source.checkpoint}${r.pending > 0 ? `, ${r.pending} listed for the next ticks` : ""}`);
              return { found: r.transactions, upToDate: true };
            },
          },
          cfg,
        );
      }
    } catch (error) {
      // E.g. migration 017/019 not applied, or a vendored file that does not match its manifest.
      console.error(`[wallet] ${cfg.network}: did not start — source off until the next deploy:`, (error as Error).message);
    }
  }
}

async function loop(): Promise<void> {
  logRpcSources();
  for (const line of rpcGate.lines()) console.error(line);
  // Today's shared count first, so a restart continues it before the first request.
  if (!config.dryRun) {
    await budgets.flush();
    void budgets.run();
  }
  for (const line of describeProfiles()) console.log(`[indexer] ${line}`);
  console.log(describeEnvelope());
  await indexer.start();
  if (solanaIndexer) {
    await solanaIndexer.start();
    console.log(
      `[indexer] Solana: program ${config.solana.programId} at ${redactRpcUrl(config.solana.rpcUrl)} — checkpoint (${SOURCE_SOLANA}) slot ${solanaIndexer.checkpoint}`,
    );
  } else if (!config.solana.enabled) {
    console.log("[indexer] Solana: disabled (SOLANA_DESATIVADO=1)");
  }

  for (const n of config.extraEvmNetworks.filter((n) => !n.enabled)) {
    console.log(`[indexer] ${n.network}: disabled`);
  }
  for (const extra of extraEvmIndexers) {
    await extra.idx.start();
    console.log(
      `[indexer] ${extra.cfg.network}: RegistroAssinaturas at ${extra.cfg.address} via ${redactRpcUrl(extra.cfg.rpcUrl)} — checkpoint (${extra.cfg.source}) block ${extra.idx.checkpoint}`,
    );
    if (config.dryRun) {
      const r = await extra.idx.cycle();
      console.log(`[dry-run] ${extra.cfg.network}: ${r.saved} document(s) would be saved (up to date: ${r.upToDate})`);
    } else {
      joinChain(extra.cfg.network, evmParticipant(extra.cfg.network, extra.idx, "document(s)"), extra.cfg);
    }
  }

  // In dry-run, Solana runs a single cycle first and prints what it would save.
  if (config.dryRun && solanaIndexer) {
    const r = await solanaIndexer.cycle();
    console.log(`[dry-run] solana: ${r.transactions} transaction(s), ${r.saved} document(s) would be saved`);
  } else if (solanaIndexer) {
    joinChain("solana-devnet", solanaParticipant("solana", solanaIndexer, "document(s)"), config.solana);
  }

  if (pmesSolanaIndexer) {
    try {
      await pmesSolanaIndexer.start();
      console.log(
        `[indexer] PMEs Solana: program ${config.pmesSolana.programId} — checkpoint (${SOURCE_PMES_SOLANA}) slot ${pmesSolanaIndexer.checkpoint}, ${pmesSolanaIndexer.offerings.size} offering(s)`,
      );
      if (config.dryRun) {
        const r = await pmesSolanaIndexer.cycle();
        console.log(`[dry-run] pmes-solana: ${r.transactions} transaction(s), ${r.saved} event(s) would be saved`);
      } else {
        joinChain("solana-devnet", solanaParticipant("pmes-solana", pmesSolanaIndexer, "event(s)"), config.pmesSolana);
      }
    } catch (error) {
      // E.g. migration 010 has not run yet. Does not bring the rest of the indexer down.
      console.error("[indexer] PMEs Solana: did not start — source off until the next deploy:", error);
    }
  } else if (!config.pmesSolana.enabled) {
    console.log("[indexer] PMEs Solana: disabled (PMES_SOLANA_DESATIVADO=1)");
  }

  await startV2();
  await startWallet();

  if (config.dryRun) console.log("[indexer] DRY-RUN — nothing will be written to the database");
  console.log(`[indexer] Niara-Register — checkpoints: ${JSON.stringify(indexer.checkpoints)}`);
  console.log(
    `[indexer] tracking ${indexer.offerings.size} offering(s) from registro_ofertas:`,
    [...indexer.offerings.values()].map((o) => `${o.number}:${o.address}`),
  );
  console.log(`[indexer] OfertaOrquestrador at ${config.orchestratorAddress}`);
  console.log(`[indexer] RegistroAssinaturas at ${config.signatureRegistryAddress}`);
  console.log(
    `[indexer] chunk of ${config.blockRangeChunk} blocks, ${config.confirmations} confirmations; backlog: up to ${config.backlogChunksPerCycle} calls per cycle, every ${config.backlogIntervalMs} ms; polling every ${config.pollIntervalMs / 1000}s, idle backoff up to ${config.idleMaxMs / 1000}s`,
  );

  if (!config.dryRun) {
    // The v1 batch first on Sepolia, then sepolia-v2: both served by one prefetch.
    joinChain(
      "sepolia",
      {
        label: "sepolia v1 batch",
        start: () => indexer.start(),
        plan: (head) => indexer.plan(head),
        async cycle() {
          // indexer.cycle() logs its own errors; catching up runs the next tick at once
          // (backlog calls are already spaced by ATRASO_INTERVALO_MS).
          const { upToDate, failed, found } = await indexer.cycle();
          return { found, upToDate, failed };
        },
      },
      config,
      true,
    );
    startChainLoops();
    return;
  }

  // Dry run: the v1 batch until it catches up, then the report.
  while (true) {
    const { upToDate, failed } = await indexer.cycle();
    if (upToDate) {
      await dryRunReport();
      process.exit(0);
    }
    if (failed) await sleep(config.pollIntervalMs);
  }
}

// ── dry-run report ───────────────────────────────────────────────────────────────

async function dryRunReport(): Promise<void> {
  console.log("\n════════ DRY-RUN — what would be written ════════\n");

  console.log(`registro_ofertas — ${simulated.offerings.length} new offering(s):`);
  for (const o of simulated.offerings) {
    console.log(
      `  no. ${o.numero}  ${o.endereco}  ${o.simbolo ?? "?"} / ${o.empresa ?? "?"}  issuer ${o.emissor}  currency ${o.moeda}  block ${o.bloco_criacao}  tx ${o.tx_criacao}`,
    );
  }

  const entries = [...simulated.entries].sort((a, b) => (a.bloco ?? 0) - (b.bloco ?? 0) || a.log_index - b.log_index);
  console.log(`\nregistro_transacoes — ${entries.length} new row(s):`);
  for (const r of entries) {
    console.log(`  block ${r.bloco} #${r.log_index}  ${r.tipo_evento}`);
    console.log(`    descricao: ${r.descricao}`);
    console.log(`    dados:     ${JSON.stringify(r.dados)}`);
  }
  console.log(`\nrows with null dados: ${entries.filter((r) => r.dados === null).length}`);

  // Per-offering check: sum of investments = closing total = amount to the
  // issuer + fee. In BigInt, with the offering currency's decimals.
  console.log("\nper-offering check:");
  const byOffering = new Map<string, typeof entries>();
  for (const r of entries) {
    const d = r.dados;
    if (!d || d.evento === "offering_created") continue;
    byOffering.set(d.ofertaEndereco, [...(byOffering.get(d.ofertaEndereco) ?? []), r]);
  }
  for (const [address, rows] of byOffering) {
    const decimals = await tokens.currencyDecimals(address);
    const u = (v: string) => ethers.parseUnits(v, decimals);
    const f = (v: bigint) => ethers.formatUnits(v, decimals);
    let investments = BigInt(0);
    let closed: bigint | null = null;
    let released: { issuer: bigint; fee: bigint } | null = null;
    for (const { dados: d } of rows) {
      if (d?.evento === "investment") investments += u(d.valor);
      if (d?.evento === "offering_closed") closed = u(d.totalArrecadado);
      if (d?.evento === "funds_released") released = { issuer: u(d.valorEmissor), fee: u(d.taxa) };
    }
    const offering = indexer.offerings.get(address);
    console.log(`  ${offering?.label ?? address}: investments ${f(investments)}`);
    if (closed !== null) {
      console.log(`    closed with ${f(closed)} — ${closed === investments ? "matches the investments" : "DOES NOT MATCH the investments"}`);
    }
    if (released) {
      const sum = released.issuer + released.fee;
      console.log(
        `    released ${f(released.issuer)} + fee ${f(released.fee)} = ${f(sum)} — ${sum === closed ? "matches the closing total" : "DOES NOT MATCH the closing total"}`,
      );
    }
  }
}

// ── Niara Exchange settlements (Global Registry) ───────────────────────────────────
// Started before loop() and independent of it: an error in the Sepolia batch
// never stops the settlement sources, and the other way round.

const exchangeConfig = loadExchangeConfig();
const exchangeDb = createExchangeDb(db.supabase, { dryRun: config.dryRun });
const exchange = startExchangeIndexer({
  cfg: exchangeConfig,
  db: exchangeDb,
  backoff: config.backoff,
  sleep,
  dryRun: config.dryRun,
  budgets,
});

// Public read API (exchange-api.ts), on every replica. EXCHANGE_API_DISABLED=1 turns it off.
// Single active indexer (lease.ts): only the holder of the "register-indexer"
// lease runs the Register chain loops; every replica still serves the API.
// Same function and TTL as the Exchange lease (migration 016).
const registerLease: Lease = createLease({
  name: "register-indexer",
  holder: `${process.env.RAILWAY_REPLICA_ID ?? hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`,
  ttlSeconds: exchangeConfig.lease.ttlSeconds,
  store: exchangeDb,
  sleep,
  label: "[indexer]",
});
if (!config.dryRun) void registerLease.run();

// /health carries this replica's CU budgets and reorg counters.
if (exchangeConfig.api.enabled && !config.dryRun) {
  startApiServer({
    cfg: exchangeConfig,
    db: exchangeDb,
    head: createHeadReader(exchangeConfig, {
      rpcFor: (url, network) => meteredJsonRpc(budgets.meter(network), createJsonRpc(url, { timeoutMs: 4_000 })),
    }),
    health: async () => ({
      profile: profileName(),
      // Whether this replica runs the Register loops (it holds the lease) or only serves HTTP.
      indexer: { lease: registerLease.name, holder: registerLease.holder, active: registerLease.isHeld() },
      // Read from the shared counter (all replicas); this replica's memory if the table cannot be read.
      budgets: await budgets.health(),
      // Niara Wallet sources: the program guard's verdict and the cursor (this replica; "unchecked" on a standby replica).
      wallet: walletSources.map(({ cfg, source }) => ({
        network: cfg.network,
        source: cfg.source,
        program: cfg.address,
        paused: !source.guard.open,
        guard: source.guard.state,
        checkpoint: source.checkpoint,
        pending: source.pending,
      })),
      reorgs: [...sharedRpcs].map(([network, rpc]) => ({
        network,
        overlapBlocks: rpc.overlapBlocks,
        reorgs: rpc.stats.reorgs,
        missing: rpc.stats.missing,
        lastReorg: rpc.stats.lastReorg,
      })),
    }),
  });
}

/** Frees the exchange lease (at most 5 s), then exits. */
async function shutdown(signal: string): Promise<void> {
  console.log(`[indexer] shutting down (${signal})...`);
  await Promise.race([Promise.all([exchange.stop(), registerLease.stop(), budgets.stop()]), sleep(5_000)]);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

loop();
