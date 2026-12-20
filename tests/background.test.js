// background.js with remote.js and cachestore.js in a vm context.
// Model code (models.js, textmodel.js, localmodel.js) is replaced by stubs.
"use strict";
require("fake-indexeddb/auto");
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const vm = require("vm"), fs = require("fs"), path = require("path");
const { ROOT, startServer } = require("./helpers");
const { signedJpeg, FIX } = require("./c2pa-builder");

/* ---------- MP4 files built like the C2PA specification (A.5) describes ---------- */
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const box = (type, payload) => Buffer.concat([u32(8 + payload.length), Buffer.from(type, "latin1"), payload]);
const C2PA_EXT = Buffer.from("d8fec3d61b0e483c92975828877ec481", "hex");
// 'uuid' FullBox: extended type, version/flags, box_purpose, then (manifest) an 8-byte offset and the manifest store.
const c2paBox = (purpose, store) => box("uuid", Buffer.concat([C2PA_EXT, Buffer.alloc(4), Buffer.from(purpose + "\0", "latin1"),
  purpose === "update" ? Buffer.alloc(0) : Buffer.alloc(8), Buffer.from(store, "latin1")]));
const AI_STORE = "jumb....c2pa....c2pa.actions..digitalSourceType.http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia";
const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0isomiso2mp41", "latin1"));
const moov = box("moov", Buffer.alloc(5000));
const bigMdat = (text, mb = 3) => box("mdat", Buffer.concat([Buffer.alloc(mb * 1024 * 1024, 7), Buffer.from(text || "", "latin1")]));
const VIDEOS = {
  "ai.mp4": Buffer.concat([ftyp, c2paBox("manifest", AI_STORE), moov, bigMdat()]),
  "plain-c2pa.mp4": Buffer.concat([ftyp, c2paBox("manifest", "jumb....c2pa....c2pa.actions..c2pa.created"), moov, bigMdat()]),
  // An update manifest is the last box of the file, far beyond the first megabytes.
  "update.mp4": Buffer.concat([ftyp, c2paBox("original", "jumb....c2pa"), moov, bigMdat(), c2paBox("update", AI_STORE)]),
  "update-big.mp4": Buffer.concat([ftyp, c2paBox("original", "jumb....c2pa"), moov, bigMdat("", 6), c2paBox("update", AI_STORE)]),
  // Words in the picture data or a title are no label.
  "words.mp4": Buffer.concat([ftyp, moov, bigMdat("Stable Diffusion Midjourney trainedAlgorithmicMedia")]),
  "none.mp4": Buffer.concat([ftyp, moov, bigMdat()]),
  "clip.webm": Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.alloc(1000)])
};
let videoRequests = 0;
function serveVideo(req, res) {
  videoRequests++;
  const [, , name, flag] = req.url.split("/"); // /vid/<name>[/norange | /link]
  if (name === "manifest.c2pa") { res.writeHead(200, { "content-type": "application/c2pa" }); return res.end(AI_STORE); }
  const file = VIDEOS[name];
  if (!file) { res.writeHead(404); return res.end(); }
  const head = { "content-type": "video/mp4", "accept-ranges": flag === "norange" ? "none" : "bytes" };
  if (flag === "link") head.link = '</vid/manifest.c2pa>; rel="c2pa-manifest"';
  const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || "");
  if (!m || flag === "norange") { res.writeHead(200, { ...head, "content-length": file.length }); return res.end(file); }
  const a = Number(m[1]), b = Math.min(Number(m[2]), file.length - 1);
  if (a >= file.length) { res.writeHead(416, { "content-range": "bytes */" + file.length }); return res.end(); }
  res.writeHead(206, { ...head, "content-range": `bytes ${a}-${b}/${file.length}` });
  res.end(file.subarray(a, b + 1));
}

let srv, mode = "ok", calls = 0, store, send, ctx, onMessage;
// Files with Content Credentials signed by the C2PA test signer; in these tests its root is the only trust anchor.
const C2PA_FILES = {};
const TEST_ROOTS = [...fs.readFileSync(path.join(FIX, "test_cert_root_bundle.pem"), "utf8")
  .matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)].map(m => m[1].replace(/\s+/g, ""));
