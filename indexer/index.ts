import "./safe-log";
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
import { createAdaptivePoll, describeProfiles } from "./profiles";

// Entry point: wires the core (indexer.ts) to the real dependencies (Alchemy
// RPC, Supabase, the real clock) and runs the loop.

// ethers retries HTTP 429 on its own, silently, up to 12 times. Turned off
// here: the rate limit is handled in rate-limit.ts, with a known-cap backoff and logs.
const request = new ethers.FetchRequest(config.rpcUrl);
request.retryFunc = async () => false;
const provider = new ethers.JsonRpcProvider(request, 11155111, { staticNetwork: true });

const tokens = new Tokens(provider);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const indexer = createIndexer({
  rpc: provider,
  tokens,
  db,
  cfg: config,
  sleep,
});

// Solana: its own loop, with web3.js's internal retry turned off; a 429 goes
// through the same withBackoff as the EVM (rate-limit.ts).
const solanaIndexer = config.solana.enabled
  ? createSolanaIndexer({
      rpc: new Connection(config.solana.rpcUrl, {
        commitment: "finalized",
        disableRetryOnRateLimit: true,
      }) as unknown as Parameters<typeof createSolanaIndexer>[0]["rpc"],
      db,
      programId: config.solana.programId,
      startSlot: config.solana.startSlot,
      backoff: config.backoff,
      sleep,
    })
  : null;

