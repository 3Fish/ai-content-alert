/* Model manager: downloads detection models from Hugging Face, verifies every
 * file, self-tests the model, and checks for updates once a day.
 *
 * Kinds of models:
 *   "image"            – the image/video model (repo configurable)
 *   "text:<id>"        – one entry of the user-editable text model list (settings.textModels)
 *
 * - All files of one version are fetched at the same commit, so they always match.
 * - Large (LFS) files are checked against the SHA-256 the Hub reports, small files
 *   against their git blob hash. A mismatch rejects the download.
 * - A new version only replaces the old one after it loads and passes a self-test.
 * - The detector tag used for cache keys includes the model file's hash, so results
 *   from an old model version are never reused for a new one.
 */
"use strict";

const HF = "https://huggingface.co";
const MODEL_CACHE = "aiscan-models-v2";
const UPDATE_EVERY_MS = 24 * 3600 * 1000;

/* Image models whose preprocessing, calibration and threshold are known. The repo setting picks one.
 * flagAt: a % is shown only at or above it; below, the badge says "AI ?" (see localmodel.js).
 * claim: what our own measurement (tools/image-eval) or the model card says, for the tooltip. */
const IMAGENET_MEAN = [0.485, 0.456, 0.406], IMAGENET_STD = [0.229, 0.224, 0.225];
const CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073], CLIP_STD = [0.26862954, 0.26130258, 0.27577711];
const IMAGE_MODELS = {
  // Default since v0.12.4. Calibration from the repo's calibrator.json (Platt). Threshold 96: picked on half of our
  // Wikimedia test set for ~5 % real images flagged, checked on the other half (tools/image-eval/threshold.mjs).
  "Thermostatic/community-forensics-low-quality-detector-2026-08": {
    name: "Community Forensics low-quality 2026-08", file: "community_forensics_low_quality_fp16.onnx",
    mean: IMAGENET_MEAN, std: IMAGENET_STD, slope: 0.6352260751077209, intercept: -0.2643220522904507,
    flagAt: 96, tagBase: "cflq",
    claim: "In our test with Wikimedia images it caught about 3 in 4 AI images from 2025–26 generators " +
      "(about half when the image is small) and wrongly flagged about 1 in 20 real images; " +
      "digital art and 3D renders more often, about 1 in 8."
  },
  // Default up to v0.12.3. Threshold 65 from its model card. Also used for repos not listed here.
  "angelhd25/ull-ai-image-detector": {
    name: "fev v13", file: "commfor384_web_v13_fp32.onnx",
    mean: CLIP_MEAN, std: CLIP_STD, slope: 1, intercept: 0,
    flagAt: 65, tagBase: "fev-t",  // "-t": results from before the threshold must not be reused
    claim: "In our test with Wikimedia images it caught about 3 in 5 AI images from 2025–26 generators " +
      "and wrongly flagged about 1 in 11 real images; digital art about 1 in 5."
  }
};
// Pinned to the measured commit: a new upload could change the calibration that the threshold depends on.
const DEFAULT_IMAGE_REPO = "Thermostatic/community-forensics-low-quality-detector-2026-08@6fca3e7f4365363ee5c0fdb1a17d73917d54413d";

/** Preprocessing, calibration and threshold for an image repo ("owner/name" or "owner/name@revision"). */
function imageModelConfig(repo) {
  return IMAGE_MODELS[splitRepo(repo).id] || IMAGE_MODELS["angelhd25/ull-ai-image-detector"];
}
function imageSpec() {
  const c = imageModelConfig(modelRepo("image"));
  return { label: "Images & video", files: { model: c.file }, tagBase: c.tagBase, image: c };
}

/** Fields of a text model entry, with defaults for anything left empty. */
const TEXT_MODEL_FIELDS = {
  id: "", name: "", languages: [], repo: "", enabled: true,
  modelFile: "onnx/model_quantized.onnx", tokenizerFile: "tokenizer.json",
  tokenizerConfigFile: "tokenizer_config.json", calibrationFile: "",
  humanClass: 0, flagAt: 80, maxTokens: 512
};

function currentSettings() { return typeof settings !== "undefined" ? settings : {}; }

function textModelEntries() {
  return (currentSettings().textModels || []).map(e => Object.assign({}, TEXT_MODEL_FIELDS, e));
}
function textModelEntry(id) { return textModelEntries().find(e => e.id === id); }

function modelSpec(kind) {
  if (kind === "image") return imageSpec();
  if (!kind.startsWith("text:")) return null;
  const e = textModelEntry(kind.slice(5));
  if (!e) return null;
  const files = { model: e.modelFile, tokenizer: e.tokenizerFile, tokenizerConfig: e.tokenizerConfigFile };
  if (e.calibrationFile) files.calibration = e.calibrationFile;
  // The tag names the input handling too: results scored with line breaks must not be reused without them.
  return { label: e.name || e.id, files, tagBase: e.id + (e.joinLines ? "-j" : ""), text: e };
}

