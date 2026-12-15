// Compares the add-on's canvas preprocessing (localmodel.js, run in Chromium, not Firefox) with lib.mjs (sharp) on fev v13.
// node parity.mjs [number of images]
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
const EVAL = new URL("./", import.meta.url).pathname;

// Playwright with Chromium must be installed (PLAYWRIGHT_DIR = folder whose node_modules has it, default: this folder).
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR || EVAL)("playwright");
const ort = await import(EVAL + "node_modules/onnxruntime-web/dist/ort.node.min.mjs");
const { preprocess, MODELS } = await import(EVAL + "lib.mjs");
const m = MODELS["fev-v13"];
const session = await ort.InferenceSession.create(EVAL + "models/fev-v13.onnx");
const sig = x => 1 / (1 + Math.exp(-x));
const src = await readFile(new URL("../../localmodel.js", import.meta.url), "utf8");

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent("<html><body></body></html>");
await page.addScriptTag({ content: "var ort={Tensor:class{constructor(t,d,s){this.data=d;this.dims=s}},env:{wasm:{}}};\n" + src });
const files = (await readdir(EVAL + "cache/img")).slice(0, Number(process.argv[2] || 25));
const rows = [];
for (const f of files) {
  const bytes = await readFile(EVAL + "cache/img/" + f);
  const b64 = bytes.toString("base64");
  const canvasT = await page.evaluate(async b64 => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const t = await preprocess(new Blob([bin]));
    return Array.from(t.data);
  }, b64);
  const sharpT = await preprocess(bytes, m);
  let d = 0; for (let i = 0; i < canvasT.length; i++) d += Math.abs(canvasT[i] - sharpT.data[i]);
  const run = async data => sig((await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", Float32Array.from(data), [1, 3, 384, 384]) }))[session.outputNames[0]].data[0]);
  const pc = await run(canvasT), ps = await run(sharpT.data);
  rows.push({ f, meanAbsDiff: +(d / canvasT.length).toFixed(4), canvas: +pc.toFixed(3), sharp: +ps.toFixed(3) });
}
await browser.close();
console.table(rows);
const dd = rows.map(r => Math.abs(r.canvas - r.sharp));
console.log("max |Δp|", Math.max(...dd).toFixed(3), "mean |Δp|", (dd.reduce((a, b) => a + b, 0) / dd.length).toFixed(3),
  "verdict flips at 0.65:", rows.filter(r => (r.canvas >= 0.65) !== (r.sharp >= 0.65)).length, "of", rows.length);
