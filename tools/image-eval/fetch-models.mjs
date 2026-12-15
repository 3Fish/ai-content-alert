// Downloads the ONNX files listed in models.json at their pinned revisions and checks their SHA-256.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";

const MODELS = JSON.parse(await readFile(new URL("./models.json", import.meta.url)));
const dir = new URL("./models/", import.meta.url);
await mkdir(dir, { recursive: true });
const sha = b => createHash("sha256").update(b).digest("hex");

for (const [id, m] of Object.entries(MODELS)) {
  const path = new URL(id + ".onnx", dir);
  try {
    if ((await stat(path)).size && sha(await readFile(path)) === m.sha256) { console.log(id, "ok (cached)"); continue; }
  } catch { /* not there */ }
  const url = `https://huggingface.co/${m.repo}/resolve/${m.revision}/${m.file}`;
  console.log(id, "downloading", url);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${id}: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (sha(buf) !== m.sha256) throw new Error(`${id}: SHA-256 mismatch`);
  await writeFile(path, buf);
  console.log(id, "ok", buf.length, "bytes");
}
