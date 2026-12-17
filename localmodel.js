/* On-device AI-image classifier (Community Forensics ViT-Small/16@384 fine-tunes, MIT).
 * Default: Thermostatic community-forensics-low-quality-detector-2026-08; the model list is IMAGE_MODELS in models.js.
 * Preprocessing (from the model cards): shortest edge -> 440, center-crop 384, the model's mean/std, RGB.
 * Output: one logit; P(AI) = sigmoid(slope * logit + intercept), the model's calibration.
 * Like the text models, a % is shown only at or above the model's threshold (flagAt); below it the badge says
 * "AI ?": these models miss many current AI images, so a low score is no sign of a real photo.
 * The model is downloaded, verified and updated by models.js.
 */
"use strict";

function setupOrt() {
  if (typeof browser !== "undefined" && browser.runtime && browser.runtime.getURL)
    ort.env.wasm.wasmPaths = browser.runtime.getURL("ort/");
  ort.env.wasm.numThreads = 1; // no SharedArrayBuffer in extension pages
  ort.env.wasm.proxy = false;
}

async function preprocess(blob, cfg) {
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
      t[ch * n + i] = (px[i * 4 + ch] / 255 - cfg.mean[ch]) / cfg.std[ch];
    }
  }
  return new ort.Tensor("float32", t, [1, 3, 384, 384]);
}

let inferQueue = Promise.resolve();

/** Calibrated P(AI) for a raw logit. */
function imageProbability(logit, cfg) {
  return 1 / (1 + Math.exp(-(cfg.slope * logit + cfg.intercept)));
}

/** Returns a badge result for an image blob. Runs one inference at a time. */
function localImageScore(blob, what) {
  const job = inferQueue.then(async () => {
    const { session } = await getModel("image");
    const cfg = modelSpec("image").image;
    const input = await preprocess(blob, cfg);
    const out = await session.run({ [session.inputNames[0]]: input });
    const p = imageProbability(out[session.outputNames[0]].data[0], cfg);
    if (!Number.isFinite(p)) throw new Error("the model returned no valid score");
    const score = Math.floor(p * 100); // floor: a shown score is never below the threshold it is compared with
    if (score < cfg.flagAt) {
      return { score: null, source: "local", rawScore: score,
        detail: `Model score: ${score}% — below the ${cfg.flagAt}% needed to show a result (${cfg.name}). Nothing was uploaded.\n` +
          "A low score does not mean it is real: the model misses many current AI images, more when they are small." };
    }
    return { score, source: "local",
      detail: `Checked on your device (${cfg.name}); nothing was uploaded. Treat it as a hint, not proof.\n` + cfg.claim };
  });
  inferQueue = job.catch(() => {});
  return job.catch(e => ({
    score: null, source: "error", transient: true,
    detail: "Image check failed: " + e.message
  }));
}
