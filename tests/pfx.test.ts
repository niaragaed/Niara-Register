/**
 * Certificate files (.p12) from opening to a verified PDF, offline. Every key,
 * certificate and file is made here and thrown away.
 *   - the right password opens the file; a wrong or empty password, a changed
 *     byte in the content and a changed MAC are refused with a message that
 *     says why; so is a file without a MAC;
 *   - no single changed byte anywhere in a file gives another key or
 *     certificate;
 *   - a certificate changed without the password, by the BMPString chunks of
 *     GHSA-gf9w-p28v-g2cc (node-forge < 1.4.6), is refused;
 *   - an RSA file, an EC file and files with a full chain, also one that mixes
 *     RSA and EC, sign a PDF that inspectPdfSignatures accepts, and a PDF
 *     changed afterwards is refused; the name and reason in the PDF read back
 *     as given, with any character.
 * Run: npm test
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import forge from "node-forge";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts } from "pdf-lib";
import { MissingMacError, openPfx, WrongPasswordError } from "../lib/pades/signers";
import { signPdf } from "../lib/pades/sign";
import { inspectPdfSignatures } from "../lib/pades/inspect";
import { normalizeName, type EuTrustList } from "../lib/pades/eu-trust";
import type { FrameworkId } from "../lib/pades/frameworks";

const PASSWORD = "correct horse";
const { asn1, pki } = forge;
const { Class, Type } = asn1;

// ---------------------------------------------------------------------------
// Throwaway keys and certificates (WebCrypto and pkijs)
// ---------------------------------------------------------------------------

type KeyKind = "rsa" | "P-256" | "P-384";
type Issued = { name: string; keys: CryptoKeyPair; cert: pkijs.Certificate; der: Buffer };

function generateKeys(kind: KeyKind): Promise<CryptoKeyPair> {
  return kind === "rsa"
    ? crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"],
      )
    : crypto.subtle.generateKey({ name: "ECDSA", namedCurve: kind }, true, ["sign", "verify"]);
}

let serial = 0;

/** A certificate for a new key, signed by `issuer` or by itself. */
async function issue(name: string, kind: KeyKind, ca: boolean, issuer?: Issued): Promise<Issued> {
  const keys = await generateKeys(kind);
  const cert = new pkijs.Certificate();
  cert.version = 2;
  cert.serialNumber = new asn1js.Integer({ value: ++serial });
  const setCn = (rdn: pkijs.RelativeDistinguishedNames, cn: string) =>
    rdn.typesAndValues.push(new pkijs.AttributeTypeAndValue({ type: "2.5.4.3", value: new asn1js.Utf8String({ value: cn }) }));
  setCn(cert.subject, name);
  setCn(cert.issuer, issuer?.name ?? name);
  cert.notBefore.value = new Date(Date.now() - 86_400_000);
  cert.notAfter.value = new Date(Date.now() + 365 * 86_400_000);
  const extension = (extnID: string, value: asn1js.BaseBlock) =>
    new pkijs.Extension({ extnID, critical: true, extnValue: value.toBER(false) });
  const keyUsage = ca ? { bits: 0x06, unusedBits: 1 } : { bits: 0xc0, unusedBits: 6 };
  cert.extensions = [
    extension("2.5.29.19", new pkijs.BasicConstraints({ cA: ca }).toSchema()),
    extension("2.5.29.15", new asn1js.BitString({ valueHex: new Uint8Array([keyUsage.bits]).buffer, unusedBits: keyUsage.unusedBits })),
  ];
  await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
  // Not cert.sign(): it leaves out the NULL that RFC 4055 requires for RSA.
  const { privateKey } = (issuer ?? { keys }).keys;
  const rsa = privateKey.algorithm.name !== "ECDSA";
  cert.signature = rsa
    ? new pkijs.AlgorithmIdentifier({ algorithmId: "1.2.840.113549.1.1.11", algorithmParams: new asn1js.Null() })
    : new pkijs.AlgorithmIdentifier({ algorithmId: "1.2.840.10045.4.3.2" });
  cert.signatureAlgorithm = cert.signature;
  const tbs = cert.encodeTBS().toBER(false);
  cert.tbsView = new Uint8Array(tbs);
  const raw = await crypto.subtle.sign({ name: privateKey.algorithm.name, hash: "SHA-256" }, privateKey, tbs);
  cert.signatureValue = new asn1js.BitString({ valueHex: rsa ? raw : pkijs.createCMSECDSASignature(raw) });
  const der = Buffer.from(cert.toSchema().toBER(false));
  return { name, keys, cert: pkijs.Certificate.fromBER(new Uint8Array(der).buffer), der };
}