const menuItems = [], tabMessages = [];
let onMenuClick = null;
let consent = ["websiteContent", "browsingActivity"]; // granted data collection permissions
const FP_OLD = "a".repeat(32), FP_KEEP = "b".repeat(32), FP_SHARED = "c".repeat(32);

before(async () => {
  srv = await startServer((req, body, res, sendJson) => {
    if (req.url.startsWith("/vid/")) return serveVideo(req, res);
    if (req.url.startsWith("/c2pa/")) { // Content Credentials test files
      const name = req.url.slice(6);
      const body = C2PA_FILES[name] || fs.readFileSync(path.join(FIX, name));
      res.writeHead(200, { "content-type": "image/jpeg" });
      return res.end(body);
    }
    if (req.url.startsWith("/img")) {
      res.writeHead(200, { "content-type": "image/jpeg" });
      return res.end(Buffer.concat([Buffer.from([255, 216, 255]), Buffer.from(req.url)])); // distinct bytes per URL
    }
    calls++;
    if (mode === "fail") return sendJson(500, {});
    sendJson(200, { p: 0.91 });
  });
  const det = (id, media, extra) => Object.assign({ id, name: "My " + media, enabled: true, media, languages: ["*"], url: srv.base + "/" + id,
    method: "POST", headers: "", bodyType: "json", body: '{"text":"{{text}}"}', responseFormat: "number", scorePath: "p", labels: "",
    scoreScale: 1, scoreMeans: "ai", flagAt: 0, timeoutSec: 5 }, extra);
  // Storage as v0.9 left it: commercial API settings present.
  store = {
    textProvider: "pangram", pangramKey: "secret", gptzeroKey: "g", imageProvider: "none", sightengineUser: "u", sightengineSecret: "s2",
    // ... and v0.10 sync settings
    syncEnabled: true, syncUrl: "https://sync.example/", syncToken: "tok", syncIntervalMin: 15, syncHeuristic: false, syncShareUrls: true,
    // v0.12.2 German entry (pull request #1, no joinLines) and a user's own entry that must stay as it is.
    textModels: [
      { id: "de-mmbert", languages: ["de"], repo: "aliissa824/german-academic-ai-text-mmbert-small@refs/pr/1",
        modelFile: "onnx/model_quantized.onnx", enabled: true },
      { id: "de-own", languages: ["de"], repo: "me/my-model@refs/pr/1", modelFile: "m.onnx", enabled: false }
    ],
    remoteDetectors: [det("rt", "text"), det("ri", "image", { bodyType: "raw", body: "" })]
  };
  let onMsg;
  const browser = {
    storage: {
      local: {
        get: async k => {
          if (Array.isArray(k)) return Object.fromEntries(k.filter(x => x in store).map(x => [x, store[x]]));
          const o = {};
          for (const x in k) o[x] = x in store ? store[x] : k[x];
          return o;
        },
        set: async o => { Object.assign(store, o); },
        remove: async ks => ks.forEach(k => delete store[k])
      },
      onChanged: { addListener() {} }
    },
    runtime: { onMessage: { addListener: f => { onMsg = f; } }, getURL: p => "moz-extension://x/" + p },
    permissions: { contains: async p => (p.data_collection || []).every(x => consent.includes(x)) },
    tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} },
      sendMessage: async (tabId, msg, opts) => { tabMessages.push({ tabId, msg, opts }); return true; } },
    menus: { create: o => { menuItems.push(o); }, removeAll: async () => { menuItems.length = 0; },
      onClicked: { addListener: f => { onMenuClick = f; } } }
  };
  ctx = vm.createContext({
    browser, console, fetch, Headers, FormData, Blob, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
    crypto: globalThis.crypto, indexedDB, IDBKeyRange, setTimeout, clearTimeout, setInterval: () => 0, btoa, atob, Promise,
    C2PA_TRUST_ANCHORS: TEST_ROOTS,
    // model stubs
    initModelStates: async () => {}, dropStaleImageModel: async () => {}, startModelUpdateTimer() {}, resetModel() {}, onTextModelsChanged() {}, removeCachedVersion: async () => {},
    modelTag: k => "m-" + k.replace(":", "-"),
    routeText: async () => ({ lang: "en", entry: { id: "en" } }),
    localTextScore: async () => ({ score: null, source: "local", detail: "local says ?" }),
    localImageScore: async () => ({ score: 12, source: "local", detail: "local img" })
  });
  const load = f => vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  load("defaults.js");
  load("cachestore.js");
  // Results cached by v0.9: one from a removed API, one from a local model.
  const seed = vm.runInContext("new BucketCache()", ctx);
  await seed.open();
  await seed.put("t:pangram:" + FP_OLD, { score: 50, source: "api", detail: "old" });
  await seed.put("t:m-text-en:" + FP_KEEP, { score: 50, source: "local", detail: "keep" });
  await seed.put("t:m-text-en:" + FP_SHARED, { score: 80, source: "local", detail: "from someone else", shared: true });
  await seed.flush();
  await seed.saveMeta();
  seed.db.close();
  for (const f of ["c2pa.js", "remote.js", "background.js"]) load(f);
  onMessage = onMsg;
  send = m => onMsg(m, { tab: { id: 1, url: "https://ex.org/p" } });
  await send({ type: "getSettings" });
  await new Promise(r => setTimeout(r, 50)); // cache cleanup runs after the migration
});
after(() => srv.close());

