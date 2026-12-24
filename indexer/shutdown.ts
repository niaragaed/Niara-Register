/**
 * Graceful shutdown: SIGTERM (Railway replacing the deployment) or SIGINT runs
 * every step in parallel, logs how each one ended and exits 0.
 *
 * - One failing step never prevents the others.
 * - Everything is bounded by `timeoutMs`; a step still running then is
 *   abandoned (a lease expires on its own TTL).
 * - A second signal never starts a second run.
 *
 * It only works if the signal reaches Node: the Dockerfile's CMD runs Node as
 * the container's main process, without npm or a shell in front.
 */

export type ShutdownStep = { name: string; run: () => Promise<void> };

export type ShutdownOptions = {
  steps: ShutdownStep[];
  /** Limit for all the steps together. */
  timeoutMs?: number;
  exit?: (code: number) => void;
  log?: { info(line: string): void; error(line: string): void };
};

export function createShutdown(options: ShutdownOptions): (signal: string) => Promise<void> {
  const { steps, timeoutMs = 5_000 } = options;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const log = options.log ?? console;
  let running: Promise<void> | null = null;

  async function runStep({ name, run }: ShutdownStep, limit: Promise<"limit">): Promise<void> {
    const startedAt = Date.now();
    try {
      // Called inside the try: a synchronous throw is one more failed step.
      const result = await Promise.race([run(), limit]);
      if (result === "limit") log.error(`[indexer] shutdown: ${name} not finished after ${timeoutMs} ms, abandoned`);
      else log.info(`[indexer] shutdown: ${name} done (${Date.now() - startedAt} ms)`);
    } catch (error) {
      log.error(`[indexer] shutdown: ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function runAll(signal: string): Promise<void> {
    log.info(`[indexer] shutting down (${signal})...`);
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<"limit">((resolve) => {
      timer = setTimeout(() => resolve("limit"), timeoutMs);
    });
    await Promise.all(steps.map((step) => runStep(step, limit)));
    clearTimeout(timer);
    exit(0);
  }

  return (signal) => {
    if (running) log.info(`[indexer] ${signal} ignored: already shutting down`);
    else running = runAll(signal);
    return running;
  };
}

/** Runs the shutdown on SIGINT and SIGTERM. */
export function installShutdown(options: ShutdownOptions): void {
  const shutdown = createShutdown(options);
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