// ---------------------------------------------------------------------------
// The .p12 file: certificates in clear, key encrypted, HMAC-SHA-256 over both
// ---------------------------------------------------------------------------

const seq = (...value: forge.asn1.Asn1[]) => asn1.create(Class.UNIVERSAL, Type.SEQUENCE, true, value);
const octets = (value: string) => asn1.create(Class.UNIVERSAL, Type.OCTETSTRING, false, value);
const oid = (value: string) => asn1.create(Class.UNIVERSAL, Type.OID, false, asn1.oidToDer(value).getBytes());
const integer = (value: number) => asn1.create(Class.UNIVERSAL, Type.INTEGER, false, asn1.integerToDer(value).getBytes());
const explicit0 = (value: forge.asn1.Asn1) => asn1.create(Class.CONTEXT_SPECIFIC, 0, true, [value]);
const derOf = (value: forge.asn1.Asn1) => asn1.toDer(value).getBytes();
const data = (content: string) => seq(oid(pki.oids.data), explicit0(octets(content)));

async function makeP12(leaf: Issued, chain: Issued[], iterations = 2048): Promise<Buffer> {
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", leaf.keys.privateKey)).toString("latin1");
  const shrouded = pki.encryptPrivateKeyInfo(asn1.fromDer(pkcs8), PASSWORD, { algorithm: "aes256", count: iterations });
  const certBags = [leaf, ...chain].map(({ der }) =>
    seq(oid(pki.oids.certBag), explicit0(seq(oid(pki.oids.x509Certificate), explicit0(octets(der.toString("latin1")))))),
  );
  const keyBag = seq(oid(pki.oids.pkcs8ShroudedKeyBag), explicit0(shrouded));
  const authSafe = derOf(seq(data(derOf(seq(...certBags))), data(derOf(seq(keyBag)))));

  const salt = forge.random.getBytesSync(16);
  const md = forge.md.sha256.create();
  const macKey = forge.pkcs12.generateKey(PASSWORD, forge.util.createBuffer(salt), 3, iterations, 32, md);
  const mac = forge.hmac.create();
  mac.start("sha256", macKey);
  mac.update(authSafe);
  const digestInfo = seq(
    seq(oid(pki.oids.sha256), asn1.create(Class.UNIVERSAL, Type.NULL, false, "")),
    octets(mac.getMac().getBytes()),
  );
  return Buffer.from(derOf(seq(integer(3), data(authSafe), seq(digestInfo, octets(salt), integer(iterations)))), "latin1");
}

const flipped = (bytes: Uint8Array, at: number) => {
  const out = Uint8Array.from(bytes);
  out[at] ^= 0x01;
  return out;
};

/** Where `part` is in `file`; it must be there exactly once. */
function find(file: Buffer, part: Uint8Array | string): number {
  const needle = Buffer.from(part as string, "latin1");
  const at = file.indexOf(needle);
  assert.ok(at >= 0 && file.indexOf(needle, at + 1) < 0, "found once");
  return at;
}

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

const MAC_REFUSED = (e: unknown) => {
  assert.ok(e instanceof WrongPasswordError, `WrongPasswordError, not ${e}`);
  assert.match(e.message, /MAC could not be verified/);
  return true;
};