function modelKinds() {
  return ["image", ...textModelEntries().filter(e => e.enabled).map(e => "text:" + e.id)];
}

function modelRepo(kind) {
  if (kind === "image") return (currentSettings().modelRepoImage || DEFAULT_IMAGE_REPO).trim();
  const spec = modelSpec(kind);
  return spec ? (spec.text.repo || "").trim() : "";
}

const modelStates = {};   // kind -> { status, progress, error, version, commit, lastCheck, repo }
const loaded = {};        // kind -> Promise<{ session, assets }>
function stateFor(kind) {
  return modelStates[kind] || (modelStates[kind] = { status: "idle", progress: 0, error: "", version: "", lastCheck: 0, repo: "" });
}

/** Short version id used in cache keys, e.g. "en-fakespot-281ef309". */
function modelTag(kind) {
  const spec = modelSpec(kind);
  return (spec ? spec.tagBase : "none") + "-" + (stateFor(kind).version || "none");
}

function hex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** git blob id = sha1("blob <len>\0" + content) */
async function gitBlobSha1(bytes) {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head); all.set(bytes, head.length);
  return hex(await crypto.subtle.digest("SHA-1", all));
}

async function readRecords() {
  const r = await browser.storage.local.get({ modelRecords: {} });
  return r.modelRecords;
}
async function writeRecord(kind, rec) {
  const all = await readRecords();
  if (rec) all[kind] = rec; else delete all[kind];
  await browser.storage.local.set({ modelRecords: all });
}

/** "owner/name" or "owner/name@revision" (branch, tag or e.g. refs/pr/1 for an open pull request). */
function splitRepo(repo) {
  const at = repo.indexOf("@");
  return at < 0 ? { id: repo, rev: "" } : { id: repo.slice(0, at), rev: repo.slice(at + 1) };
}

/** Asks the Hub what the current version of a repo (or of one revision) looks like. */
async function remoteInfo(repo, spec) {
  const { id, rev } = splitRepo(repo);
  const url = rev ? `${HF}/api/models/${id}/revision/${encodeURIComponent(rev)}?blobs=true` : `${HF}/api/models/${id}?blobs=true`;
  const r = await fetch(url, { credentials: "omit" });
  if (!r.ok) throw new Error(`Hugging Face answered HTTP ${r.status} for ${repo}`);
  const j = await r.json();
  const files = {};
  for (const [role, path] of Object.entries(spec.files)) {
    const s = (j.siblings || []).find(x => x.rfilename === path);
    if (!s) throw new Error(`${repo} has no file ${path}`);
    files[role] = { path, size: s.size, sha256: s.lfs && s.lfs.sha256, blobId: s.blobId };
  }
  return { commit: j.sha, files };
}

async function downloadFile(url, expectedSize, onProgress) {
  const r = await fetch(url, { credentials: "omit" });
  if (!r.ok) throw new Error("download failed: HTTP " + r.status);
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (onProgress && expectedSize) onProgress(got / expectedSize);
  }
  const bytes = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  return bytes;
}

async function verify(bytes, info) {
  if (info.sha256) {
    if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== info.sha256) throw new Error(`${info.path}: SHA-256 mismatch`);
  } else if (info.blobId) {
    if (await gitBlobSha1(bytes) !== info.blobId) throw new Error(`${info.path}: git hash mismatch`);
  } else {
    throw new Error(`${info.path}: Hub reported no hash`);
  }
}

const cacheKey = (repo, commit, path) => `${HF}/${splitRepo(repo).id}/resolve/${commit}/${path}`;

/** Builds session + assets from file bytes and runs the self-test. */
async function instantiate(kind, filesBytes) {
  setupOrt();
  const session = await ort.InferenceSession.create(filesBytes.model, { executionProviders: ["wasm"] });
  const assets = {};
  const json = (b, name) => {
    try { return JSON.parse(new TextDecoder().decode(b)); }
    catch (e) { throw new Error(`self-test failed: ${name} is not valid JSON`); }
  };
  if (filesBytes.tokenizer) assets.tokenizer = new HFTokenizers.Tokenizer(json(filesBytes.tokenizer, "tokenizer"), json(filesBytes.tokenizerConfig, "tokenizer config"));
  if (filesBytes.calibration) assets.calibration = json(filesBytes.calibration, "calibration file");
  try { await selfTest(kind, session, assets); }
  catch (e) { throw new Error(/^self-test/.test(e.message) ? e.message : "self-test failed: " + e.message.slice(0, 160)); }
  return { session, assets };
}

