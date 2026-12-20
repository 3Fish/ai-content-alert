// Report: share of texts at or above the add-on's threshold (80), with joinLines on and off, per group and kind.
// Wilson 95 % intervals. Writes results/report.md.
import { readFile, writeFile } from "node:fs/promises";

const MODEL = process.env.MODEL || "de-mmbert", L = MODEL.slice(0, 2);
const set = JSON.parse(await readFile(new URL(L === "de" ? "./set.json" : "./set-en.json", import.meta.url), "utf8"));
const scores = JSON.parse(await readFile(new URL(`./results/scores-${MODEL}.json`, import.meta.url), "utf8"));
const AT = Number(process.env.FLAG_AT || 80);

function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}
const pct = x => (100 * x).toFixed(0);
const fmt = (k, n) => { const [lo, hi] = wilson(k, n); return `${k}/${n} (${pct(k / n)} %, ${pct(lo)}–${pct(hi)})`; };
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

const groups = new Map();
for (const it of set) {
  const key = `${it.group} | ${it.kind}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push({ ...it, ...scores[it.id] });
}

const lines = [
  `# German text model: joinLines on vs. off`,
  ``,
  `Model: aliissa824/german-academic-ai-text-mmbert-small @8bf73b3f, onnx/model_quantized.onnx, temperature 3.4476.`,
  `Scored with the add-on's textmodel.js and ONNX Runtime Web WASM in Node. Flagged = raw score ≥ ${AT}.`,
  `Kinds: whole = the full text; single = one paragraph of ≥ 400 characters (no line breaks either way);`,
  `joined = a short paragraph scored with its neighbours, joined by blank lines, as content.js does.`,
  ``,
  `| Group | Kind | Flagged, joinLines on | Flagged, joinLines off | Median score on / off | Verdict changed |`,
  `|---|---|---|---|---|---|`
];
for (const [key, items] of [...groups].sort()) {
  const [g, k] = key.split(" | ");
  const on = items.filter(x => x.on >= AT).length, off = items.filter(x => x.off >= AT).length;
  const flip = items.filter(x => (x.on >= AT) !== (x.off >= AT)).length;
  lines.push(`| ${g} | ${k} | ${fmt(on, items.length)} | ${fmt(off, items.length)} | ${median(items.map(x => x.on))} / ${median(items.map(x => x.off))} | ${flip} |`);
}
await writeFile(new URL(`./results/report-${MODEL}.md`, import.meta.url), lines.join("\n") + "\n");
console.log(lines.join("\n"));