test("migration deletes the commercial API settings and their cached results", async () => {
  for (const k of ["textProvider", "pangramKey", "gptzeroKey", "imageProvider", "sightengineUser", "sightengineSecret"])
    assert(!(k in store), k + " not removed");
  assert.equal(store.localImageModel, false, '"none" image provider means: no on-device image model');
  const st = await vm.runInContext("storeReady", ctx);
  assert.equal(await st.get("t:pangram:" + FP_OLD), undefined);
  assert.equal((await st.get("t:m-text-en:" + FP_KEEP)).detail, "keep");
});

test("migration deletes the sync settings and results pulled from a sync server", async () => {
  for (const k of ["syncEnabled", "syncUrl", "syncToken", "syncIntervalMin", "syncHeuristic", "syncShareUrls"])
    assert(!(k in store), k + " not removed");
  const st = await vm.runInContext("storeReady", ctx);
  assert.equal(await st.get("t:m-text-en:" + FP_SHARED), undefined);
  assert.equal((await st.get("t:m-text-en:" + FP_KEEP)).detail, "keep");
});

test("migration: German model from the merged main branch, line breaks joined; other entries untouched", async () => {
  const [de, own] = store.textModels;
  assert.equal(de.repo, "aliissa824/german-academic-ai-text-mmbert-small");
  assert.equal(de.joinLines, true);
  assert.equal(own.repo, "me/my-model@refs/pr/1");
  assert.equal(own.joinLines, undefined);
  // A user's later "off" survives the next start.
  de.joinLines = false;
  await vm.runInContext("migrateTextModels()", ctx);
  assert.equal(store.textModels[0].joinLines, false);
});

test("defaults: German model joins lines, English keeps them", () => {
  const d = vm.runInContext("AISCAN_DEFAULTS.textModels", ctx);
  assert.equal(d.find(e => e.id === "de-mmbert").joinLines, true);
  assert.equal(d.find(e => e.id === "de-mmbert").repo, "aliissa824/german-academic-ai-text-mmbert-small");
  assert.equal(d.find(e => e.id === "en-fakespot").joinLines, false);
});

