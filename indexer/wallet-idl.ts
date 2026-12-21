import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";

/**
 * The Niara Wallet program's IDL, vendored from niara-wallet (see
 * vendor/niara-wallet/SOURCE.json for the source commit), and a Borsh decoder
 * driven by it: instructions, Anchor events and accounts are decoded from the
 * IDL's own type definitions, never from hand-written offsets.
 *
 * Every vendored file is checked against SOURCE.json (sha256) when it is
 * loaded: a file that was edited by hand, or replaced without updating the
 * manifest, stops the Wallet source instead of decoding with the wrong layout.
 *
 * Decoded values are JSON-safe, for the `args` / `events` jsonb columns:
 * u64/i64/u128 as decimal strings, pubkeys in base58, fixed byte arrays and
 * `bytes` as lowercase hex, enums as { variant, fields }.
 */

// ── vendored files ────────────────────────────────────────────────────────────────

export type VendoredFile = { path: string; source: string; gitBlob: string; sha256: string };
export type VendorManifest = { repository: string; commit: string; committedAt: string; program: string; network: string; files: VendoredFile[] };

const VENDOR_DIR = new URL("./vendor/niara-wallet/", import.meta.url);

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function readManifest(): VendorManifest {
  return JSON.parse(readFileSync(new URL("SOURCE.json", VENDOR_DIR), "utf8")) as VendorManifest;
}

/** Reads a vendored file of the indexer and checks it against the manifest. Throws on any mismatch. */
export function readVendored(name: string, manifest: VendorManifest = readManifest()): Buffer {
  const entry = manifest.files.find((f) => f.path === `indexer/vendor/niara-wallet/${name}`);
  if (!entry) throw new Error(`vendored ${name} is not listed in vendor/niara-wallet/SOURCE.json`);
  const bytes = readFileSync(new URL(name, VENDOR_DIR));
  const digest = sha256Hex(bytes);
  if (digest !== entry.sha256) {
    throw new Error(`vendored ${name}: sha256 ${digest} differs from SOURCE.json (${entry.sha256}, ${entry.source} at ${manifest.commit.slice(0, 7)})`);
  }
  return bytes;
}

// ── IDL types ─────────────────────────────────────────────────────────────────────

export type IdlType =
  | "bool"
  | "u8"
  | "i8"
  | "u16"
  | "i16"
  | "u32"
  | "i32"
  | "u64"
  | "i64"
  | "u128"
  | "i128"
  | "pubkey"
  | "string"
  | "bytes"
  | { array: [IdlType, number] }
  | { vec: IdlType }
  | { option: IdlType }
  | { defined: { name: string } };

export type IdlField = { name: string; type: IdlType; docs?: string[] };
export type IdlTypeDef =
  | { name: string; type: { kind: "struct"; fields: IdlField[] } }
  | { name: string; type: { kind: "enum"; variants: { name: string; fields?: (IdlField | IdlType)[] }[] } };

export type IdlInstruction = {
  name: string;
  discriminator: number[];
  accounts: { name: string; signer?: boolean; writable?: boolean }[];
  args: IdlField[];
};

export type Idl = {
  address: string;
  metadata: { name: string; version: string };
  instructions: IdlInstruction[];
  accounts: { name: string; discriminator: number[] }[];
  events: { name: string; discriminator: number[] }[];
  types: IdlTypeDef[];
};

export type Decoded = null | boolean | number | string | Decoded[] | { [key: string]: Decoded };

/** Borsh reader over one buffer; every read is bounds-checked. */
class BorshReader {
  offset = 0;
  constructor(readonly buf: Buffer) {}
  private need(n: number): void {
    if (this.offset + n > this.buf.length) throw new Error(`borsh: read past the end (${this.offset} + ${n} > ${this.buf.length})`);
  }
  bytes(n: number): Buffer {
    this.need(n);
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }
  u8(): number {
    this.need(1);
    return this.buf[this.offset++];
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return v;
  }
  get remaining(): number {
    return this.buf.length - this.offset;
  }
}

