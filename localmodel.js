/* On-device AI-image classifier.
 * Model: "fev" v13 — a fine-tune of Community Forensics ViT-Small/16@384 (MIT).
 *   https://huggingface.co/angelhd25/ull-ai-image-detector
 * Output: one logit, P(AI) = sigmoid(logit).
 * Preprocessing (from the model card): shortest edge -> 440, center-crop 384,
 * CLIP mean/std, RGB.
 * The model is downloaded, verified and updated by models.js.
 */
"use strict";

const CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073];
const CLIP_STD = [0.26862954, 0.26130258, 0.27577711];

function setupOrt() {
  if (typeof browser !== "undefined" && browser.runtime && browser.runtime.getURL)
    ort.env.wasm.wasmPaths = browser.runtime.getURL("ort/");
  ort.env.wasm.numThreads = 1; // no SharedArrayBuffer in extension pages
  ort.env.wasm.proxy = false;
}

async function preprocess(blob) {
  let src = await createImageBitmap(blob);
  const scale = 440 / Math.min(src.width, src.height);
  const w = Math.max(384, Math.round(src.width * scale));
  const h = Math.max(384, Math.round(src.height * scale));

  // Halve large images step by step first: one big drawImage() downscale aliases.
  let sw = src.width, sh = src.height;
  while (sw / 2 >= w && sh / 2 >= h) {
    const c = document.createElement("canvas");
    c.width = Math.round(sw / 2); c.height = Math.round(sh / 2);
    const cx = c.getContext("2d");
    cx.imageSmoothingQuality = "high";
    cx.drawImage(src, 0, 0, c.width, c.height);
    src = c; sw = c.width; sh = c.height;
  }

  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff"; // transparent pixels -> white, as they appear on most pages
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, w, h);
  const x0 = Math.floor((w - 384) / 2), y0 = Math.floor((h - 384) / 2);
  const px = ctx.getImageData(x0, y0, 384, 384).data;

  const n = 384 * 384;
  const t = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    for (let ch = 0; ch < 3; ch++) {
      t[ch * n + i] = (px[i * 4 + ch] / 255 - CLIP_MEAN[ch]) / CLIP_STD[ch];
    }
  }
  return new ort.Tensor("float32", t, [1, 3, 384, 384]);
}

let inferQueue = Promise.resolve();

/** Returns a badge result for an image blob. Runs one inference at a time. */
function localImageScore(blob, what) {
  const job = inferQueue.then(async () => {
    const { session } = await getModel("image");
    const input = await preprocess(blob);
    const out = await session.run({ [session.inputNames[0]]: input });
    const logit = out[session.outputNames[0]].data[0];
    const p = 1 / (1 + Math.exp(-logit));
    return {
      score: Math.round(p * 100), source: "local",
      detail: "Nothing was uploaded.\n" +
        "Catches about 3 in 4 images from new AI generators and wrongly flags about 1 in 10 real photos. " +
        "Drawings and digital art are often flagged wrongly."
    };
  });
  inferQueue = job.catch(() => {});
  return job.catch(e => ({
    score: null, source: "error", transient: true,
    detail: "Image check failed: " + e.message
  }));
}
