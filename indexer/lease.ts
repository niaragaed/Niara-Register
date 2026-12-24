/**
 * Single-instance lease: exactly one replica runs a set of loops.
 *
 * Railway can run several replicas of the service, and a deployment overlaps
 * the old instance with the new one. Writes are idempotent, so two writers
 * would not duplicate rows, but they would double the RPC spend and race on
 * the cursors. The lease is a row taken and renewed every ttl/3 through the
 * Postgres function `exchange_indexer_try_lease` (migration 016, generic over
 * the lease name). A holder that misses its renewals stops counting itself as
 * the holder at 2/3 of the TTL, before the row can expire, and only after
 * expiry can another instance take it. The holder frees it on shutdown, so
 * the next deployment takes over at once.
 *
 * `generation` grows each time the lease is (re)taken: a loop that sees it
 * change re-reads its cursors first, because another instance may have moved
 * them while this one was standing by.
 */

export type LeaseStore = {
  tryLease(name: string, holder: string, ttlSeconds: number): Promise<boolean>;
  releaseLease(name: string, holder: string): Promise<void>;
};

export type Lease = {
  readonly name: string;
  readonly holder: string;
  /** True while this instance holds the lease (with a margin before expiry). */
  isHeld(): boolean;
  /** Times the lease has been taken by this instance (0 = never). */
  readonly generation: number;
  /** One take/renew attempt. */
  renew(): Promise<boolean>;
  /** Renews every ttl/3 until stop(). Never throws. */
  run(): Promise<void>;
  /** Stops renewing and frees the lease. Rejects if the row could not be freed: it then expires on its own. */
  stop(): Promise<void>;
};

export function createLease(options: {
  name: string;
  holder: string;
  ttlSeconds: number;
  store: LeaseStore;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  /** Log prefix, e.g. "[indexer]" or "[exchange]". */
  label: string;
}): Lease {
  const { name, holder, store, sleep, label } = options;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlSeconds * 1000;
  let heldUntil = 0;
  let stopped = false;
  let had: boolean | null = null; // null: no answer yet, so the first state is always logged
  let generation = 0;
  let renewing: Promise<boolean> | null = null;

  async function attempt(): Promise<boolean> {
    if (stopped) return false;
    const attemptAt = now();
    // Held without a lapse since the last renewal? Otherwise another instance may have run meanwhile.
    const wasHeld = attemptAt < heldUntil;
    try {
      const ok = await store.tryLease(name, holder, options.ttlSeconds);
      heldUntil = ok && !stopped ? attemptAt + (ttlMs * 2) / 3 : 0;
      if (ok && !wasHeld) generation++;
      if (ok !== had) console.log(`${label} lease ${name} ${ok ? "taken" : "held by another instance — standing by"} (${holder})`);
      had = ok;
    } catch (error) {
      // heldUntil is left as is: it runs out on its own before the row can expire.
      console.error(`${label} lease ${name}: renewal failed:`, (error as Error).message);
    }
    return now() < heldUntil;
  }

  function renew(): Promise<boolean> {
    const current = attempt().finally(() => {
      if (renewing === current) renewing = null;
    });
    renewing = current;
    return current;
  }

  return {
    name,
    holder,
    isHeld: () => !stopped && now() < heldUntil,
    get generation() {
      return generation;
    },
    renew,
    async run() {
      while (!stopped) {
        await renew();
        if (!stopped) await sleep(ttlMs / 3);
      }
    },
    async stop() {
      stopped = true;
      heldUntil = 0;
      // A renewal in flight could re-take the row after the release: let it land first.
      await renewing;
      if (had !== true) return;
      had = false;
      await store.releaseLease(name, holder);
      console.log(`${label} lease ${name} released (${holder})`);
    },
  };
}
