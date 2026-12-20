// c2pa.js: Content Credentials verification, against files from the C2PA reference implementation (c2pa-rs) and
// files built here with its ES256 test key (c2pa-builder.js).
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const vm = require("vm"), fs = require("fs"), path = require("path");
const { ROOT } = require("./helpers");
const { signedJpeg, patch, FIX } = require("./c2pa-builder");

const ctx = vm.createContext({ crypto: globalThis.crypto, TextDecoder, TextEncoder, atob });
vm.runInContext(fs.readFileSync(path.join(ROOT, "c2pa-trust.js"), "utf8") + fs.readFileSync(path.join(ROOT, "c2pa.js"), "utf8") +
  ";this.C2PA = C2PA; this.ANCHORS = C2PA_TRUST_ANCHORS;", ctx);
const { C2PA } = ctx;
const TEST_ANCHORS = C2PA.pemToDer(fs.readFileSync(path.join(FIX, "test_cert_root_bundle.pem"), "utf8")).map(C2PA.parseCert);
const file = name => new Uint8Array(fs.readFileSync(path.join(FIX, name)));
const verify = (bytes, anchors = TEST_ANCHORS, opts = {}) => C2PA.verify(new Uint8Array(bytes), { anchors, ...opts });

test("reference files: valid, changed picture, broken signature, no credentials (outcomes as c2pa-rs reports them)", async () => {
  const ca = await verify(file("CA.jpg"));
  assert.equal(ca.intact, true);
  assert.equal(ca.binding.ok, true);
  assert.equal(ca.alg, "PS256");
  assert.equal(ca.trustedBy, "C2PA Test Root CA");
  assert.equal(ca.signer.O, "C2PA Test Signing Cert");
  assert.equal(ca.label, null);

  const xca = await verify(file("XCA.jpg")); // c2pa-rs: assertion.dataHash.mismatch
  assert.equal(xca.intact, true);
  assert.equal(xca.binding.ok, false);

  const esig = await verify(file("E-sig-CA.jpg")); // c2pa-rs: bad signature
  assert.equal(esig.signatureValid, false);
  assert.equal(esig.intact, false);

  assert.equal(await verify(file("earth_apollo17.jpg")), null);
});

test("the test signer is not on the real C2PA Trust List", async () => {
  const ca = await C2PA.verify(file("CA.jpg")); // default anchors
  assert.equal(ca.intact, true);
  assert.equal(ca.trustedBy, null);
  assert.ok(ctx.ANCHORS.length >= 30, "trust list bundled");
});

test("a real Adobe Photoshop file says 'edited with AI'; its signer chain is not on today's trust list", async () => {
  const r = await C2PA.verify(file("ocsp.jpg"));
  assert.equal(r.intact, true);
  assert.equal(r.binding.ok, true);
  assert.equal(r.label, "edited");
  assert.equal(r.signer.O, "Adobe Inc.");
  assert.equal(r.trustedBy, null);
});

test("video (MP4): signature and assertions checked; the BMFF binding is reported as not checked", async () => {
  const r = await verify(file("video1.mp4"));
  assert.equal(r.intact, true);
  assert.equal(r.alg, "ES256");
  assert.equal(r.binding.ok, null);
  assert.match(r.binding.why, /c2pa\.hash\.bmff/);
});

test("built file: AI label, ES256 signature, binding and trust all check out", async () => {
  const r = await verify(signedJpeg());
  assert.deepEqual([r.intact, r.binding.ok, r.label, r.labelFrom, r.alg], [true, true, "generated", "active", "ES256"]);
  assert.ok(r.trustedBy);
  const e = await verify(signedJpeg({ source: "compositeWithTrainedAlgorithmicMedia" }));
  assert.equal(e.label, "edited");
  const none = await verify(signedJpeg({ source: null }));
  assert.equal(none.label, null);
  assert.equal(none.intact, true);
});

test("built file: changing the label breaks the assertion hash", async () => {
  const f = patch(signedJpeg({ source: "compositeWithTrainedAlgorithmicMedia" }), "compositeWithTrainedAlgorithmicMedia", "XompositeWithTrainedAlgorithmicMedia");
  const r = await verify(f);
  assert.equal(r.assertionsValid, false);
  assert.equal(r.intact, false);
});

test("built file: credentials copied onto another picture fail the binding", async () => {
  const f = signedJpeg();
  const g = Buffer.from(f);
  g[g.length - 100] ^= 0xFF; // one byte of the picture data
  const r = await verify(g);
  assert.equal(r.intact, true);
  assert.equal(r.binding.ok, false);
  assert.equal(r.label, "generated", "the label is still reported; the caller must not trust it");
});

test("built file: a changed claim breaks the signature", async () => {
  const r = await verify(patch(signedJpeg(), "ai-content-badges tests", "ai-content-badges TESTS"));
  assert.equal(r.signatureValid, false);
  assert.equal(r.intact, false);
});

test("built file: truncated download -> binding not checkable", async () => {
  const f = signedJpeg();
  const r = await verify(f, TEST_ANCHORS, { truncated: true });
  assert.equal(r.intact, true);
  assert.equal(r.binding.ok, null);
});

test("built file: an AI label in a hash-linked ingredient manifest counts as 'edited'", async () => {
  const r = await verify(signedJpeg({ source: null, ingredientSource: "trainedAlgorithmicMedia" }));
  assert.equal(r.intact, true);
  assert.equal(r.label, "edited");
  assert.equal(r.labelFrom, "ingredient");
});

test("garbage that only looks like a manifest store is reported as unreadable, not as a label", async () => {
  const fake = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 13, 10, 26, 10]),
    Buffer.from([0, 0, 0, 20]), Buffer.from("caBX"), Buffer.from("jumb....trainedAlgo."), Buffer.alloc(4)]);
  const r = await verify(fake);
  assert.ok(r.error);
});