test("video frame results are cached per video", async () => {
  const tab = { id: 1, url: "https://ex.org/watch?v=1", active: true };
  const sendTab = m => onMessage(m, { tab });
  let captures = 0;
  ctx.__frame = async () => { captures++; return { score: 77, source: "api", detail: "frame" }; };
  vm.runInContext("analyzeVideoFrame = (...a) => __frame(...a)", ctx);
  const file = { src: srv.base + "/clip.mp4", duration: 12.3 };
  assert.equal(await sendTab({ type: "cachedVideoFrame", video: file }), null);
  assert.equal((await sendTab({ type: "analyzeVideoFrame", rect: {}, dpr: 1, video: file })).score, 77);
  assert.equal((await sendTab({ type: "cachedVideoFrame", video: file })).score, 77);
  // Streamed video (blob:): page address + length identify it.
  const stream = { src: "blob:https://ex.org/123", duration: 300 };
  await sendTab({ type: "analyzeVideoFrame", rect: {}, dpr: 1, video: stream });
  assert.equal((await sendTab({ type: "cachedVideoFrame", video: { src: "blob:https://ex.org/456", duration: 300.2 } })).score, 77);
  assert.equal(await sendTab({ type: "cachedVideoFrame", video: { src: "blob:https://ex.org/456", duration: 301 } }), null);
  // No usable identity: not cached.
  assert.equal(await sendTab({ type: "cachedVideoFrame", video: { src: "blob:x", duration: NaN } }), null);
  // Transient results (e.g. tab hidden) are not cached.
  ctx.__frame = async () => ({ score: null, source: "none", transient: true, detail: "Tab not visible" });
  const other = { src: srv.base + "/other.mp4", duration: 5 };
  await sendTab({ type: "analyzeVideoFrame", rect: {}, dpr: 1, video: other });
  assert.equal(await sendTab({ type: "cachedVideoFrame", video: other }), null);
  assert.equal(captures, 2);
});

