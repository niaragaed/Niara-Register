import { ANCHOR_EVENT_IX_TAG, base58Decode, eventAuthority } from "./exchange-decode";
import { createIdlDecoder, walletIdl, type Decoded, type Idl } from "./wallet-idl";

/**
 * Decodes Niara Wallet transactions (program 62hYjowY…, niara-wallet
 * programs/niara_wallet) from getTransaction(encoding "json") with the
 * vendored IDL. Pure functions over the node's JSON, so the test fixtures are
 * the same input as production.
 *
 * One transaction can hold several invocations of the program: each top-level
 * instruction of the program, and each call into the program from another
 * program (CPI). Every invocation becomes one record, keyed by
 * (signature, ix_index, inner_index): ix_index is the top-level instruction's
 * position in the message, inner_index the position of the CPI in that
 * instruction's inner list (-1 for the top-level instruction itself).
 *
 * Events reach the transaction two ways, and both are attributed to the
 * invocation that emitted them:
 * - `emit!` (owner path, create_wallet, config): a "Program data:" log line,
 *   read only inside the program's own frame (tracked through the invoke /
 *   success stack), so another program cannot forge one by citing our address;
 * - `emit_cpi!` (agent path, charges, expire_delegation): an inner instruction
 *   of the program to itself, EVENT_IX_TAG + discriminator + Borsh fields, with
 *   the `__event_authority` PDA as account. Only the program can sign for that
 *   PDA, so in a successful transaction such an instruction is the program's.
 */

export type RawInstruction = { programIdIndex: number; accounts: number[]; data: string; stackHeight?: number | null };

/** getTransaction(signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }). */
export type RawWalletTransaction = {
  slot: number;
  blockTime: number | null;
  transaction: {
    signatures: string[];
    message: { accountKeys: string[]; instructions: RawInstruction[] };
  };
  meta: {
    err: unknown;
    logMessages?: string[] | null;
    loadedAddresses?: { writable: string[]; readonly: string[] } | null;
    innerInstructions?: { index: number; instructions: RawInstruction[] }[] | null;
    preTokenBalances?: { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }[] | null;
    postTokenBalances?: { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }[] | null;
  } | null;
};

export type DecodedEvent = { name: string; fields: { [key: string]: Decoded }; via: "log" | "cpi" };

export type Invocation = {
  ixIndex: number;
  /** -1: a top-level instruction of the program; ≥ 0: a call into the program from another program, at this position of the inner list. */
  innerIndex: number;
  /** IDL instruction name, or null when the data matches no instruction of the vendored IDL. */
  instruction: string | null;
  /** First 8 bytes of the instruction data, hex. */
  discriminator: string;
  args: { [key: string]: Decoded } | null;
  /** IDL account name → address, in the instruction's account order. */
  accounts: Record<string, string>;
  /** Accounts after the IDL's list (an owner action's `remaining_accounts`). */
  remaining: string[];
  events: DecodedEvent[];
  /** Why the instruction data could not be decoded (null when it was). */
  decodeError: string | null;
};

