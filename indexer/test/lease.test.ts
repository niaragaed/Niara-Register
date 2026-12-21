/**
 * Single active indexer (lease.ts, chain-loop.ts), with an in-memory lease
 * store that behaves like exchange_indexer_try_lease (migration 016) and an
 * injected clock:
 *
 * - two instances: only the holder's chain loop ticks, the other stands by;
 * - the holder stops (SIGTERM): the lease is freed and the other takes over at once;
 * - the holder dies without freeing it: the other takes over after the TTL, never before;
 * - a holder that cannot renew stops ticking before the row can expire;
 * - a re-taken lease bumps the generation, so the sources re-read their cursors.
 */
import { createLease, type LeaseStore } from "../lease";
import { runChainLoop, type TickResult } from "../chain-loop";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

/** Same rules as exchange_indexer_try_lease / exchange_indexer_release_lease. */
function memoryStore(now: () => number) {
  const rows = new Map<string, { holder: string; expiresAt: number }>();
  let failing = false;
  const store: LeaseStore & { rows: typeof rows; fail(on: boolean): void } = {
    rows,
    fail(on) {
      failing = on;
    },
    async tryLease(name, holder, ttlSeconds) {
      if (failing) throw new Error("database unreachable");
      const row = rows.get(name);
      if (!row || row.holder === holder || row.expiresAt < now()) {
        rows.set(name, { holder, expiresAt: now() + ttlSeconds * 1000 });
        return true;
      }
      return false;
    },
    async releaseLease(name, holder) {
      if (rows.get(name)?.holder === holder) rows.delete(name);
    },
  };
  return store;
}

async function main() {
  // ── two instances, one polls ─────────────────────────────────────────────────
  {
    const t = 0;
    const now = () => t;
    const store = memoryStore(now);
    const sleep = async () => {};
    const a = createLease({ name: "register-indexer", holder: "A", ttlSeconds: 90, store, sleep, now, label: "[test]" });
    const b = createLease({ name: "register-indexer", holder: "B", ttlSeconds: 90, store, sleep, now, label: "[test]" });
    await a.renew();
    await b.renew();
    check(a.isHeld() && !b.isHeld(), "A takes the lease, B stands by");
    check(a.generation === 1 && b.generation === 0, "generation: A 1, B 0");

    const ticks = { A: 0, B: 0 };
    const tickOf = (who: "A" | "B") => async (): Promise<TickResult> => {
      ticks[who]++;
      return { found: 0, upToDate: true, failed: false };
    };
    const run = (who: "A" | "B", lease: typeof a) => {
      let rounds = 0;
      return runChainLoop({ pollIntervalMs: 30_000, idleMaxMs: 30_000 }, tickOf(who), async () => {}, {
        shouldStop: () => ++rounds > 5,
        isActive: () => lease.isHeld(),
      });
    };
    await Promise.all([run("A", a), run("B", b)]);
    check(ticks.A === 5 && ticks.B === 0, `only the holder ticks (A ${ticks.A}, B ${ticks.B})`);

    // A stops (SIGTERM): freed at once, B takes it on its next renewal.
    await a.stop();
    check(!a.isHeld() && !store.rows.has("register-indexer"), "A stops: the lease row is deleted");
    await b.renew();
    check(b.isHeld() && b.generation === 1, "B takes the lease at once, generation 1");
    ticks.A = 0;
    ticks.B = 0;
    await Promise.all([run("A", a), run("B", b)]);
    check(ticks.A === 0 && ticks.B === 5, `the lease moved: B ticks, A does not (A ${ticks.A}, B ${ticks.B})`);
  }

  // ── holder dies without freeing: takeover only after the TTL ───────────────────
  {
    let t = 0;
    const now = () => t;
    const store = memoryStore(now);
    const sleep = async () => {};
    const a = createLease({ name: "register-indexer", holder: "A", ttlSeconds: 90, store, sleep, now, label: "[test]" });
    const b = createLease({ name: "register-indexer", holder: "B", ttlSeconds: 90, store, sleep, now, label: "[test]" });
    await a.renew();
    // A crashes: no renewal, no release.
    t = 60_000;
    await b.renew();
    check(!b.isHeld(), "60 s after A's last renewal: B still waits (TTL 90 s)");
    check(!a.isHeld(), "A itself no longer counts as holder after 2/3 of the TTL (60 s)");
    t = 90_001;
    await b.renew();
    check(b.isHeld() && b.generation === 1, "after the TTL: B takes over");
  }

  // ── a holder that cannot renew stops before expiry ─────────────────────────────
  {
    let t = 0;
    const now = () => t;
    const store = memoryStore(now);
    const a = createLease({ name: "register-indexer", holder: "A", ttlSeconds: 90, store, sleep: async () => {}, now, label: "[test]" });
    await a.renew();
    store.fail(true);
    t = 30_000;
    await a.renew();
    check(a.isHeld(), "one failed renewal at 30 s: still holder (margin until 60 s)");
    t = 59_999;
    check(a.isHeld(), "still holder at 59.999 s");
    t = 60_000;
    check(!a.isHeld(), "60 s: stops counting itself as holder, 30 s before the row can expire");
    store.fail(false);
    t = 70_000;
    await a.renew();
    check(a.isHeld() && a.generation === 2, "renewed after a lapse: generation 2 (cursors are re-read)");
    t = 100_000;
    await a.renew();
    check(a.generation === 2, "a renewal without a lapse keeps the generation");
  }

  // ── the chain loop resumes its sources when the generation changes ─────────────────
  {
    let t = 0;
    const now = () => t;
    const store = memoryStore(now);
    const lease = createLease({ name: "register-indexer", holder: "A", ttlSeconds: 90, store, sleep: async () => {}, now, label: "[test]" });
    let resumes = 0;
    let ticks = 0;
    let rounds = 0;
    await lease.renew();
    await runChainLoop(
      { pollIntervalMs: 30_000, idleMaxMs: 30_000 },
      async () => {
        ticks++;
        if (ticks === 2) {
          // The lease lapses and is taken again (e.g. a database outage).
          t += 61_000;
          await lease.renew();
        }
        return { found: 0, upToDate: true, failed: false };
      },
      async () => {},
      {
        shouldStop: () => ++rounds > 4,
        isActive: () => lease.isHeld(),
        generation: () => lease.generation,
        resume: async () => {
          resumes++;
        },
      },
    );
    check(resumes === 2 && ticks === 4, `sources re-read their cursors on the first take and after the lapse (resumes ${resumes}, ticks ${ticks})`);
  }

  console.log(failures === 0 ? "\nall lease tests passed" : `\n${failures} failure(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
