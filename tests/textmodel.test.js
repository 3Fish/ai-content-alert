// textmodel.js and models.js in a vm context: what text the model actually sees, and the cache tag.
// The ONNX session and tokenizer are stubs; real inference is not tested here.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const vm = require("vm"), fs = require("fs"), path = require("path");
const { ROOT } = require("./helpers");

function load(entries) {
  const seen = [];
  const ctx = vm.createContext({
    console, Promise, setTimeout, clearTimeout, setInterval: () => 0, crypto: globalThis.crypto, TextEncoder,
    browser: { storage: { local: { get: async d => d, set: async () => {} } } },
    settings: { textModels: entries }
  });
  for (const f of ["defaults.js", "models.js", "textmodel.js"])
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  ctx.__session = {
    outputNames: ["logits"],
    run: async () => ({ logits: { data: [0, 0, 0] } })
  };
  ctx.__assets = { tokenizer: { encode: t => { seen.push(t); return { ids: [1, 5, 6, 2] }; } }, calibration: null };
  vm.runInContext("getModel = async () => ({ session: __session, assets: __assets }); textFeeds = () => ({});", ctx);
  return { ctx, seen };
}

const TEXT = "Erster Absatz.\n\nZweiter   Absatz\nmit Umbruch.";
const entry = (id, joinLines) => ({ id, name: id, languages: ["de"], repo: "o/r", modelFile: "m.onnx", tokenizerFile: "t.json",
  tokenizerConfigFile: "tc.json", calibrationFile: "", humanClass: 0, flagAt: 80, maxTokens: 512, joinLines, enabled: true });

test("joinLines: the model gets the text on one line", async () => {
  const e = entry("de-mmbert", true);
  const { ctx, seen } = load([e]);
  await ctx.localTextScore(TEXT, { lang: "de", entry: e });
  assert.equal(seen[0], "Erster Absatz. Zweiter Absatz mit Umbruch.");
});

test("without joinLines, paragraph breaks are kept", async () => {
  const e = entry("en-x", false);
  const { ctx, seen } = load([e]);
  await ctx.localTextScore(TEXT, { lang: "de", entry: e });
  assert.equal(seen[0], "Erster Absatz.\n\nZweiter Absatz\nmit Umbruch.");
});

test("the cache tag changes with joinLines, so old results are not reused", () => {
  const { ctx } = load([entry("a", true), entry("b", false)]);
  assert.equal(ctx.modelTag("text:a"), "a-j-none");
  assert.equal(ctx.modelTag("text:b"), "b-none");
});

test("defaults keep the measured joinLines choice: on for German, off for English (tools/text-eval, Dec 2026)", () => {
  const { ctx } = load([]);
  const d = vm.runInContext("AISCAN_DEFAULTS.textModels", ctx);
  // German: without joinLines every human text with a paragraph break was flagged (150/150).
  assert.equal(d.find(e => e.id === "de-mmbert").joinLines, true);
  // English: no line-break bias; breaks lower scores slightly.
  assert.equal(d.find(e => e.id === "en-fakespot").joinLines, false);
});
