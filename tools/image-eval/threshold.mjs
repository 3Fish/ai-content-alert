// Picks a badge threshold per model and checks it on images it was not picked on.
// For each of N random half/half splits (stratified by group): choose the lowest threshold whose share of real
// images flagged on half A is <= the target, then measure real flagged and ai-current caught on half B.
// One threshold covers all variants (web, frame, thumb): the add-on cannot tell them apart.
// node threshold.mjs [targetFpr=0.05] [splits=500] [variant to pick the threshold on; default: all variants]
import { readFile, readdir } from "node:fs/promises";

const target = Number(process.argv[2] || 0.05), N = Number(process.argv[3] || 500), pickOn = process.argv[4] || "";
const set = JSON.parse(await readFile(new URL("./set.json", import.meta.url)));
const byFile = new Map(set.map(f => [f.file, f]));
const dir = new URL("./cache/scores/", import.meta.url);

let seed = 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const pct = x => (100 * x).toFixed(1).padStart(5) + " %";

for (const f of (await readdir(dir)).filter(f => f.endsWith(".jsonl")).sort()) {
  const id = f.slice(0, -6);
  const rows = (await readFile(new URL(f, dir), "utf8")).split("\n").filter(Boolean).map(JSON.parse);
  const groups = new Map(); // stratum -> files
  for (const s of set) if (!groups.has(s.stratum)) groups.set(s.stratum, []);
  for (const s of set) groups.get(s.stratum).push(s.file);
  const scores = new Map(); // file -> [{variant,p}]
  for (const r of rows) (scores.get(r.file) || scores.set(r.file, []).get(r.file)).push(r);
  const res = { t: [], fpr: [], rec: {} };
  const variants = [...new Set(rows.map(r => r.variant))];
  for (const v of variants) res.rec[v] = [];
  res.fprV = Object.fromEntries(variants.map(v => [v, []]));
  for (let k = 0; k < N; k++) {
    const A = new Set(), B = new Set();
    for (const files of groups.values()) for (const file of files) (rnd() < 0.5 ? A : B).add(file);
    const realA = rows.filter(r => A.has(r.file) && byFile.get(r.file).label === 0 && (!pickOn || r.variant === pickOn)).map(r => r.p).sort((x, y) => y - x);
    const t = realA[Math.floor(target * realA.length)] ?? 1; // flag when p > t
    res.t.push(t);
    const inB = rows.filter(r => B.has(r.file));
    const real = inB.filter(r => byFile.get(r.file).label === 0);
    res.fpr.push(real.filter(r => r.p > t).length / real.length);
    for (const v of variants) {
      const rv = real.filter(r => r.variant === v);
      res.fprV[v].push(rv.filter(r => r.p > t).length / rv.length);
      const cur = inB.filter(r => r.variant === v && byFile.get(r.file).stratum === "ai-current");
      res.rec[v].push(cur.filter(r => r.p > t).length / cur.length);
    }
  }
  const band = a => `${pct(q(a, 0.5))} (5–95 %: ${pct(q(a, 0.05)).trim()} – ${pct(q(a, 0.95)).trim()})`;
  console.log(`\n${id}: target ${target * 100} % real flagged${pickOn ? " (" + pickOn + " only)" : ""}, ${N} splits`);
  console.log(`  threshold picked on half A: median ${q(res.t, 0.5).toFixed(3)} (5–95 %: ${q(res.t, 0.05).toFixed(3)} – ${q(res.t, 0.95).toFixed(3)})`);
  console.log(`  half B, real flagged (all variants): ${band(res.fpr)}`);
  for (const v of variants) console.log(`  half B, ${v.padEnd(5)}: real flagged ${band(res.fprV[v])}; ai-current caught ${band(res.rec[v])}`);
}