test("text goes to the remote detector and is cached", async () => {
  mode = "ok";
  const before = calls;
  let r = await send({ type: "analyzeText", text: "Hello world text" });
  assert.equal(r.score, 91);
  assert.equal(r.source, "api");
  assert.match(r.detail, /"My text" \(localhost/);
  r = await send({ type: "analyzeText", text: "Hello world text" });
  assert.equal(r.score, 91);
  assert.equal(calls - before, 1, "second request should come from the cache");
});

test("a failing remote detector falls back to the on-device check, not cached", async () => {
  mode = "fail";
  const r = await send({ type: "analyzeText", text: "Other text" });
  assert.equal(r.source, "local");
  assert.match(r.detail, /failed: HTTP 500 — using the fallback/);
  assert(r.transient);
});

test("images go to the remote image detector", async () => {
  mode = "ok";
  const r = await send({ type: "analyzeImage", url: srv.base + "/img1.jpg" });
  assert.equal(r.score, 91);
  assert.equal(r.source, "api");
});

test("a failing remote image detector falls back to the on-device model", async () => {
  vm.runInContext("settings.localImageModel = true", ctx);
  mode = "fail";
  const r = await send({ type: "analyzeImage", url: srv.base + "/img2.jpg" });
  assert.equal(r.source, "local");
  assert.equal(r.score, 12);
  assert(r.transient);
  assert.match(r.detail, /used the on-device model instead/);
});

test("per-page limit: no remote call, on-device check instead", async () => {
  mode = "ok";
  vm.runInContext("settings.maxApiCallsPerPage = 0; budget.clear()", ctx);
  const before = calls;
  const r = await send({ type: "analyzeText", text: "budget text" });
  assert.equal(r.source, "local");
  assert.match(r.detail, /budget/);
  assert.equal(calls, before);
  vm.runInContext("settings.maxApiCallsPerPage = 25", ctx);
});

test("without Firefox consent nothing is sent; the on-device check is used", async () => {
  mode = "ok";
  consent = [];
  const before = calls;
  const r = await send({ type: "analyzeText", text: "consent text" });
  assert.equal(calls, before, "no request may leave the device");
  assert.equal(r.source, "local");
  assert.match(r.detail, /sending website content is not allowed/);
  assert(r.transient, "must not be cached, so it works once consent is given");
  consent = ["websiteContent"];
  const r2 = await send({ type: "analyzeText", text: "consent text" });
  assert.equal(r2.score, 91);
  assert.equal(calls, before + 1);
  consent = ["websiteContent", "browsingActivity"];
});

test("without consent and without fallback the badge says 'not checked', not an error", async () => {
  consent = [];
  vm.runInContext("settings.localTextModel = false", ctx);
  const r = await send({ type: "analyzeText", text: "no fallback text" });
  assert.equal(r.score, null);
  assert.equal(r.source, "none");
  assert(r.unchecked);
  vm.runInContext("settings.localTextModel = true", ctx);
  consent = ["websiteContent", "browsingActivity"];
});

test("options 'Test' message", async () => {
  consent = []; // the test sends only a built-in sample: no consent needed
  mode = "ok";
  let r = await send({ type: "testRemote", detector: store.remoteDetectors[0] });
  assert(r.ok && r.score === 91, JSON.stringify(r));
  r = await send({ type: "testRemote", detector: Object.assign({}, store.remoteDetectors[0], { url: "ftp://x" }) });
  assert(!r.ok);
  assert.match(r.error, /http/);
  consent = ["websiteContent", "browsingActivity"];
});

test("images the add-on cannot read get 'not checked' (AI –), never 'no evidence' (AI ?)", async () => {
  for (const url of ["blob:https://chatgpt.com/abc", "https://ex.org/logo.svg"]) {
    const r = await send({ type: "analyzeImage", url });
    assert.equal(r.score, null);
    assert.equal(r.unchecked, true, url);
  }
  const r = await send({ type: "analyzeImageBytes", url: "blob:x", bytes: "not bytes" });
  assert.equal(r.unchecked, true);
});

test("blob: images: bytes from the page are checked and cached", async () => {
  vm.runInContext("settings.localImageModel = true; __saved = settings.remoteDetectors; settings.remoteDetectors = []", ctx);
  try {
    const bytes = new Uint8Array([255, 216, 255, 1, 2, 3, 4]).buffer;
    let r = await send({ type: "analyzeImageBytes", url: "blob:https://chatgpt.com/1", bytes, mime: "image/png" });
    assert.equal(r.source, "local");
    assert.equal(r.score, 12);
    r = await send({ type: "analyzeImageBytes", url: "blob:https://chatgpt.com/2", bytes: new Uint8Array([255, 216, 255, 1, 2, 3, 4]) });
    assert.equal(r.score, 12);
    // A C2PA label in the file wins over the model.
    const c2pa = new TextEncoder().encode("xx http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia xx");
    r = await send({ type: "analyzeImageBytes", url: "blob:https://chatgpt.com/3", bytes: c2pa.buffer });
    assert.equal(r.source, "meta");
    // Too large: not checked.
    r = await send({ type: "analyzeImageBytes", url: "blob:https://chatgpt.com/4", bytes: new ArrayBuffer(8 * 1024 * 1024 + 1) });
    assert.equal(r.unchecked, true);
  } finally {
    vm.runInContext("settings.remoteDetectors = __saved", ctx);
  }
});

test("video files: Content Credentials are read where the C2PA specification puts them", async () => {
  const meta = async path => vm.runInContext("videoMeta", ctx)(srv.base + "/vid/" + path);
  let r = await meta("ai.mp4");
  assert.equal(r.score, 90, "a store that cannot be read: its label is an unsigned claim"); assert.equal(r.source, "meta");
  assert.match(r.detail, /could not be read/);
  const before = videoRequests;
  r = await meta("update.mp4");
  assert.equal(r.score, 90, "update manifest at the end of the file");
  assert(videoRequests - before <= 6, "jumps from box to box instead of downloading the file: " + (videoRequests - before));
  r = await meta("words.mp4");
  assert.equal(r.score, null, "AI words inside the picture data are not a label");
  assert.equal(r.detail, "No Content Credentials (C2PA) in the video file.");
  r = await meta("plain-c2pa.mp4");
  assert.equal(r.score, null);
  assert.match(r.detail, /has Content Credentials \(C2PA\), but they do not say/);
  r = await meta("ai.mp4/norange");
  assert.equal(r.score, 90, "server without partial downloads: the box before moov is still read");
  r = await meta("update-big.mp4/norange");
  assert.equal(r.score, null);
  assert.match(r.detail, /end of the file could not be checked/, "server without partial downloads, large file");
  r = await meta("none.mp4/link");
  assert.equal(r.score, 90, "Link header rel=c2pa-manifest");
  assert.match(r.detail, /linked by the server/);
  r = await meta("clip.webm");
  assert.match(r.detail, /define no place for labels in WebM/);
  r = await meta("missing.mp4");
  assert.equal(r.unchecked, true);
});

test("right-click menu: 'check selected text' and 'check this image' go to the page's content script", async () => {
  assert.deepEqual(menuItems.map(m => [m.id, m.contexts.join()]),
    [["aiscan-check-text", "selection"], ["aiscan-check-image", "image"]]);
  tabMessages.length = 0;
  await onMenuClick({ menuItemId: "aiscan-check-text", selectionText: "some text", frameId: 0 }, { id: 7 });
  await onMenuClick({ menuItemId: "aiscan-check-image", srcUrl: "https://ex.org/a.jpg", targetElementId: 42, frameId: 3 }, { id: 7 });
  await onMenuClick({ menuItemId: "something-else" }, { id: 7 });
  assert.deepEqual(tabMessages, [
    { tabId: 7, msg: { type: "manualCheck", what: "text", text: "some text" }, opts: { frameId: 0 } },
    { tabId: 7, msg: { type: "manualCheck", what: "image", url: "https://ex.org/a.jpg", targetElementId: 42 }, opts: { frameId: 3 } }
  ]);
});

/* ---------- Content Credentials: verified, claimed, broken ---------- */
const imageAt = name => send({ type: "analyzeImage", url: srv.base + "/c2pa/" + name });

test("C2PA: AI label signed by a trusted signer, picture unchanged -> 99 % M, verified", async () => {
  C2PA_FILES["gen.jpg"] = signedJpeg();
  const r = await imageAt("gen.jpg");
  assert.equal(r.score, 99); assert.equal(r.source, "meta");
  assert.match(r.detail, /say: generated by AI/);
  assert.match(r.detail, /Verified: signed by C2PA Test Signing Cert/);
  assert.match(r.detail, /C2PA Trust List/);
  C2PA_FILES["edit.jpg"] = signedJpeg({ source: "compositeWithTrainedAlgorithmicMedia" });
  assert.equal((await imageAt("edit.jpg")).score, 90);
});

test("C2PA: valid signature from a signer not on the trust list -> claim, 80 % for 'edited' (real Adobe file)", async () => {
  const r = await imageAt("ocsp.jpg");
  assert.equal(r.score, 80); assert.equal(r.source, "meta");
  assert.match(r.detail, /say: edited with AI/);
  assert.match(r.detail, /Signed by Adobe Inc\./);
  assert.match(r.detail, /not on the C2PA Trust List/);
  assert.match(r.detail, /claim/);
});

test("C2PA: credentials copied onto another picture -> label ignored, image model decides, note says why", async t => {
  vm.runInContext("settings.localImageModel = true; __saved = settings.remoteDetectors; settings.remoteDetectors = []", ctx);
  t.after(() => vm.runInContext("settings.remoteDetectors = __saved", ctx));
  const f = Buffer.from(signedJpeg());
  f[f.length - 100] ^= 0xFF;
  C2PA_FILES["moved.jpg"] = f;
  const r = await imageAt("moved.jpg");
  assert.equal(r.source, "local");
  assert.equal(r.score, 12);
  assert.match(r.detail, /fail the check/);
  assert.match(r.detail, /ignored/);
});

test("C2PA: credentials without an AI label are mentioned with their signer", async t => {
  vm.runInContext("settings.localImageModel = true; __saved2 = settings.remoteDetectors; settings.remoteDetectors = []", ctx);
  t.after(() => vm.runInContext("settings.remoteDetectors = __saved2", ctx));
  C2PA_FILES["plain.jpg"] = signedJpeg({ source: null });
  const r = await imageAt("plain.jpg");
  assert.equal(r.source, "local");
  assert.match(r.detail, /Has Content Credentials \(signed by C2PA Test Signing Cert/);
});

test("unsigned labels (XMP / IPTC text, generator names) are claims: 90 %, 'not signed'", async () => {
  const bytes = new TextEncoder().encode("\xff\xd8 <x:xmpmeta> Iptc4xmpExt:DigitalSourceType=http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia </x:xmpmeta>");
  const r = await send({ type: "analyzeImageBytes", url: "blob:https://x/unsigned", bytes: bytes.buffer });
  assert.equal(r.score, 90);
  assert.match(r.detail, /not signed/);
});

test("video: test-signed MP4 credentials without an AI label", async () => {
  const meta = vm.runInContext("videoMeta", ctx);
  const r = await meta(srv.base + "/c2pa/video1.mp4");
  assert.equal(r.score, null);
  assert.match(r.detail, /has Content Credentials \(C2PA\), but they do not say/);
});