/** Decodes IDL-typed values. `types` are the IDL's defined types. */
export function createIdlDecoder(idl: Idl) {
  const defined = new Map(idl.types.map((t) => [t.name, t]));

  function read(r: BorshReader, type: IdlType): Decoded {
    if (typeof type === "string") {
      switch (type) {
        case "bool": {
          const b = r.u8();
          if (b > 1) throw new Error(`borsh: invalid bool ${b}`);
          return b === 1;
        }
        case "u8":
          return r.u8();
        case "i8":
          return r.bytes(1).readInt8(0);
        case "u16":
          return r.bytes(2).readUInt16LE(0);
        case "i16":
          return r.bytes(2).readInt16LE(0);
        case "u32":
          return r.bytes(4).readUInt32LE(0);
        case "i32":
          return r.bytes(4).readInt32LE(0);
        case "u64":
          return r.bytes(8).readBigUInt64LE(0).toString();
        case "i64":
          return r.bytes(8).readBigInt64LE(0).toString();
        case "u128":
        case "i128": {
          const b = r.bytes(16);
          let v = (b.readBigUInt64LE(8) << BigInt(64)) | b.readBigUInt64LE(0);
          if (type === "i128" && b[15] & 0x80) v -= BigInt(1) << BigInt(128);
          return v.toString();
        }
        case "pubkey":
          return new PublicKey(r.bytes(32)).toBase58();
        case "string": {
          const n = r.u32();
          return r.bytes(n).toString("utf8");
        }
        case "bytes": {
          const n = r.u32();
          return r.bytes(n).toString("hex");
        }
      }
      throw new Error(`borsh: unknown type ${String(type)}`);
    }
    if ("array" in type) {
      const [inner, n] = type.array;
      if (inner === "u8") return r.bytes(n).toString("hex");
      return Array.from({ length: n }, () => read(r, inner));
    }
    if ("vec" in type) {
      const n = r.u32();
      if (n > r.remaining) throw new Error(`borsh: vec length ${n} longer than the data`);
      return Array.from({ length: n }, () => read(r, type.vec));
    }
    if ("option" in type) {
      const tag = r.u8();
      if (tag === 0) return null;
      if (tag !== 1) throw new Error(`borsh: invalid option tag ${tag}`);
      return read(r, type.option);
    }
    return readDefined(r, type.defined.name);
  }

  function readFields(r: BorshReader, fields: IdlField[]): { [key: string]: Decoded } {
    const out: { [key: string]: Decoded } = {};
    for (const f of fields) out[f.name] = read(r, f.type);
    return out;
  }

  function readDefined(r: BorshReader, name: string): Decoded {
    const def = defined.get(name);
    if (!def) throw new Error(`IDL: type ${name} is not defined`);
    if (def.type.kind === "struct") return readFields(r, def.type.fields);
    const index = r.u8();
    const variant = def.type.variants[index];
    if (!variant) throw new Error(`borsh: ${name} has no variant ${index}`);
    const fields = variant.fields ?? [];
    if (fields.length === 0) return { variant: variant.name, index, fields: {} };
    if (typeof fields[0] === "object" && "name" in (fields[0] as object)) {
      return { variant: variant.name, index, fields: readFields(r, fields as IdlField[]) };
    }
    return { variant: variant.name, index, fields: (fields as IdlType[]).map((t) => read(r, t)) };
  }

  /** Decodes `fields` (an instruction's args or a struct's fields) and requires the data to end exactly there. */
  function decodeFields(data: Buffer, fields: IdlField[], what: string): { [key: string]: Decoded } {
    const r = new BorshReader(data);
    const out = readFields(r, fields);
    if (r.remaining !== 0) throw new Error(`${what}: ${r.remaining} trailing byte(s)`);
    return out;
  }

  /** Decodes the defined type `name` (an event's fields) and requires the data to end exactly there. */
  function decodeType(data: Buffer, name: string, what: string): Decoded {
    const r = new BorshReader(data);
    const out = readDefined(r, name);
    if (r.remaining !== 0) throw new Error(`${what}: ${r.remaining} trailing byte(s)`);
    return out;
  }

  return { decodeFields, decodeType };
}

// ── the vendored Niara Wallet IDL ─────────────────────────────────────────────────

let cached: Idl | null = null;

/** The vendored IDL, checked against the manifest. */
export function walletIdl(): Idl {
  if (!cached) cached = JSON.parse(readVendored("niara_wallet.json").toString("utf8")) as Idl;
  return cached;
}

/** Anchor discriminator of a name with its namespace ("event:Name", "account:Name", "global:name"). */
export function anchorDiscriminator(preimage: string): Buffer {
  return createHash("sha256").update(preimage).digest().subarray(0, 8);
}
