import { PublicKey } from "@solana/web3.js";
import { sha256Hex, readVendored } from "./wallet-idl";
import { isBudgetPaused } from "./cu-budget";
import type { JsonRpc } from "./exchange-rpc";

/**
 * Program guard of the Niara Wallet source: the source decodes only what the
 * vendored IDL describes, so it runs only while the deployed program is a
 * binary it knows.
 *
 * How the binary is identified, as the Wallet app does it (niara-wallet
 * app/src/lib/program-version.ts, GET /api/program): the program account of
 * the upgradeable loader points to its ProgramData account, which holds a
 * 45-byte header (state tag 3, last deployed slot, upgrade authority option)
 * then the ELF, zero-padded when a smaller binary replaced a bigger one. The
 * sha256 of the ELF with the trailing zeros trimmed is compared with the
 * vendored list (vendor/niara-wallet/program-binaries.json, w7j-2026-12-16).
 *
 * When: a full read at start (each time the indexer lease is taken), then a
 * 45-byte read of the header every `intervalMs`. An upgrade always rewrites
 * the header's slot, so a changed slot or authority triggers a full read and
 * a new hash. CU: getAccountInfo 10 per call: 20 at start, 10 per interval
 * (1,440 CU/day at 10 min), plus 20 after an upgrade.
 *
 * Unknown binary, unreadable program (RPC error, account missing, not an
 * upgradeable program) → status `unknown` / `unreadable`: the Wallet source
 * pauses (no signature is listed, its cursor stays) with one log line per
 * change of state, and /health shows it. The other sources keep running. A
 * known binary again → the source resumes from its cursor, so nothing is
 * skipped.
 */

export const UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
export const PROGRAM_DATA_HEADER = 45;

export type KnownBinary = { id: string; sha256: string; size: number; instructions: string[] };

export type GuardStatus = "unchecked" | "known" | "unknown" | "unreadable";

export type GuardState = {
  status: GuardStatus;
  /** Vendored id of the deployed binary (known), else null. */
  binary: string | null;
  sha256: string | null;
  size: number | null;
  /** ProgramData header: last deployed slot. */
  deployedSlot: number | null;
  programData: string | null;
  checkedAt: string | null;
  /** Why it is unreadable / unknown. */
  reason: string | null;
};

export function vendoredBinaries(): KnownBinary[] {
  return JSON.parse(readVendored("program-binaries.json").toString("utf8")) as KnownBinary[];
}

/** The ELF without the zero padding an upgrade to a smaller binary leaves (the app's trimPadding). */
export function trimPadding(elf: Uint8Array): Uint8Array {
  let end = elf.length;
  while (end > 0 && elf[end - 1] === 0) end--;
  return elf.subarray(0, end);
}

type AccountValue = { data: [string, string]; owner: string; executable: boolean } | null;

/** Header of a ProgramData account: tag 3, slot (u64), upgrade authority (option pubkey). */
export function parseProgramDataHeader(data: Buffer): { slot: number; authority: string | null } {
  if (data.length < 13 || data.readUInt32LE(0) !== 3) throw new Error("not an upgradeable ProgramData account");
  const slot = Number(data.readBigUInt64LE(4));
  const authority = data[12] === 1 && data.length >= PROGRAM_DATA_HEADER ? new PublicKey(data.subarray(13, 45)).toBase58() : null;
  return { slot, authority };
}