/** Downloads, verifies and self-tests one version. Does not touch the running version. */
async function installVersion(kind, repo, info) {
  const st = stateFor(kind);
  const total = Object.values(info.files).reduce((a, f) => a + (f.size || 0), 0);
  let done = 0;
  const bytes = {};
  for (const [role, f] of Object.entries(info.files)) {
    const before = done;
    bytes[role] = await downloadFile(cacheKey(repo, info.commit, f.path), f.size,
      p => { st.progress = (before + p * f.size) / total; });
    done += f.size || 0;
    await verify(bytes[role], f);
  }
  st.status = "testing";
  const inst = await instantiate(kind, bytes);
  const cache = await caches.open(MODEL_CACHE);
  for (const [role, f] of Object.entries(info.files))
    await cache.put(cacheKey(repo, info.commit, f.path), new Response(bytes[role]));
  const m = info.files.model;
  const record = { repo, commit: info.commit, files: info.files, version: (m.sha256 || m.blobId).slice(0, 8), installedAt: Date.now() };
  return { inst, record };
}

async function removeCachedVersion(rec) {
  if (!rec) return;
  const cache = await caches.open(MODEL_CACHE);
  for (const f of Object.values(rec.files)) await cache.delete(cacheKey(rec.repo, rec.commit, f.path));
}

/** True if a stored record still matches the model's current settings (repo and file names). */
function recordMatches(kind, rec) {
  const spec = modelSpec(kind);
  if (!rec || !spec || rec.repo !== modelRepo(kind)) return false;
  const want = Object.entries(spec.files).map(([r, p]) => r + "=" + p).sort().join();
  const have = Object.entries(rec.files).map(([r, f]) => r + "=" + f.path).sort().join();
  return want === have;
}

/** Returns { session, assets } for a model, installing it on first use. */
function getModel(kind) {
  if (loaded[kind]) return loaded[kind];
  const st = stateFor(kind);
  loaded[kind] = (async () => {
    const spec = modelSpec(kind);
    if (!spec) throw new Error("unknown model " + kind);
    const repo = modelRepo(kind);
    if (!repo) throw new Error(`no Hugging Face repo set for "${spec.label}"`);
    st.repo = repo;
    const rec = (await readRecords())[kind];
    if (recordMatches(kind, rec)) {
      const cache = await caches.open(MODEL_CACHE);
      const bytes = {};
      let complete = true;
      for (const [role, f] of Object.entries(rec.files)) {
        const hit = await cache.match(cacheKey(rec.repo, rec.commit, f.path));
        if (!hit) { complete = false; break; }
        bytes[role] = new Uint8Array(await hit.arrayBuffer());
      }
      if (complete) {
        st.status = "loading";
        const inst = await instantiate(kind, bytes);
        Object.assign(st, { status: "ready", version: rec.version, commit: rec.commit, error: "" });
        return inst;
      }
    }
    st.status = "downloading";
    st.progress = 0;
    const info = await remoteInfo(repo, spec);
    const { inst, record } = await installVersion(kind, repo, info);
    await writeRecord(kind, record);
    if (rec && rec.commit !== record.commit) await removeCachedVersion(rec);
    Object.assign(st, { status: "ready", version: record.version, commit: record.commit, error: "", lastCheck: Date.now() });
    return inst;
  })().catch(e => {
    loaded[kind] = null;
    st.status = "error";
    st.error = e.message;
    throw e;
  });
  return loaded[kind];
}

/** Checks one installed model for a newer commit and switches over if it passes all checks. */
async function updateModel(kind) {
  const st = stateFor(kind);
  const spec = modelSpec(kind);
  const repo = modelRepo(kind);
  const rec = (await readRecords())[kind];
  if (!spec || !repo || !recordMatches(kind, rec)) return { kind, updated: false, reason: "not installed" };
  st.lastCheck = Date.now();
  const info = await remoteInfo(repo, spec);
  if (info.commit === rec.commit) return { kind, updated: false, reason: "up to date" };
  const { modelRejected = {} } = await browser.storage.local.get("modelRejected");
  if (modelRejected[kind] === repo + "@" + info.commit)
    return { kind, updated: false, reason: "newest version was rejected earlier; still using " + rec.version };
  const prevStatus = st.status;
  st.status = "updating";
  try {
    const { inst, record } = await installVersion(kind, repo, info);
    await writeRecord(kind, record);
    loaded[kind] = Promise.resolve(inst);           // later inferences use the new version
    await removeCachedVersion(rec);
    Object.assign(st, { status: "ready", version: record.version, commit: record.commit, error: "" });
    return { kind, updated: true, from: rec.version, to: record.version };
  } catch (e) {
    st.status = prevStatus === "updating" ? "ready" : prevStatus;
    st.error = "update rejected: " + e.message;     // the old version keeps running
    modelRejected[kind] = repo + "@" + info.commit; // don't download the same bad version every day
    await browser.storage.local.set({ modelRejected });
    return { kind, updated: false, reason: st.error };
  }
}

