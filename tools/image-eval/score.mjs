// Scores every image in set.json with one model and all variants. Resumable: results go to cache/scores/<model>.jsonl.
// node score.mjs <model-id> [variant,variant]   e.g.  node score.mjs thermo-frontier web,frame
import { readFile, appendFile, mkdir } from "node:fs/promises";
import { MODELS, VARIANTS, loadModel } from "./lib.mjs";

const id = process.argv[2];
if (!MODELS[id]) { console.error("model id? one of: " + Object.keys(MODELS).join(", ")); process.exit(1); }
const variants = (process.argv[3] || Object.keys(VARIANTS).join(",")).split(",");

const set = JSON.parse(await readFile(new URL("./set.json", import.meta.url)));
const dir = new URL("./cache/scores/", import.meta.url);
await mkdir(dir, { recursive: true });
const out = new URL(id + ".jsonl", dir);
const done = new Set();
try {
  for (const l of (await readFile(out, "utf8")).split("\n")) if (l) { const r = JSON.parse(l); done.add(r.file + "|" + r.variant); }
} catch { /* first run */ }

const model = await loadModel(id);
let n = 0, failed = 0;
const t0 = Date.now();
for (const f of set) {
  let bytes;
  try { bytes = await readFile(new URL("./cache/img/" + f.file, import.meta.url)); } catch { continue; }
  for (const v of variants) {
    if (done.has(f.file + "|" + v)) continue;
    try {
      const { logit, p } = await model.score(await VARIANTS[v](bytes));
      await appendFile(out, JSON.stringify({ file: f.file, variant: v, logit: +logit.toFixed(4), p: +p.toFixed(5) }) + "\n");
      n++;
    } catch (e) {
      failed++;
      console.warn(id, f.file, v, String(e.message || e).slice(0, 120));
    }
    if (n && n % 100 === 0) console.log(`${id}: ${n} scored, ${((Date.now() - t0) / n / 1000).toFixed(2)} s each`);
  }
}
console.log(`${id}: ${n} new scores, ${failed} failed`);