async function testRefusals(label: string, leaf: Issued) {
  const p12 = await makeP12(leaf, []);
  const signer = await openPfx(p12, PASSWORD);
  assert.equal(signer.summary.subject, leaf.name, `${label}: opens with the right password`);
  assert.deepEqual(Buffer.from(signer.certificate), leaf.der, `${label}: certificate byte for byte`);

  for (const password of ["wrong", "", `${PASSWORD} `, PASSWORD.toUpperCase()]) {
    await assert.rejects(() => openPfx(p12, password), MAC_REFUSED, `${label}: password "${password}"`);
  }

  // Changed content, right password: the certificate and the encrypted key.
  const pfx = asn1.fromDer(p12.toString("latin1"));
  const [, , macData] = pfx.value as forge.asn1.Asn1[];
  const [digestInfo, salt] = macData.value as forge.asn1.Asn1[];
  const digest = (digestInfo.value as forge.asn1.Asn1[])[1].value as string;
  const certAt = find(p12, leaf.der);
  const digestAt = find(p12, digest);
  const changes = {
    "name in the certificate": certAt + leaf.der.indexOf(leaf.name),
    "last byte of the certificate": certAt + leaf.der.length - 1,
    // The MAC data (SEQUENCE header 2, DigestInfo header 2, algorithm 15,
    // OCTET STRING header 2) follows the encrypted key directly.
    "last byte of the encrypted key": digestAt - 22,
    "first byte of the MAC": digestAt,
    "last byte of the MAC": digestAt + digest.length - 1,
    "salt of the MAC": find(p12, salt.value as string),
  };
  for (const [what, at] of Object.entries(changes)) {
    await assert.rejects(() => openPfx(flipped(p12, at), PASSWORD), MAC_REFUSED, `${label}: ${what} changed`);
  }
  console.log(`ok - ${label}: right password opens; wrong, empty, changed content and changed MAC refused`);
}

/** Every byte of a file changed, one at a time: refused, or read as before. */
async function testEveryByte(leaf: Issued) {
  const p12 = await makeP12(leaf, [], 1);
  const readAsBefore: number[] = [];
  for (let at = 0; at < p12.length; at++) {
    let signer;
    try {
      signer = await openPfx(flipped(p12, at), PASSWORD);
    } catch (e) {
      const message = (e as Error).message;
      assert.ok(
        e instanceof WrongPasswordError || message.startsWith("Could not open the certificate file: "),
        `byte ${at}: refused with an unclear message: ${e}`,
      );
      continue;
    }
    assert.deepEqual(Buffer.from(signer.certificate), leaf.der, `byte ${at}: another certificate`);
    assert.equal(signer.chain.length, 0, `byte ${at}: another chain`);
    readAsBefore.push(at);
  }
  console.log(`ok - ${p12.length} single-byte changes: ${p12.length - readAsBefore.length} refused, ${readAsBefore.length} without effect [${readAsBefore}]`);
}

/**
 * GHSA-gf9w-p28v-g2cc: the MAC covers the joined chunks of the content. A
 * BMPString chunk gives a character above 0xFF, whose high bit the hash moves
 * into the byte before it. So changing that byte leaves the MAC as it was.
 */
