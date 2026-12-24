/**
 * node-forge's OID encoding (GHSA-4642-5mcj-2rqw, fixed in 1.4.1). openPfx
 * re-encodes every certificate of the file through asn1.oidToDer(), so:
 *   - an OID whose first arcs are out of range throws, instead of silently
 *     becoming another OID (the advisory's strings became rsaEncryption);
 *   - a certificate with an OID above 2.47 (two-byte first subidentifier,
 *     which 1.4.0 misread) comes out of openPfx byte for byte, and its OID
 *     reads the same in node-forge and in pkijs, which inspect.ts uses.
 * Run: npm test
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import forge from "node-forge";
import * as pkijs from "pkijs";
import { openPfx } from "../lib/pades/signers";

const RSA_ENCRYPTION = "2a864886f70d010101";
const HIGH_OID = "2.999.7";

async function main() {
  assert.equal(forge.asn1.oidToDer("1.2.840.113549.1.1.1").toHex(), RSA_ENCRYPTION);
  for (const oid of ["0.42.840.113549.1.1.1", "4294977127.18.840.113549.1.1.1", "3.1.1", "1.40.1"]) {
    assert.throws(() => forge.asn1.oidToDer(oid), /Invalid OID/, `${oid} is refused`);
  }

  // X.690 8.19.4: 2.999 is the single subidentifier 1079, 0x88 0x37.
  assert.equal(forge.asn1.oidToDer(HIGH_OID).toHex(), "883707");
  assert.equal(forge.asn1.derToOid(forge.util.createBuffer(forge.util.hexToBytes("883707"))), HIGH_OID);

  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const key = forge.pki.privateKeyFromPem(privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date("2026-01-01T00:00:00Z");
  cert.validity.notAfter = new Date("2036-01-01T00:00:00Z");
  const name = [{ name: "commonName", value: "OID TEST" }];
  cert.setSubject(name);
  cert.setIssuer(name);
  cert.setExtensions([{ id: HIGH_OID, value: "\x05\x00" }]);
  cert.sign(key, forge.md.sha256.create());
  const original = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), "latin1");

  const p12 = forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(key, [cert], "pw", { algorithm: "aes256" })).getBytes();
  const signer = await openPfx(new Uint8Array(Buffer.from(p12, "latin1")), "pw");
  assert.equal(signer.summary.subject, "OID TEST");
  assert.deepEqual(Buffer.from(signer.certificate), original, "openPfx keeps the certificate's bytes");
  const parsed = pkijs.Certificate.fromBER(signer.certificate.slice().buffer as ArrayBuffer);
  assert.deepEqual(parsed.extensions?.map((e) => e.extnID), [HIGH_OID]);

  console.log("ok - pades OIDs");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