export type DecodedWalletTransaction = {
  signature: string;
  slot: number;
  blockTime: number | null;
  invocations: Invocation[];
  /** Decimals by mint, from the transaction's own token balances (no extra request). */
  mintDecimals: Map<string, number>;
  /** The node cut the log (events emitted with `emit!` after the cut are missing). */
  logsTruncated: boolean;
  /**
   * The log's program frames did not line up with the invocations, so no
   * `emit!` event of this transaction was attributed (the records keep what
   * the instruction data says; nothing is guessed).
   */
  logEventsDropped: boolean;
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Instruction and event lookup tables for one IDL. */
export function createWalletDecoder(idl: Idl = walletIdl()) {
  const decoder = createIdlDecoder(idl);
  const programId = idl.address;
  const authority = eventAuthority(programId);
  const instructions = new Map(idl.instructions.map((i) => [hex(Buffer.from(i.discriminator)), i]));
  const events = new Map(idl.events.map((e) => [hex(Buffer.from(e.discriminator)), e.name]));

  /** An event's body (after its 8-byte discriminator), or null when the discriminator is not one of the IDL's events. */
  function decodeEvent(data: Buffer, via: "log" | "cpi"): DecodedEvent | null {
    if (data.length < 8) return null;
    const name = events.get(hex(data.subarray(0, 8)));
    if (!name) return null;
    const fields = decoder.decodeType(data.subarray(8), name, `event ${name}`) as { [key: string]: Decoded };
    return { name, fields, via };
  }

  function decodeInstruction(data: Buffer, accountKeys: string[]): Omit<Invocation, "ixIndex" | "innerIndex" | "events"> {
    const discriminator = hex(data.subarray(0, 8));
    const ix = data.length >= 8 ? instructions.get(discriminator) : undefined;
    if (!ix) return { instruction: null, discriminator, args: null, accounts: {}, remaining: accountKeys, decodeError: "no instruction of the IDL has this discriminator" };
    const accounts: Record<string, string> = {};
    ix.accounts.forEach((a, i) => {
      if (accountKeys[i] !== undefined) accounts[a.name] = accountKeys[i];
    });
    const remaining = accountKeys.slice(ix.accounts.length);
    try {
      const args = decoder.decodeFields(data.subarray(8), ix.args, `instruction ${ix.name}`);
      return { instruction: ix.name, discriminator, args, accounts, remaining, decodeError: null };
    } catch (error) {
      return { instruction: ix.name, discriminator, args: null, accounts, remaining, decodeError: (error as Error).message };
    }
  }

  /**
   * Every invocation of the program in a successful transaction, with its
   * decoded instruction and events. A failed transaction returns no
   * invocation (its instructions changed nothing).
   */
  function decodeTransaction(tx: RawWalletTransaction): DecodedWalletTransaction {
    const signature = tx.transaction.signatures[0];
    const mintDecimals = new Map<string, number>();
    for (const b of [...(tx.meta?.preTokenBalances ?? []), ...(tx.meta?.postTokenBalances ?? [])]) mintDecimals.set(b.mint, b.uiTokenAmount.decimals);
    const base = { signature, slot: tx.slot, blockTime: tx.blockTime, mintDecimals };
    if (!tx.meta || tx.meta.err) return { ...base, invocations: [], logsTruncated: false, logEventsDropped: false };

    const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
    const keyOf = (i: number) => {
      const k = keys[i];
      if (k === undefined) throw new Error(`${signature}: account index ${i} outside the account keys`);
      return k;
    };
    const invocations: Invocation[] = [];
    // Stack height of each invocation, index-aligned with `invocations`; only used to find an event's owner.
    const heights: (number | null)[] = [];
    const inner = new Map((tx.meta.innerInstructions ?? []).map((g) => [g.index, g.instructions]));

    tx.transaction.message.instructions.forEach((ix, i) => {
      if (keyOf(ix.programIdIndex) === programId) {
        invocations.push({ ixIndex: i, innerIndex: -1, events: [], ...decodeInstruction(base58Decode(ix.data), ix.accounts.map(keyOf)) });
        heights.push(1);
      }
      const top = keyOf(ix.programIdIndex) === programId ? invocations[invocations.length - 1] : null;
      (inner.get(i) ?? []).forEach((iix, j) => {
        if (keyOf(iix.programIdIndex) !== programId) return;
        const data = base58Decode(iix.data);
        const isEvent = data.length >= 16 && data.subarray(0, 8).equals(ANCHOR_EVENT_IX_TAG) && keyOf(iix.accounts[0]) === authority;
        if (!isEvent) {
          invocations.push({ ixIndex: i, innerIndex: j, events: [], ...decodeInstruction(data, iix.accounts.map(keyOf)) });
          heights.push(iix.stackHeight ?? null);
          return;
        }
        // The emitting invocation: the nearest earlier one of this instruction that sits one level up.
        const height = iix.stackHeight ?? null;
        let owner = top;
        for (let k = invocations.length - 1; k >= 0; k--) {
          const h = heights[k];
          if (invocations[k].ixIndex === i && (height === null || h === null || h < height)) {
            owner = invocations[k];
            break;
          }
        }
        const event = decodeEvent(data.subarray(8), "cpi");
        if (owner && event) owner.events.push(event);
      });
    });

    // emit! events: "Program data:" lines inside one of the program's own frames.
    // Frames of the program opened from another program's frame (or at depth 1)
    // are invocations, in the same order as above; a frame of the program opened
    // from its own frame is an emit_cpi self-call and belongs to its parent.
    const logs = tx.meta.logMessages ?? [];
    const logsTruncated = logs.some((l) => l === "Log truncated" || l.startsWith("Log truncated"));
    const stack: { program: string; owner: number | null }[] = [];
    let counted = 0;
    const fromLogs: { owner: number; event: DecodedEvent }[] = [];
    for (const line of logs) {
      const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
      if (invoke) {
        const program = invoke[1];
        const parent = stack[stack.length - 1];
        let owner: number | null = null;
        if (program === programId) owner = parent && parent.program === programId ? parent.owner : counted++;
        stack.push({ program, owner });
        continue;
      }
      if (/^Program \w+ (success|failed)/.test(line)) {
        stack.pop();
        continue;
      }
      if (line.startsWith("Program data: ")) {
        const frame = stack[stack.length - 1];
        if (!frame || frame.program !== programId || frame.owner === null) continue;
        const event = decodeEvent(Buffer.from(line.slice("Program data: ".length), "base64"), "log");
        if (event) fromLogs.push({ owner: frame.owner, event });
      }
    }
    // Frames and invocations must line up (a truncated log may only miss the last ones).
    const aligned = logsTruncated ? counted <= invocations.length : counted === invocations.length;
    if (aligned) for (const { owner, event } of fromLogs) invocations[owner]?.events.push(event);
    // Log events first, as emitted (emit! runs before the handler returns; emit_cpi events were added above in order).
    for (const v of invocations) v.events.sort((a, b) => (a.via === b.via ? 0 : a.via === "log" ? -1 : 1));

    return { ...base, invocations, logsTruncated, logEventsDropped: !aligned };
  }

  return { programId, decodeTransaction, decodeInstruction, decodeEvent, decoder };
}