async function testBmpStringChunks(leaf: Issued) {
  const p12 = await makeP12(leaf, []);
  const edit = (change: boolean, bmp: boolean) => {
    const pfx = asn1.fromDer(p12.toString("latin1"));
    const holder = ((pfx.value as forge.asn1.Asn1[])[1].value as forge.asn1.Asn1[])[1];
    const content = (holder.value as forge.asn1.Asn1[])[0].value as string;
    // The second byte of a 32-bit word of the hash, inside the holder's name.
    let i = content.lastIndexOf(leaf.name) + 4;
    while (i % 4 !== 1) i++;
    const before = String.fromCharCode(content.charCodeAt(i - 1) ^ (change ? 1 : 0));
    const chunk = bmp
      ? asn1.create(Class.UNIVERSAL, Type.BMPSTRING, false, String.fromCharCode(0x100 | content.charCodeAt(i)))
      : octets(content[i]);
    holder.value = [
      asn1.create(Class.UNIVERSAL, Type.OCTETSTRING, true, [octets(content.slice(0, i - 1) + before), chunk, octets(content.slice(i + 1))]),
    ];
    return Uint8Array.from(Buffer.from(derOf(pfx), "latin1"));
  };
  // Controls: real chunks are fine, and a plain change breaks the MAC.
  const chunked = await openPfx(edit(false, false), PASSWORD);
  assert.deepEqual(Buffer.from(chunked.certificate), leaf.der);
  await assert.rejects(() => openPfx(edit(true, false), PASSWORD), MAC_REFUSED);
  await assert.rejects(
    () => openPfx(edit(true, true), PASSWORD),
    /^Error: Could not open the certificate file: PKCS#7 Data chunk is not an OCTET STRING\.$/,
    "a certificate changed without the password is refused",
  );
  console.log("ok - GHSA-gf9w-p28v-g2cc: certificate changed behind the MAC is refused");
}

/**
 * RFC 7292 makes the MAC optional, and node-forge opens a file without one. So
 * anyone could remove it and then change a certificate without the password.
 */
async function testMissingMac(label: string, leaf: Issued) {
  const pfx = asn1.fromDer((await makeP12(leaf, [])).toString("latin1"));
  (pfx.value as forge.asn1.Asn1[]).pop();
  const noMac = Buffer.from(derOf(pfx), "latin1");
  const changed = flipped(noMac, find(noMac, leaf.der) + leaf.der.indexOf(leaf.name));
  for (const [what, file] of Object.entries({ untouched: noMac, "certificate changed": changed })) {
    await assert.rejects(() => openPfx(file, PASSWORD), MissingMacError, `${label} without a MAC, ${what}`);
  }
  console.log(`ok - ${label}: refused without a MAC`);
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

async function makePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([595, 842]).drawText("Test contract", { x: 50, y: 780, size: 14, font });
  return doc.save({ useObjectStreams: false });
}

/** A text of the signature dictionary, as a PDF reader shows it. */
async function signatureText(pdf: Uint8Array, key: "Name" | "Reason"): Promise<string> {
  const { catalog } = await PDFDocument.load(pdf);
  const fields = catalog.lookup(PDFName.of("AcroForm"), PDFDict).lookup(PDFName.of("Fields"), PDFArray);
  const value = fields.lookup(0, PDFDict).lookup(PDFName.of("V"), PDFDict).lookup(PDFName.of(key));
  assert.ok(value instanceof PDFString || value instanceof PDFHexString, `/${key} is a text`);
  return value.decodeText();
}

/** A trust list with `root` as its only CA, so that a chain can end in it. */
function trustOnly(root: Issued): EuTrustList {
  return {
    format: "niara-eu-trusted-cas/1",
    source: "test",
    generatedAt: new Date().toISOString(),
    lotl: { sequence: 1, issued: "", sha256: "", signerSha256: "" },
    lists: [],
    failures: [],
    cas: [
      {
        country: "LU",
        tsp: "Test TSP",
        service: "Test CA",
        usages: ["esig"],
        sha256: createHash("sha256").update(root.der).digest("hex"),
        subjectKey: createHash("sha256").update(normalizeName(root.cert.subject)).digest("hex").slice(0, 32),
        notAfter: root.cert.notAfter.value.toISOString().slice(0, 10),
        der: root.der.toString("base64"),
      },
    ],
  };
}