async function checkModelUpdates() {
  const out = [];
  for (const kind of modelKinds()) {
    try { out.push(await updateModel(kind)); }
    catch (e) { out.push({ kind, updated: false, reason: e.message }); }
  }
  await browser.storage.local.set({ modelLastCheck: Date.now() });
  return out;
}

/** Drops a model's files and state, e.g. after its settings changed or it was removed. */
async function resetModel(kind) {
  const rec = (await readRecords())[kind];
  await removeCachedVersion(rec);
  await writeRecord(kind, null);
  loaded[kind] = null;
  Object.assign(stateFor(kind), { status: "idle", progress: 0, error: "", version: "", commit: "" });
}

/** Resets text models whose download-relevant settings changed, and removes deleted ones. */
async function onTextModelsChanged(oldList, newList) {
  const key = e => JSON.stringify([e.repo, e.modelFile, e.tokenizerFile, e.tokenizerConfigFile, e.calibrationFile]);
  const before = new Map((oldList || []).map(e => [e.id, key(Object.assign({}, TEXT_MODEL_FIELDS, e))]));
  const after = new Map((newList || []).map(e => [e.id, key(Object.assign({}, TEXT_MODEL_FIELDS, e))]));
  for (const [id, k] of before) if (after.get(id) !== k) await resetModel("text:" + id);
}

/** Deletes a downloaded image model that no longer matches the settings, e.g. the old default after v0.12.4. */
async function dropStaleImageModel() {
  const rec = (await readRecords()).image;
  if (rec && !recordMatches("image", rec)) await resetModel("image");
}

/** Restores version info at startup, so cache keys are right before the first model load. */
async function initModelStates() {
  const recs = await readRecords();
  for (const [kind, rec] of Object.entries(recs)) {
    if (modelSpec(kind) && recordMatches(kind, rec)) Object.assign(stateFor(kind), { version: rec.version, commit: rec.commit, repo: rec.repo });
  }
}

function startModelUpdateTimer() {
  const tick = async () => {
    if (currentSettings().autoUpdateModels === false) return;
    const { modelLastCheck = 0 } = await browser.storage.local.get("modelLastCheck");
    if (Date.now() - modelLastCheck >= UPDATE_EVERY_MS) checkModelUpdates().catch(() => {});
  };
  setTimeout(tick, 60 * 1000);           // shortly after browser start
  setInterval(tick, 3600 * 1000);        // then look hourly whether a day has passed
}

/* ---------- self-tests: a new version must load and give sane output ---------- */
async function selfTest(kind, session, assets) {
  if (kind === "image") {
    const n = 384 * 384, t = new Float32Array(3 * n);
    for (let i = 0; i < t.length; i++) t[i] = ((i * 7919) % 255) / 255 - 0.5;
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", t, [1, 3, 384, 384]) });
    const v = out[session.outputNames[0]].data;
    if (!v.length || !Number.isFinite(v[0])) throw new Error("self-test: image model returned no finite score");
    return;
  }
  const e = modelSpec(kind).text;
  if (!assets.tokenizer) throw new Error("self-test: tokenizer missing");
  if (e.calibrationFile && !(assets.calibration && assets.calibration.temperature > 0))
    throw new Error("self-test: calibration file has no positive \"temperature\"");
  const ids = assets.tokenizer.encode("This is a short test sentence. Dies ist ein kurzer Testsatz. Ceci est une phrase de test.").ids;
  const out = await session.run(textFeeds(session, ids));
  const v = out[session.outputNames[0]].data;
  if (v.length < 2 || ![...v].every(Number.isFinite)) throw new Error(`self-test: expected at least 2 finite outputs, got ${v.length}`);
  if (e.humanClass >= v.length) throw new Error(`self-test: "human" class ${e.humanClass} does not exist (model has ${v.length} outputs)`);
}

function textFeeds(session, ids) {
  const feeds = {};
  for (const name of session.inputNames) {
    if (name.includes("mask")) feeds[name] = new ort.Tensor("int64", new BigInt64Array(ids.length).fill(1n), [1, ids.length]);
    else if (name.includes("type")) feeds[name] = new ort.Tensor("int64", new BigInt64Array(ids.length), [1, ids.length]);
    else feeds[name] = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
  }
  return feeds;
}
