// Test helper: builds JPEG files with C2PA Content Credentials, signed with the ES256 test key and chain from the
// C2PA reference implementation (tests/fixtures/c2pa/es256.*, c2pa-rs, MIT/Apache-2.0). Not for production use.
// Structure as in C2PA 2.x: manifest store "c2pa" > manifest > assertion store, claim (v1), COSE_Sign1 signature;
// hard binding c2pa.hash.data excluding the APP11 segment.
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto");

const FIX = path.join(__dirname, "fixtures", "c2pa");
const IPTC = "http://cv.iptc.org/newscodes/digitalsourcetype/";

/* ---------- CBOR encoder (only what is needed) ---------- */
function head(major, n, fixed32) {
  if (fixed32) return Buffer.from([major << 5 | 26, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  if (n < 24) return Buffer.from([major << 5 | n]);
  if (n < 256) return Buffer.from([major << 5 | 24, n]);
  if (n < 65536) return Buffer.from([major << 5 | 25, n >> 8, n & 255]);
  return Buffer.from([major << 5 | 26, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
}
class U32 { constructor(n) { this.n = n; } } // an unsigned integer always written in 4 bytes (stable sizes)
function cbor(v) {
  if (v instanceof U32) return head(0, v.n, true);
  if (v === null) return Buffer.from([0xF6]);
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") { const b = Buffer.from(v, "utf8"); return Buffer.concat([head(3, b.length), b]); }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  if (v && v.tag != null) return Buffer.concat([head(6, v.tag), cbor(v.value)]);
  const keys = Object.keys(v);
  return Buffer.concat([head(5, keys.length), ...keys.flatMap(k => [cbor(k), cbor(v[k])])]);
}

/* ---------- JUMBF ---------- */
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const box = (type, payload) => Buffer.concat([u32(8 + payload.length), Buffer.from(type, "latin1"), payload]);
const UUID = tag => Buffer.from(Buffer.from(tag, "latin1").toString("hex") + "00110010800000aa00389b71", "hex");
function superbox(label, uuidTag, contents) {
  const jumd = box("jumd", Buffer.concat([UUID(uuidTag), Buffer.from([0x03]), Buffer.from(label + "\0", "utf8")]));
  return box("jumb", Buffer.concat([jumd, ...contents]));
}
const payloadOf = sb => sb.subarray(8); // what a hashed URI's hash covers: the superbox without its own header
const sha256 = b => crypto.createHash("sha256").update(b).digest();

/* ---------- signing ---------- */
const KEY = crypto.createPrivateKey(fs.readFileSync(path.join(FIX, "es256.pem")));
const CHAIN = [...fs.readFileSync(path.join(FIX, "es256.pub"), "utf8").matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)]
  .map(m => Buffer.from(m[1].replace(/\s+/g, ""), "base64"));
function sign(claimBytes) {
  const protectedBytes = cbor(new Map([[1, -7], [33, CHAIN]]));
  const tbs = cbor(["Signature1", protectedBytes, Buffer.alloc(0), claimBytes]);
  const sig = crypto.sign("sha256", tbs, { key: KEY, dsaEncoding: "ieee-p1363" });
  return cbor({ tag: 18, value: [protectedBytes, new Map(), null, sig] });
}

/** A small real JPEG without credentials (from the c2pa-rs fixtures), split after SOI. */
const BASE = fs.readFileSync(path.join(FIX, "earth_apollo17.jpg"));

/**
 * Builds a JPEG with Content Credentials.
 * opts.source: IPTC digital source type ("trainedAlgorithmicMedia", "compositeWithTrainedAlgorithmicMedia", or null)
 * opts.ingredientSource: put the AI label into an ingredient manifest instead
 */
function signedJpeg(opts = {}) {
  const image = BASE.subarray(2); // after SOI
  const build = (excl, dataHash) => {
    const manifests = [];
    let ingredientRef = null;
    if (opts.ingredientSource) {
      const ing = manifestBox("urn:c2pa:ingredient-1", opts.ingredientSource, null, null);
      manifests.push(ing);
      ingredientRef = { url: "self#jumbf=/c2pa/urn:c2pa:ingredient-1", alg: "sha256", hash: sha256(payloadOf(ing)) };
    }
    manifests.push(manifestBox("urn:c2pa:active", opts.source === undefined ? "trainedAlgorithmicMedia" : opts.source,
      { exclusions: [{ start: new U32(excl.start), length: new U32(excl.length) }], name: "jumbf manifest", alg: "sha256", hash: dataHash, pad: Buffer.alloc(0) },
      ingredientRef));
    return superbox("c2pa", "c2pa", manifests);
  };
  // Sizes are stable (fixed-width integers, fixed-length hash and signature), so build twice: first to learn the size.
  const store0 = build({ start: 2, length: 0 }, Buffer.alloc(32));
  const segLen = 2 + 2 + 2 + 2 + 4 + store0.length; // marker, length, 'JP', instance, sequence, data
  const excl = { start: 2, length: segLen };
  const dataHash = sha256(Buffer.concat([Buffer.from([0xFF, 0xD8]), image]));
  const store = build(excl, dataHash);
  if (store.length !== store0.length) throw new Error("builder: size changed");
  const seg = Buffer.concat([Buffer.from([0xFF, 0xEB]), Buffer.from([(segLen - 2) >> 8, (segLen - 2) & 255]),
    Buffer.from("JP", "latin1"), Buffer.from([0x02, 0x11]), u32(1), store]);
  return Buffer.concat([Buffer.from([0xFF, 0xD8]), seg, image]);

  function manifestBox(label, source, hashData, ingredientRef) {
    const assertions = [];
    if (source) assertions.push(superbox("c2pa.actions", "cbor", [box("cbor",
      cbor({ actions: [{ action: "c2pa.created", digitalSourceType: IPTC + source, softwareAgent: "Test Generator 1.0" }] }))]));
    else assertions.push(superbox("c2pa.actions", "cbor", [box("cbor", cbor({ actions: [{ action: "c2pa.edited" }] }))]));
    if (ingredientRef) assertions.push(superbox("c2pa.ingredient", "cbor", [box("cbor",
      cbor({ "dc:title": "parent.jpg", relationship: "parentOf", c2pa_manifest: ingredientRef }))]));
    if (hashData) assertions.push(superbox("c2pa.hash.data", "cbor", [box("cbor", cbor(hashData))]));
    const assertionStore = superbox("c2pa.assertions", "c2as", assertions);
    const claim = cbor({
      "dc:format": "image/jpeg", instanceID: "xmp:iid:test", claim_generator: "ai-content-badges tests",
      signature: "self#jumbf=c2pa.signature", alg: "sha256",
      assertions: assertions.map(a => {
        const lbl = /jumd.{17}([^\0]*)\0/s.exec(a.toString("latin1"))[1];
        return { url: "self#jumbf=c2pa.assertions/" + lbl, hash: sha256(payloadOf(a)) };
      })
    });
    const claimBox = superbox("c2pa.claim", "c2cl", [box("cbor", claim)]);
    const sigBox = superbox("c2pa.signature", "c2cs", [box("cbor", sign(claim))]);
    return superbox(label, "c2ma", [assertionStore, claimBox, sigBox]);
  }
}

/** Replaces the first occurrence of a string in a file with one of equal length. */
function patch(buf, from, to) {
  if (from.length !== to.length) throw new Error("patch: lengths differ");
  const i = buf.indexOf(Buffer.from(from, "latin1"));
  if (i < 0) throw new Error("patch: not found " + from);
  const out = Buffer.from(buf);
  out.write(to, i, "latin1");
  return out;
}

module.exports = { signedJpeg, patch, FIX };