async function testSigning(label: string, framework: FrameworkId, leaf: Issued, chain: Issued[] = [], stranger?: Issued) {
  const signer = await openPfx(await makeP12(leaf, chain), PASSWORD);
  assert.equal(signer.summary.subject, leaf.name);
  assert.deepEqual(Buffer.from(signer.certificate), leaf.der, `${label}: certificate byte for byte`);
  assert.deepEqual(signer.chain.map((c) => Buffer.from(c)), chain.map((c) => c.der), `${label}: whole chain kept`);
  // Parentheses and "\\" have a meaning in a PDF string, and the low byte of
  // U+0129 is ")".
  const reason = "a) Cl\u00e1usula \\ \u0141\u0129";
  const signed = await signPdf(await makePdf(), signer, { signerName: signer.summary.subject, reason }, framework);
  assert.equal(await signatureText(signed, "Name"), leaf.name, `${label}: /Name`);
  assert.equal(await signatureText(signed, "Reason"), reason, `${label}: /Reason`);

  const root = chain.at(-1);
  const inspect = async (pdf: Uint8Array, trusted = root) => {
    const reports = await inspectPdfSignatures(pdf, { euTrustList: trusted ? async () => trustOnly(trusted) : null });
    assert.equal(reports.length, 1, `${label}: one signature`);
    return reports[0];
  };

  const report = await inspect(signed);
  assert.equal(report.error, undefined);
  assert.ok(report.digestMatches && report.signatureValid && report.coversWholeFile, `${label}: accepted`);
  assert.equal(report.signer?.commonName, leaf.name);
  assert.equal(report.chain.status, root ? "eu-trusted-list" : "incomplete", `${label}: chain`);
  if (stranger) {
    // The result comes from this chain, not from any trusted root.
    assert.equal((await inspect(signed, stranger)).chain.status, "untrusted", `${label}: another root`);
  }

  // Changed after signing: before and after the signature, and appended.
  const [, b, c, d] = report.byteRange;
  for (const at of [200, b - 1, c + Math.floor(d / 2)]) {
    const bad = await inspect(flipped(signed, at));
    assert.ok(!bad.digestMatches && !bad.signatureValid, `${label}: byte ${at} changed`);
  }
  const longer = new Uint8Array(signed.length + 1);
  longer.set(signed);
  longer[signed.length] = 0x0a;
  assert.equal((await inspect(longer)).coversWholeFile, false, `${label}: byte appended`);
  console.log(`ok - ${label}: signed PDF accepted, changed PDF refused`);
}

async function main() {
  const [rsaRoot, ecRoot] = await Promise.all([issue("Test RSA Root", "rsa", true), issue("Test EC Root", "P-384", true)]);
  const [rsaCa, ecCa] = await Promise.all([
    issue("Test RSA CA", "rsa", true, rsaRoot),
    issue("Test EC CA", "P-256", true, ecRoot),
  ]);
  const [rsa, ec, rsaUnderEc, ecUnderRsa, accented] = await Promise.all([
    issue("RSA HOLDER TEST", "rsa", false, rsaCa),
    issue("EC HOLDER TEST", "P-256", false, ecCa),
    issue("RSA HOLDER UNDER EC CA", "rsa", false, ecCa),
    issue("EC HOLDER UNDER RSA CA", "P-256", false, rsaCa),
    issue("JO\u00c3O \u0141UKASZ \u0128\u0129:123", "rsa", false, rsaCa),
  ]);

  await testRefusals("RSA file", rsa);
  await testRefusals("EC file", ec);
  await testEveryByte(ec);
  await testMissingMac("RSA file", rsa);
  await testMissingMac("EC file", ec);
  await testBmpStringChunks(rsa);
  await testBmpStringChunks(ec);

  await testSigning("RSA file", "br-icp", rsa);
  await testSigning("EC file", "eu-eidas", ec);
  await testSigning("RSA file with its full chain", "br-icp", rsa, [rsaCa, rsaRoot], ecRoot);
  await testSigning("EC file with its full chain", "eu-eidas", ec, [ecCa, ecRoot], rsaRoot);
  // node-forge can't read a certificate if its key or its signature is EC.
  await testSigning("RSA file with accents in the name", "br-icp", accented, [rsaCa, rsaRoot], ecRoot);
  await testSigning("RSA file from an EC CA", "eu-eidas", rsaUnderEc, [ecCa, ecRoot], rsaRoot);
  await testSigning("EC file from an RSA CA", "eu-eidas", ecUnderRsa, [rsaCa, rsaRoot], ecRoot);
  console.log("ok - certificate files");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
