// Scores set.json with the add-on's own text code (textmodel.js, models.js' textFeeds, lib/tokenizers.min.js)
// and ONNX Runtime Web's WASM kernels (the same kernels Firefox runs), once with joinLines on and once off.
// Output: results/scores.json  { id: { on: rawScore, off: rawScore } }
import { readFile, writeFile, mkdir } from "node:fs/promises";
import vm from "node:vm";
import * as ort from "onnxruntime-web";

const ROOT = new URL("../../", import.meta.url);
const CACHE = new URL("./cache/", import.meta.url);
ort.env.wasm.numThreads = Number(process.env.ORT_THREADS || 1);

const src = f => readFile(new URL(f, ROOT), "utf8");
// Typed arrays from this realm: ort checks "instanceof BigInt64Array" against its own realm.
const ctx = vm.createContext({ console, Promise, setTimeout, clearTimeout, setInterval: () => 0, crypto: globalThis.crypto,
  TextEncoder, TextDecoder, ort, BigInt64Array, Float32Array, Int32Array, BigInt, browser: { storage: { local: { get: async d => d, set: async () => {} } } } });
for (const f of ["lib/tokenizers.min.js", "defaults.js", "models.js", "textmodel.js"])
  vm.runInContext(await src(f), ctx, { filename: f });

const json = async f => JSON.parse(await readFile(new URL(f, CACHE), "utf8"));
// MODEL=de-mmbert (default, set.json) or MODEL=en-fakespot (set-en.json).
const MODEL = process.env.MODEL || "de-mmbert", L = MODEL.slice(0, 2);
ctx.__session = await ort.InferenceSession.create(new URL(MODEL + ".onnx", CACHE).pathname);
ctx.__assets = { calibration: L === "de" ? await json("de-calibration.json") : null };
ctx.__tok = [await json(L + "-tokenizer.json"), await json(L + "-tokenizer_config.json")];
vm.runInContext("__assets.tokenizer = new HFTokenizers.Tokenizer(__tok[0], __tok[1]);" +
  "getModel = async () => ({ session: __session, assets: __assets });", ctx);

const base = vm.runInContext(`AISCAN_DEFAULTS.textModels.find(e => e.id === "${MODEL}")`, ctx);
const entry = joinLines => ({ ...base, joinLines, flagAt: 101 }); // flagAt 101: always return the raw score

const set = JSON.parse(await readFile(new URL(L === "de" ? "./set.json" : "./set-en.json", import.meta.url), "utf8"));
// Resumable: scores already in results/scores.json are kept, and the file is written every 25 texts.
await mkdir(new URL("./results/", import.meta.url), { recursive: true });
const OUT = new URL(`./results/scores-${MODEL}.json`, import.meta.url);
const out = await readFile(OUT, "utf8").then(JSON.parse, () => ({}));
let n = 0;
for (const it of set) {
  if (out[it.id]) continue;
  const r = {};
  for (const [k, on] of [["on", true], ["off", false]]) {
    const res = await ctx.localTextScore(it.text, { lang: L, entry: entry(on) });
    if (res.source === "error") throw new Error(`${it.id}: ${res.detail}`);
    r[k] = res.rawScore;
  }
  out[it.id] = r;
  if (++n % 25 === 0) { await writeFile(OUT, JSON.stringify(out)); console.error(Object.keys(out).length, "/", set.length); }
}
await writeFile(OUT, JSON.stringify(out));
console.error("done", n);