// Niara-PMEs on Solana: another program, same Solana RPC, its own loop and checkpoint.
const pmesSolanaIndexer = config.pmesSolana.enabled
  ? createPmesSolanaIndexer({
      rpc: new Connection(config.solana.rpcUrl, {
        commitment: "finalized",
        disableRetryOnRateLimit: true,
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
// provider (without ethers' silent retry), checkpoint and loop.
const extraEvmIndexers = config.extraEvmNetworks
  .filter((n) => n.enabled)
  .map((n) => {
    const req = new ethers.FetchRequest(n.rpcUrl);
    req.retryFunc = async () => false;
    const networkProvider = new ethers.JsonRpcProvider(req, n.chainId, { staticNetwork: true });
    return {
      cfg: n,
      idx: createEvmSignatureIndexer({
        network: n.network,
        source: n.source,
        rpc: networkProvider,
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
  .filter((n) => n.enabled)
  .map((n) => {
    const req = new ethers.FetchRequest(n.rpcUrl);
    req.retryFunc = async () => false;
    const networkProvider = new ethers.JsonRpcProvider(req, n.chainId, { staticNetwork: true });
    return {
      cfg: n,
      idx: createEvmV2Indexer({
        network: n.network,
        source: n.source,
        rpc: {
          getBlockNumber: () => networkProvider.getBlockNumber(),
          getLogs: (f) => networkProvider.getLogs(f),
          getBlock: async (b) => {
            const block = await networkProvider.getBlock(b);
            return block ? { timestamp: block.timestamp } : null;
          },
        },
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

const solanaV2Indexer = config.v2.solana.enabled
  ? createSolanaV2Indexer({
      rpc: new Connection(config.solana.rpcUrl, {
        commitment: "finalized",
        disableRetryOnRateLimit: true,
      }) as unknown as Parameters<typeof createSolanaV2Indexer>[0]["rpc"],
      db,
      programId: config.solana.programId,
      startSlot: config.v2.solana.startSlot,
      backoff: config.backoff,
      sleep,
    })
  : null;

/**
 * Runs `cycle` forever on the network profile's adaptive schedule: at once
 * while behind, the base interval after events, doubling up to idleMaxMs while
 * idle. A cycle error is logged and never brings the process down.
 */
async function pollLoop(
  label: string,
  schedule: { pollIntervalMs: number; idleMaxMs: number },
  cycle: () => Promise<{ found: number; upToDate: boolean }>,
): Promise<void> {
  const poll = createAdaptivePoll(schedule);
  for (;;) {
    let result = { found: 0, upToDate: true, failed: false };
    try {
      result = { ...(await cycle()), failed: false };
    } catch (error) {
      result.failed = true;
      console.error(`[indexer] ${label}: cycle error, retrying in the next one:`, error);
    }
    const wait = poll.next(result);
    if (wait > 0) await sleep(wait);
  }
}

function v2EvmLoop({ cfg, idx }: (typeof v2EvmIndexers)[number]): Promise<void> {
  return pollLoop(`${cfg.network}-v2`, cfg, async () => {
    const r = await idx.cycle();
    if (r.saved > 0) console.log(`[indexer] ${cfg.network}-v2: ${r.saved} row(s) saved — checkpoint block ${idx.checkpoint}`);
    return { found: r.saved, upToDate: r.upToDate };
  });
}

async function solanaV2Loop(): Promise<void> {
  const idx = solanaV2Indexer;
  if (!idx) return;
  return pollLoop("solana-v2", config.v2.solana, async () => {
    const { transactions, saved } = await idx.cycle();
    if (transactions > 0) {
      console.log(`[indexer] solana-v2: ${transactions} new transaction(s), ${saved} row(s) saved — checkpoint slot ${idx.checkpoint}`);
    }
    return { found: transactions, upToDate: true };
  });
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
        void v2EvmLoop(v2);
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
        void solanaV2Loop();
      }
    } catch (error) {
      console.error("[indexer] Solana v2: did not start:", error);
    }
  } else {
    console.log("[indexer] Solana v2: disabled (SOLANA_V2_DESATIVADO=1)");
  }
}

/** Same contract as solanaLoop: never brings the process down or blocks the other networks. */
function extraEvmLoop({ cfg, idx }: (typeof extraEvmIndexers)[number]): Promise<void> {
  // Behind (e.g. the first scan since the deploy): pollLoop carries on without waiting.
  return pollLoop(cfg.network, cfg, async () => {
    const r = await idx.cycle();
    if (r.saved > 0) {
      console.log(`[indexer] ${cfg.network}: ${r.saved} document(s) saved — checkpoint block ${idx.checkpoint}`);
    }
    return { found: r.saved, upToDate: r.upToDate };
  });
}

/**
 * Never brings the process down: a Solana error is logged and the next cycle
 * resumes from the checkpoint. It does not block the EVM loop either; it runs
 * in parallel.
 */
async function solanaLoop(): Promise<void> {
  const idx = solanaIndexer;
  if (!idx) return;
  return pollLoop("solana", config.solana, async () => {
    const { transactions, saved } = await idx.cycle();
    if (transactions > 0) {
      console.log(`[indexer] solana: ${transactions} new transaction(s), ${saved} document(s) saved — checkpoint slot ${idx.checkpoint}`);
    }
    return { found: transactions, upToDate: true };
  });
}

/** Same contract as solanaLoop: never brings the process down or blocks the other loops. */
async function pmesSolanaLoop(): Promise<void> {
  const idx = pmesSolanaIndexer;
  if (!idx) return;
  return pollLoop("pmes-solana", config.pmesSolana, async () => {
    const { transactions, saved } = await idx.cycle();
    if (transactions > 0) {
      console.log(`[indexer] pmes-solana: ${transactions} new transaction(s), ${saved} event(s) saved — checkpoint slot ${idx.checkpoint}`);
    }
    return { found: transactions, upToDate: true };
  });
}

async function loop(): Promise<void> {
  logRpcSources();
  for (const line of describeProfiles()) console.log(`[indexer] ${line}`);
  await indexer.start();
  if (solanaIndexer) {
    await solanaIndexer.start();
    console.log(
      `[indexer] Solana: program ${config.solana.programId} at ${redactRpcUrl(config.solana.rpcUrl)} — checkpoint (${SOURCE_SOLANA}) slot ${solanaIndexer.checkpoint}`,
    );
  } else {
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
      void extraEvmLoop(extra);
    }
  }

  // In dry-run, Solana runs a single cycle first and prints what it would save.
  if (config.dryRun && solanaIndexer) {
    const r = await solanaIndexer.cycle();
    console.log(`[dry-run] solana: ${r.transactions} transaction(s), ${r.saved} document(s) would be saved`);
  } else {
    void solanaLoop();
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
        void pmesSolanaLoop();
      }
    } catch (error) {
      // E.g. migration 010 has not run yet. Does not bring the rest of the indexer down.
      console.error("[indexer] PMEs Solana: did not start — source off until the next deploy:", error);
    }
  } else {
    console.log("[indexer] PMEs Solana: disabled (PMES_SOLANA_DESATIVADO=1)");
  }

  await startV2();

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

  const poll = createAdaptivePoll(config);
  while (true) {
    const { upToDate, failed, found } = await indexer.cycle();

    if (config.dryRun && upToDate) {
      await dryRunReport();
      process.exit(0);
    }

    // Catching up: straight to the next cycle (backlog calls are already
    // spaced by ATRASO_INTERVALO_MS). Up to date: the adaptive interval. Error:
    // the current interval.
    const wait = poll.next({ found, upToDate, failed });
    if (wait > 0) await sleep(wait);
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
});

// Public read API (exchange-api.ts), on every replica. EXCHANGE_API_DISABLED=1 turns it off.
if (exchangeConfig.api.enabled && !config.dryRun) startApiServer({ cfg: exchangeConfig, db: exchangeDb, head: createHeadReader(exchangeConfig) });

/** Frees the exchange lease (at most 5 s), then exits. */
async function shutdown(signal: string): Promise<void> {
  console.log(`[indexer] shutting down (${signal})...`);
  await Promise.race([exchange.stop(), sleep(5_000)]);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

loop();
