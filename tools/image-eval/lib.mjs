// Shared code: image preprocessing (as in the model cards) and ONNX Runtime Web (WASM, same kernels as Firefox).
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import * as ort from "onnxruntime-web";

export const MODELS = JSON.parse(await readFile(new URL("./models.json", import.meta.url)));

ort.env.wasm.numThreads = Number(process.env.ORT_THREADS || 1);

/** Variants of one image: what the add-on sees in different situations. Each returns encoded image bytes. */
export const VARIANTS = {
  // The Commons thumbnail (≤ 1280 px wide, re-encoded by the thumbnailer), as a CMS would serve it.
  web: async buf => buf,
  // A video frame as the add-on captures it: shown at 640 px wide, screenshotted, JPEG quality 92.
  frame: async buf => sharp(buf).rotate().flatten({ background: "#fff" })
    .resize({ width: 640, withoutEnlargement: true, kernel: "lanczos3" }).jpeg({ quality: 92 }).toBuffer(),
  // A small feed thumbnail: 320 px wide, JPEG quality 75.
  thumb: async buf => sharp(buf).rotate().flatten({ background: "#fff" })
    .resize({ width: 320, withoutEnlargement: true, kernel: "lanczos3" }).jpeg({ quality: 75 }).toBuffer()
};

/** Shortest edge -> 440 (bicubic, like PIL in the model cards), centre crop 384, normalise. NCHW float32. */
export async function preprocess(bytes, m) {
  const img = sharp(bytes, { failOn: "none" }).rotate().flatten({ background: "#fff" }).removeAlpha().toColourspace("srgb");
  const meta = await sharp(bytes, { failOn: "none" }).rotate().metadata();
  let w = meta.width, h = meta.height;
  if (meta.orientation >= 5) [w, h] = [h, w];
  const s = 440 / Math.min(w, h);
  const rw = Math.max(384, Math.round(w * s)), rh = Math.max(384, Math.round(h * s));
  const { data } = await img.resize(rw, rh, { kernel: "cubic", fit: "fill" })
    .extract({ left: Math.floor((rw - 384) / 2), top: Math.floor((rh - 384) / 2), width: 384, height: 384 })
    .raw().toBuffer({ resolveWithObject: true });
  const n = 384 * 384, t = new Float32Array(3 * n);
  for (let i = 0; i < n; i++)
    for (let c = 0; c < 3; c++) t[c * n + i] = (data[i * 3 + c] / 255 - m.mean[c]) / m.std[c];
  return new ort.Tensor("float32", t, [1, 3, 384, 384]);
}

export async function loadModel(id) {
  const session = await ort.InferenceSession.create(new URL(`./models/${id}.onnx`, import.meta.url).pathname,
    { executionProviders: ["wasm"] });
  const m = MODELS[id];
  return {
    id, m,
    /** Raw logit and calibrated probability for encoded image bytes. */
    async score(bytes) {
      const out = await session.run({ [session.inputNames[0]]: await preprocess(bytes, m) });
      const logit = out[session.outputNames[0]].data[0];
      const p = 1 / (1 + Math.exp(-(m.calibration.slope * logit + m.calibration.intercept)));
      return { logit, p };
    }
  };
}
