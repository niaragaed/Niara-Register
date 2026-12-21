/**
 * Adaptive eth_getLogs ranges (chunking.ts): provider-timeout and range-refusal
 * classification, the chunk controller (grow, halve, floor) and fetchAdaptive
 * (halve and retry, backoff after timeouts, give up at the floor). The time
 * budget of the Exchange cycle is tested in exchange.test.ts.
 */
import { ethers } from "ethers";
import { createChunkController, fetchAdaptive, isRangeRefusal, isTimeout, isUnreachable, providerRangeLimit } from "../chunking";
import { RpcError } from "../exchange-rpc";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

(async () => {
  console.log("\n— classification —");
  // The shape ethers gives to HyperEVM's JSON-RPC error.
  const hyper = ethers.makeError('could not coalesce error (error={ "code": -32000, "message": "execution aborted (timeout = 5s)" }, payload={ "method": "eth_getLogs" })', "UNKNOWN_ERROR", {
    error: { code: -32000, message: "execution aborted (timeout = 5s)" },
  } as never);
  check(isTimeout(hyper) && isRangeRefusal(hyper), "HyperEVM: -32000 execution aborted (timeout = 5s) is a timeout and a range refusal");
  check(isTimeout(new RpcError("eth_getLogs", 0, "timeout")), "client-side abort (RpcError timeout)");
  check(isTimeout(new RpcError("eth_getLogs", 504, "HTTP 504")), "HTTP 504");
  check(isTimeout(ethers.makeError("request timeout", "TIMEOUT", { operation: "request", reason: "timeout" } as never)), "ethers TIMEOUT");
  check(isTimeout(new Error("query timeout exceeded")), "query timeout exceeded");
  check(isRangeRefusal(new RpcError("eth_getLogs", 413, "HTTP 413")), "HTTP 413");
  check(isRangeRefusal(new RpcError("eth_getLogs", -32602, "query returned more than 10000 results")), "too many results");
  check(isRangeRefusal(new RpcError("eth_getLogs", -32600, "eth_getLogs is limited to a 10,000 range")), "block range cap");
  check(isRangeRefusal(new RpcError("eth_getLogs", -32005, "Log response size exceeded")) === false, "-32005 is treated as a rate limit, not a range problem");
  check(isRangeRefusal(new Error("block range too large")), "block range too large");
  check(!isRangeRefusal(new RpcError("eth_getLogs", 429, "Too Many Requests")) && !isTimeout(new RpcError("eth_getLogs", 429, "Too Many Requests")), "429 is neither (it goes through the backoff)");
  check(!isRangeRefusal(new RpcError("eth_getLogs", 0, "network error")) && !isRangeRefusal(new Error("invalid argument")), "other errors are not range refusals");
  const wrapped = new Error("Failed to read logs", { cause: hyper });
  check(isTimeout(wrapped), "a wrapped error is classified by its cause");

  console.log("\n— unreachable nodes —");
  const unreachable = (e: unknown) => isUnreachable(e);
  check(unreachable(ethers.makeError("could not connect", "NETWORK_ERROR", { event: "noNetwork" } as never)), "ethers NETWORK_ERROR is unreachable");
  check(unreachable(new RpcError("eth_getLogs", 0, "network error")), "RpcError code 0 'network error' is unreachable");
  check(unreachable(new RpcError("eth_getLogs", 502, "Bad Gateway", 502)) && unreachable(new RpcError("eth_getLogs", 503, "Service Unavailable", 503)), "HTTP 502 and 503 are unreachable");
  for (const text of ["fetch failed", "connect ECONNREFUSED 127.0.0.1:8545", "getaddrinfo ENOTFOUND rpc.example", "getaddrinfo EAI_AGAIN rpc.example", "read ECONNRESET", "socket hang up"]) {
    check(unreachable(new Error(text)), `"${text}" is unreachable`);
  }
  check(unreachable(new Error("Failed to read logs", { cause: new Error("fetch failed") })), "a wrapped 'fetch failed' is unreachable (by its cause)");
  check(!unreachable(hyper) && !unreachable(new RpcError("eth_getLogs", 504, "HTTP 504", 504)), "a timeout is never unreachable (a smaller range may help)");
  check(!unreachable(new Error("read ECONNRESET timeout")), "a timeout wins over a connection-reset word");
  check(!unreachable(new RpcError("eth_getLogs", 429, "Too Many Requests", 429)), "a rate limit is not unreachable");
  check(!unreachable(new RpcError("eth_getLogs", 413, "HTTP 413", 413)) && !unreachable(new Error("block range too large")), "a range refusal is not unreachable");
  check(!unreachable(new Error("invalid argument")) && !unreachable(undefined) && !unreachable("fetch"), "other errors and non-errors are not unreachable");

  console.log("\n— stated provider limits —");
  const limit = (m: string) => providerRangeLimit(new RpcError("eth_getLogs", -32600, m));
  check(limit("Log response size exceeded. this block range should work: [0x3d38a92, 0x3d38a9b]") === 10, "Alchemy hex pair is inclusive: [0x3d38a92, 0x3d38a9b] → 10");
  check(limit("this block range should work: [100, 149]") === 50, "Alchemy decimal pair [100, 149] → 50");
  check(limit("this block range should work: [0x10, 0x10]") === 1, "a one-block pair → 1");
  check(limit("should work: [0x20, 0x10]") === null, "a reversed pair states no usable limit → null");
  check(limit("eth_getLogs is limited to a 10,000 range") === 10000, "'limited to a 10,000 range' → 10000");
  check(limit("limited to a 200 range") === 200, "'limited to a 200 range' → 200");
  check(limit("up to a 10 block range") === 10, "'up to a 10 block range' → 10");
  check(limit("you can make eth_getLogs requests with up to a 2K block range") === 2000, "'up to a 2K block range' → 2000");
  check(limit("maximum block range is 5000") === 5000, "'maximum block range is 5000' → 5000");
  check(limit("max range of 3k") === 3000, "'max range of 3k' → 3000");
  check(limit("block range too large") === null && limit("query returned more than 10000 results") === null && limit("") === null, "no stated limit → null (the halving fallback applies)");
  check(providerRangeLimit(undefined) === null && providerRangeLimit("boom") === null, "non-errors → null");
  check(providerRangeLimit(new Error("Failed to read logs", { cause: new Error("up to a 10 block range") })) === 10, "a limit stated in the cause is read");

  console.log("\n— controller —");
  const c = createChunkController({ min: 4, max: 64, initial: 8, growAfter: 3 });
  check(c.size === 8, "starts at initial");
  c.success();
  c.success();
  check(c.size === 8, "no growth before growAfter successes");
  c.success();
  check(c.size === 16, "doubles after growAfter successes");
  for (let i = 0; i < 30; i++) c.success();
  check(c.size === 64, "never above max");
  check(c.refused() === 32 && c.size === 32, "halves on a refusal");
  c.success();
  c.success();
  c.refused();
  c.success();
  c.success();
  check(c.size === 16, "a refusal resets the success streak");
  c.refused(10);
  check(c.size === 5, "halves the range actually attempted when it was clipped");
  c.refused();
  c.refused();
  check(c.size === 4, "never below the floor");
  check(createChunkController({ min: 1, max: 10 }).size === 10, "initial defaults to max");
  const capped = createChunkController({ min: 1, max: 10000, growAfter: 3 });
  check(capped.refused(10000, 10) === 10 && capped.ceiling === 10, "a stated provider limit: jumps straight to it (10000 → 10)");
  for (let i = 0; i < 30; i++) capped.success();
  check(capped.size === 10, "and never grows back into the refusal");
  check(capped.refused(10, 10) === 5, "a refusal at the stated limit itself halves");
  check(createChunkController({ min: 20, max: 10 }).size === 20, "max below min is lifted to min");
  const slow = createChunkController({ min: 1, max: 50, growAfter: 10, relaxAfter: 100 });
  check(slow.refused(50, null, true) === 25 && slow.refused(25, null, true) === 12 && slow.ceiling === 12, "a timeout makes the halved range the ceiling (50 → 25 → 12)");
  for (let i = 0; i < 99; i++) slow.success();
  check(slow.size === 12, "and the range does not grow back into the timed-out size");
  slow.success();
  check(slow.ceiling === 50 && slow.size === 24, "the timeout ceiling is lifted after relaxAfter successes in a row, and the range grows");
  for (let i = 0; i < 10; i++) slow.success();
  check(slow.size === 48, "then growth goes on at the usual pace");
  const refusedOnly = createChunkController({ min: 1, max: 50, growAfter: 1 });
  refusedOnly.refused(50);
  refusedOnly.success();
  check(refusedOnly.size === 50, "a refusal that is not a timeout keeps no ceiling");
  const both = createChunkController({ min: 1, max: 10000, growAfter: 1, relaxAfter: 1 });
  both.refused(10000, 10);
  both.refused(10, null, true);
  both.success();
  both.success();
  check(both.ceiling === 10 && both.size === 10, "lifting a timeout ceiling never lifts a stated provider limit");

  console.log("\n— fetchAdaptive —");
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const opts = (controller: ReturnType<typeof createChunkController>) => ({ controller, timeoutBackoff: { baseMs: 100, capMs: 300 }, sleep, label: "test" });

  // The provider times out above 12 blocks.
  const calls: [number, number][] = [];
  const picky = async (from: number, to: number) => {
    calls.push([from, to]);
    if (to - from + 1 > 12) throw new RpcError("eth_getLogs", -32000, "execution aborted (timeout = 5s)");
    return "ok";
  };
  const ctl = createChunkController({ min: 1, max: 50, growAfter: 3 });
  const r1 = await fetchAdaptive(1000, 1_000_000, picky, opts(ctl));
  check(r1.to === 1000 + 12 - 1 && ctl.size === 12 && calls.length === 3, `50 → 25 → 12, then accepted (to ${r1.to}, calls ${JSON.stringify(calls)})`);
  check(sleeps.join() === "100,200", `waits after each timeout, doubling (${sleeps.join()})`);

  sleeps.length = 0;
  const flaky = createChunkController({ min: 1, max: 1000 });
  let n = 0;
  const alwaysTimeout = async () => {
    n++;
    throw new RpcError("eth_getLogs", -32000, "execution aborted (timeout = 5s)");
  };
  let threw = false;
  try {
    await fetchAdaptive(1, 1_000_000, alwaysTimeout, opts(flaky));
  } catch {
    threw = true;
  }
  check(threw && flaky.size === 1 && n === 10, `gives up at the floor: 1000 → … → 1 is ${n} attempts, then the error goes up`);
  check(sleeps.every((s) => s <= 300) && sleeps.length === 9 && sleeps[sleeps.length - 1] === 300, "timeout wait is capped");

  const floored = createChunkController({ min: 8, max: 64 });
  let attempts = 0;
  try {
    await fetchAdaptive(1, 1_000_000, async () => {
      attempts++;
      throw new RpcError("eth_getLogs", 413, "HTTP 413");
    }, opts(floored));
  } catch {
    /* expected */
  }
  check(floored.size === 8 && attempts === 4, `floor of 8: 64 → 32 → 16 → 8, then gives up (${attempts} attempts)`);

  let down = 0;
  try {
    await fetchAdaptive(1, 100, async () => {
      down++;
      throw new TypeError("fetch failed");
    }, opts(createChunkController({ min: 1, max: 50 })));
  } catch {
    /* expected */
  }
  check(down === 1, "an unreachable node is not retried with smaller ranges");

  // An unrecognized error still shrinks the range: an identical retry can never succeed.
  const unknown = createChunkController({ min: 1, max: 40 });
  const seen: number[] = [];
  const r2 = await fetchAdaptive(1, 1000, async (f, t) => {
    seen.push(t - f + 1);
    if (t - f + 1 > 10) throw new RpcError("eth_getLogs", 400, "something new from a provider", 400);
    return "ok";
  }, opts(unknown));
  check(r2.to === 10 && seen.join() === "40,20,10", `unrecognized error: 40 → 20 → 10, then accepted (${seen.join()})`);


  const clipped = await fetchAdaptive(90, 100, async (f, t) => [f, t], opts(createChunkController({ min: 1, max: 50 })));
  check(clipped.to === 100 && clipped.result.join() === "90,100", "the range is clipped to the limit");

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
})();
