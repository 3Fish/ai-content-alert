// All background scripts from manifest.json in ONE shared scope, in manifest order, as Firefox loads them.
// Catches what single-file tests miss: two files declaring the same top-level name. That stops a whole script from
// loading (v0.12.8: `hex` in models.js and background.js → no message listener → every badge "Check failed").
"use strict";
require("fake-indexeddb/auto");
const { test } = require("node:test");
const assert = require("node:assert");
const vm = require("vm"), fs = require("fs"), path = require("path");
const { ROOT } = require("./helpers");

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
// Vendored minified bundles (ONNX Runtime, tokenizers) are replaced by the globals they define.
const VENDORED = /^(ort|lib)\//;

test("background scripts load together and register the message listener", async () => {
  const ev = () => ({ addListener() {} });
  let listener = null;
  const browser = {
    storage: { local: { get: async k => (k && typeof k === "object" && !Array.isArray(k) ? { ...k } : {}), set: async () => {}, remove: async () => {} }, onChanged: ev() },
    runtime: { onMessage: { addListener: f => { listener = f; } }, onInstalled: ev(), getURL: p => p, getManifest: () => manifest },
    permissions: { contains: async () => false }, tabs: { onUpdated: ev(), onRemoved: ev() },
    menus: { create() {}, removeAll: async () => {}, onClicked: ev() },
    i18n: { detectLanguage: async () => ({ languages: [] }) }
  };
  const ctx = vm.createContext({
    browser, console, fetch: async () => { throw new Error("offline"); }, Blob, URL, TextEncoder, TextDecoder, AbortController,
    crypto: globalThis.crypto, indexedDB, IDBKeyRange, clearTimeout, setInterval: () => 0,
    // Start-up schedules later work (e.g. update checks); it must not keep the test process alive.
    setTimeout: (f, ms, ...a) => { const t = setTimeout(f, ms, ...a); t.unref(); return t; },
    caches: { open: async () => ({ match: async () => null, put: async () => {}, delete: async () => {} }), keys: async () => [] },
    navigator: {}, document: { createElement: () => ({}) },
    ort: { env: { wasm: {} } }, Tokenizer: function () {}
  });
  const loaded = [];
  for (const f of manifest.background.scripts) {
    if (VENDORED.test(f)) continue;
    assert.doesNotThrow(() => vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f }),
      `${f} fails to load after ${loaded.join(", ") || "nothing"}`);
    loaded.push(f);
  }
  assert.equal(typeof listener, "function", "background.js registered no message listener");
  await vm.runInContext("ready", ctx); // start-up (migrations, model states) must not fail either
});

test("content scripts load together", async () => {
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM("<body></body>", { url: "https://example.org/", runScripts: "dangerously" });
  const w = dom.window, errors = [];
  w.addEventListener("error", e => errors.push(e.message));
  w.browser = { storage: { local: { get: async d => Object.assign({}, d, { enabled: false }) }, onChanged: { addListener() {} } },
    runtime: { getManifest: () => manifest, sendMessage: async () => null, onMessage: { addListener() {} } } };
  for (const f of manifest.content_scripts[0].js) {
    const sc = w.document.createElement("script");
    sc.textContent = fs.readFileSync(path.join(ROOT, f), "utf8");
    w.document.head.append(sc);
  }
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(errors, []);
  assert.equal(typeof w.AISCAN_YT, "object");
  w.close();
});
