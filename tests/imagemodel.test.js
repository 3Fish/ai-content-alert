// localmodel.js and the image part of models.js in a vm context: which model config is used, the threshold,
// the normalisation, and the removal of a model that no longer matches the settings.
// The ONNX session, canvas and image decoding are stubs; real inference is measured in tools/image-eval.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const vm = require("vm"), fs = require("fs"), path = require("path");
const { ROOT } = require("./helpers");

const LOWQ = "Thermostatic/community-forensics-low-quality-detector-2026-08";
const FEV = "angelhd25/ull-ai-image-detector";

function load({ repo = "", logit = 0, records = {} } = {}) {
  const storage = { modelRecords: records };
  const deleted = [];
  const ctx = vm.createContext({
    console, Promise, setTimeout, clearTimeout, setInterval: () => 0, crypto: globalThis.crypto, TextEncoder, Response,
    browser: { storage: { local: {
      get: async d => {
        const keys = typeof d === "string" ? [d] : Array.isArray(d) ? d : Object.keys(d || {});
        const out = typeof d === "object" && !Array.isArray(d) ? { ...d } : {};
        for (const k of keys) if (k in storage) out[k] = storage[k];
        return out;
      },
      set: async o => Object.assign(storage, o)
    } } },
    caches: { open: async () => ({ delete: async k => deleted.push(k), match: async () => null, put: async () => {} }) },
    ort: { Tensor: class { constructor(type, data, dims) { this.data = data; this.dims = dims; } }, env: { wasm: {} } },
    // 400×300 image, every pixel (100, 150, 200)
    createImageBitmap: async () => ({ width: 400, height: 300 }),
    document: { createElement: () => ({
      getContext: () => ({
        fillRect() {}, drawImage() {},
        getImageData: (x, y, w, h) => {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < w * h; i++) data.set([100, 150, 200, 255], i * 4);
          return { data };
        }
      })
    }) },
    settings: { modelRepoImage: repo, textModels: [] }
  });
  for (const f of ["defaults.js", "models.js", "localmodel.js"])
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  ctx.__session = { inputNames: ["x"], outputNames: ["logit"], run: async feeds => { ctx.__input = feeds.x; return { logit: { data: [logit] } }; } };
  vm.runInContext("getModel = async () => ({ session: __session, assets: {} });", ctx);
  return { ctx, storage, deleted };
}

test("default image model: Thermostatic low-quality, pinned to the measured commit", () => {
  const { ctx } = load();
  assert.match(ctx.modelRepo("image"), new RegExp("^" + LOWQ + "@6fca3e7f"));
  const spec = ctx.modelSpec("image");
  assert.equal(spec.files.model, "community_forensics_low_quality_fp16.onnx");
  assert.equal(spec.image.flagAt, 96);
  assert.equal(ctx.modelTag("image"), "cflq-none");
});

test("the old default stays usable when set explicitly, with its own threshold and a new cache tag", () => {
  const { ctx } = load({ repo: FEV });
  const spec = ctx.modelSpec("image");
  assert.equal(spec.files.model, "commfor384_web_v13_fp32.onnx");
  assert.equal(spec.image.flagAt, 65);
  assert.equal(ctx.modelTag("image"), "fev-t-none", "results from before the threshold must not be reused");
});

test("an unknown repo is treated like fev, as before", () => {
  const { ctx } = load({ repo: "someone/fev-fork@main" });
  assert.equal(ctx.modelSpec("image").files.model, "commfor384_web_v13_fp32.onnx");
});

test("below the threshold: no %, the raw score goes to the tooltip", async () => {
  // low-quality calibration: P = sigmoid(0.6352 * 2 - 0.2643) ≈ 0.73
  const { ctx } = load({ logit: 2 });
  const r = await ctx.localImageScore({}, "the image");
  assert.equal(r.score, null);
  assert.equal(r.source, "local");
  assert.equal(r.rawScore, 73);
  assert.match(r.detail, /below the 96%/);
  assert.match(r.detail, /does not mean it is real/);
});

test("at or above the threshold: the % is shown", async () => {
  // P = sigmoid(0.6352 * 6 - 0.2643) ≈ 0.972
  const { ctx } = load({ logit: 6 });
  const r = await ctx.localImageScore({}, "the image");
  assert.equal(r.score, 97);
  assert.match(r.detail, /hint, not proof/);
});

test("a score that would round up to the threshold is not shown", async () => {
  // logit for P = 0.9598: floor gives 95, rounding would give 96
  const x = (Math.log(0.9598 / 0.0402) + 0.2643220522904507) / 0.6352260751077209;
  const { ctx } = load({ logit: x });
  const r = await ctx.localImageScore({}, "the image");
  assert.equal(r.score, null);
  assert.equal(r.rawScore, 95);
});

test("fev keeps its own calibration (plain sigmoid) and threshold 65", async () => {
  const { ctx } = load({ repo: FEV, logit: 1 }); // sigmoid(1) ≈ 0.731
  const r = await ctx.localImageScore({}, "the image");
  assert.equal(r.score, 73);
});

test("normalisation uses the selected model's mean and std", async () => {
  for (const [repo, mean, std] of [["", 0.485, 0.229], [FEV, 0.48145466, 0.26862954]]) {
    const { ctx } = load({ repo, logit: 0 });
    await ctx.localImageScore({}, "the image");
    assert.deepEqual([...ctx.__input.dims], [1, 3, 384, 384]);
    assert.ok(Math.abs(ctx.__input.data[0] - (100 / 255 - mean) / std) < 1e-6, "red channel, first pixel");
  }
});

test("a downloaded model that no longer matches the settings is removed (old default after the update)", async () => {
  const rec = { repo: FEV, commit: "c1", version: "6ca91ded", files: { model: { path: "commfor384_web_v13_fp32.onnx" } } };
  const { ctx, storage, deleted } = load({ records: { image: rec } });
  await ctx.dropStaleImageModel();
  assert.equal(storage.modelRecords.image, undefined);
  assert.deepEqual(deleted, ["https://huggingface.co/" + FEV + "/resolve/c1/commfor384_web_v13_fp32.onnx"]);
});

test("a model that still matches the settings is kept", async () => {
  const rec = { repo: FEV, commit: "c1", version: "6ca91ded", files: { model: { path: "commfor384_web_v13_fp32.onnx" } } };
  const { ctx, storage, deleted } = load({ repo: FEV, records: { image: rec } });
  await ctx.dropStaleImageModel();
  assert.equal(storage.modelRecords.image, rec);
  assert.deepEqual(deleted, []);
});