export function createProgramGuard(deps: {
  network: string;
  programId: string;
  rpc: JsonRpc;
  binaries?: KnownBinary[];
  intervalMs: number;
  now?: () => number;
  log?: { info(m: string): void; warn(m: string): void; error(m: string): void };
}) {
  const { network, programId, rpc } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? { info: (m: string) => console.log(m), warn: (m: string) => console.warn(m), error: (m: string) => console.error(m) };
  const binaries = deps.binaries ?? vendoredBinaries();
  const listed = binaries.map((b) => b.id).join(", ");

  let state: GuardState = { status: "unchecked", binary: null, sha256: null, size: null, deployedSlot: null, programData: null, checkedAt: null, reason: null };
  let header: { slot: number; authority: string | null } | null = null;
  let lastCheck = -Infinity;

  async function account(address: string, slice?: { offset: number; length: number }): Promise<AccountValue> {
    const r = await rpc<{ value: AccountValue }>("getAccountInfo", [address, { encoding: "base64", commitment: "finalized", ...(slice ? { dataSlice: slice } : {}) }]);
    return r?.value ?? null;
  }

  function set(next: GuardState): void {
    const changed = next.status !== state.status || next.sha256 !== state.sha256;
    state = next;
    if (!changed) return;
    const where = `[wallet] ${network}: program guard —`;
    if (next.status === "known") log.info(`${where} deployed binary ${next.binary} (sha256 ${next.sha256}, slot ${next.deployedSlot}) is known — Wallet source running`);
    else if (next.status === "unknown") log.error(`${where} deployed binary sha256 ${next.sha256} (${next.size} bytes, slot ${next.deployedSlot}) is not in the vendored list (${listed}) — Wallet source paused; vendor the new IDL and binary from niara-wallet, then redeploy`);
    else if (next.status === "unreadable") log.error(`${where} program ${programId} could not be read (${next.reason}) — Wallet source paused until it can`);
  }

  /** Reads the whole ProgramData and hashes the binary. */
  async function full(): Promise<GuardState> {
    const at = new Date(now()).toISOString();
    try {
      const program = await account(programId);
      if (!program) throw new Error("program account not found");
      if (program.owner !== UPGRADEABLE_LOADER || !program.executable) throw new Error(`not an upgradeable program (owner ${program.owner})`);
      const raw = Buffer.from(program.data[0], "base64");
      if (raw.length < 36 || raw.readUInt32LE(0) !== 2) throw new Error("program account does not point to a ProgramData account");
      const programData = new PublicKey(raw.subarray(4, 36)).toBase58();
      const pd = await account(programData);
      if (!pd) throw new Error("ProgramData account not found");
      const data = Buffer.from(pd.data[0], "base64");
      header = parseProgramDataHeader(data);
      if (data.length <= PROGRAM_DATA_HEADER) throw new Error("ProgramData holds no binary");
      const elf = trimPadding(data.subarray(PROGRAM_DATA_HEADER));
      const sha256 = sha256Hex(elf);
      const known = binaries.find((b) => b.sha256 === sha256) ?? null;
      return {
        status: known ? "known" : "unknown",
        binary: known?.id ?? null,
        sha256,
        size: elf.length,
        deployedSlot: header.slot,
        programData,
        checkedAt: at,
        reason: known ? null : "binary not in the vendored list",
      };
    } catch (error) {
      // A spent CU budget is not a program problem: the chain loop waits it out.
      if (isBudgetPaused(error)) throw error;
      header = null;
      return { ...state, status: "unreadable", checkedAt: at, reason: (error as Error).message };
    }
  }

  return {
    /** Full check (at start and whenever the header changed). */
    async check(): Promise<GuardState> {
      lastCheck = now();
      set(await full());
      return state;
    },
    /** At most every intervalMs: the 45-byte header; a full read only when it changed (or nothing was read yet). */
    async maybeRecheck(): Promise<GuardState> {
      if (now() - lastCheck < deps.intervalMs) return state;
      lastCheck = now();
      if (!header || !state.programData || state.status === "unreadable") {
        set(await full());
        return state;
      }
      try {
        const pd = await account(state.programData, { offset: 0, length: PROGRAM_DATA_HEADER });
        if (!pd) throw new Error("ProgramData account not found");
        const h = parseProgramDataHeader(Buffer.from(pd.data[0], "base64"));
        if (h.slot !== header.slot || h.authority !== header.authority) {
          log.info(`[wallet] ${network}: program guard — ProgramData changed (slot ${header.slot} → ${h.slot}); hashing the deployed binary again`);
          set(await full());
        } else {
          state = { ...state, checkedAt: new Date(now()).toISOString() };
        }
      } catch (error) {
        if (isBudgetPaused(error)) throw error;
        header = null;
        set({ ...state, status: "unreadable", checkedAt: new Date(now()).toISOString(), reason: (error as Error).message });
      }
      return state;
    },
    get state(): GuardState {
      return state;
    },
    /** The source runs only on a known binary. */
    get open(): boolean {
      return state.status === "known";
    },
  };
}

export type ProgramGuard = ReturnType<typeof createProgramGuard>;
