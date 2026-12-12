// background.js with remote.js, cachestore.js and sync.js in a vm context.
// Model code (models.js, textmodel.js, localmodel.js) is replaced by stubs.
"use strict";
require("fake-indexeddb/auto");
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const vm = require("vm"), fs = require("fs"), path = require("path");
const { ROOT, startServer } = require("./helpers");

let srv, mode = "ok", calls = 0, store, send, ctx;
const FP_OLD = "a".repeat(32), FP_KEEP = "b".repeat(32);

before(async () => {
  srv = await startServer((req, body, res, sendJson) => {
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
    textModels: [],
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
    tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} } }
  };
  ctx = vm.createContext({
    browser, console, fetch, Headers, FormData, Blob, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
    crypto: globalThis.crypto, indexedDB, IDBKeyRange, setTimeout, clearTimeout, setInterval: () => 0, btoa, Promise,
    // model stubs
    initModelStates: async () => {}, startModelUpdateTimer() {}, resetModel() {}, onTextModelsChanged() {}, removeCachedVersion: async () => {},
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
  await seed.flush();
  await seed.saveMeta();
  seed.db.close();
  for (const f of ["sync.js", "remote.js", "background.js"]) load(f);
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

test("options 'Test' message", async () => {
  mode = "ok";
  let r = await send({ type: "testRemote", detector: store.remoteDetectors[0] });
  assert(r.ok && r.score === 91, JSON.stringify(r));
  r = await send({ type: "testRemote", detector: Object.assign({}, store.remoteDetectors[0], { url: "ftp://x" }) });
  assert(!r.ok);
  assert.match(r.error, /http/);
});
