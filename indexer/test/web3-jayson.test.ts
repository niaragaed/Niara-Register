/**
 * @solana/web3.js 1.x was written for jayson 4; package.json "overrides" gives
 * it jayson 5 (no stream-json, no uuid). A real Connection, with the options
 * index.ts uses, talks to a mock JSON-RPC server on 127.0.0.1 (never a real
 * RPC): one success and one JSON-RPC error, through jayson's browser client.
 */
import { Connection, PublicKey, SolanaJSONRPCError } from "@solana/web3.js";
import { createServer } from "node:http";
import { createRequire } from "node:module";

let failures = 0;
function check(c: boolean, d: string) {
  console.log(`${c ? "ok  " : "FAIL"} ${d}`);
  if (!c) failures++;
}

type Request = { jsonrpc: string; id: string; method: string; params: unknown[] };

const PROGRAM = new PublicKey("11111111111111111111111111111111");
const SIGNATURE = { signature: "5".repeat(88), slot: 1234, err: null, memo: null, blockTime: 1_766_000_000, confirmationStatus: "finalized" };

async function main() {
  // The version web3.js itself resolves, not the one this file would.
  const web3 = createRequire(createRequire(import.meta.url).resolve("@solana/web3.js"));
  const { version } = web3("jayson/package.json") as { version: string };
  check(version.startsWith("5."), `@solana/web3.js loads jayson 5 (${version})`);

  const requests: Request[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = JSON.parse(body) as Request;
      requests.push(r);
      const answer =
        r.method === "getSignaturesForAddress"
          ? { result: [SIGNATURE] }
          : { error: { code: -32005, message: "Node is behind by 42 slots", data: { numSlotsBehind: 42 } } };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: r.id, ...answer }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };

  try {
    const connection = new Connection(`http://127.0.0.1:${port}`, { commitment: "finalized", disableRetryOnRateLimit: true });

    const signatures = await connection.getSignaturesForAddress(PROGRAM, { limit: 10 }, "finalized");
    check(signatures.length === 1 && signatures[0].signature === SIGNATURE.signature && signatures[0].slot === 1234, "success: the result reaches the caller");

    let error: unknown = null;
    try {
      await connection.getSlot("finalized");
    } catch (e) {
      error = e;
    }
    check(error instanceof SolanaJSONRPCError, "JSON-RPC error: rejected as SolanaJSONRPCError");
    const rpcError = error as { code?: unknown; message?: string; data?: { numSlotsBehind?: number } } | null;
    check(rpcError?.code === -32005 && rpcError.data?.numSlotsBehind === 42, "JSON-RPC error: code and data are kept");
    check(/Node is behind by 42 slots/.test(rpcError?.message ?? ""), "JSON-RPC error: the server's message is kept");

    check(requests.map((r) => r.method).join() === "getSignaturesForAddress,getSlot", "one request per call, no retry");
    check(requests.every((r) => r.jsonrpc === "2.0" && typeof r.id === "string" && r.id.length > 0), "requests are JSON-RPC 2.0 with a generated id");
    check(new Set(requests.map((r) => r.id)).size === 2, "each request has its own id");
    const [address, options] = requests[0].params as [string, { limit?: number; commitment?: string }];
    check(address === PROGRAM.toBase58() && options.limit === 10 && options.commitment === "finalized", "params are sent as web3.js built them");
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else console.log("\nall checks passed");
}

void main();
