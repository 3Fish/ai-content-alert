/* AI Content Badges — background script.
 * Does all network work (image downloads, API calls, screenshots) so content
 * scripts are not limited by page CORS. Every result has the shape
 *   { score: 0..100 | null, source: "meta"|"api"|"heuristic"|"none"|"error", detail: string }
 * score === null means "no evidence either way" — NOT "human-made".
 */
"use strict";

let settings = Object.assign({}, AISCAN_DEFAULTS);

/** Settings of the built-in commercial APIs (removed in v0.10). Their keys are deleted from storage. */
const REMOVED_KEYS = ["textProvider", "pangramKey", "gptzeroKey", "imageProvider", "sightengineUser", "sightengineSecret"];
/** Cache tags of those APIs; their stored results are deleted once. */
const REMOVED_TAGS = /^[ti]:(pangram|gptzero|se-genai):/;
/** Sync settings (sync moved to the branch feature/sync-server in v0.11). Deleted from storage, token included. */
const SYNC_KEYS = ["syncEnabled", "syncUrl", "syncToken", "syncIntervalMin", "syncHeuristic", "syncShareUrls"];

/* ---------- persistent cache (BucketCache, see cachestore.js) ---------- */
const store = new BucketCache();
const storeReady = store.open().catch(e => { console.error("cache unavailable", e); return null; });
const ready = migrateSettings()
  .then(() => browser.storage.local.get(AISCAN_DEFAULTS))
  .then(s => { settings = s; })
  .then(() => dropStaleImageModel())
  .then(() => initModelStates())
  .then(() => startModelUpdateTimer());
browser.storage.onChanged.addListener(ch => {
  for (const k in ch) if (k in AISCAN_DEFAULTS) settings[k] = ch[k].newValue ?? AISCAN_DEFAULTS[k];
  // A different repo or file means a different model: drop the old one.
  if ("modelRepoImage" in ch) resetModel("image");
  if ("textModels" in ch) onTextModelsChanged(ch.textModels.oldValue || AISCAN_DEFAULTS.textModels, settings.textModels);
});

async function migrateSettings() {
  const gone = await browser.storage.local.get(REMOVED_KEYS);
  if (Object.keys(gone).length) {
    // "None" for images meant: no image model at all. Keep that choice.
    if (gone.imageProvider === "none") await browser.storage.local.set({ localImageModel: false });
    await browser.storage.local.remove(REMOVED_KEYS);
    storeReady.then(st => st && st.deleteWhere(e => REMOVED_TAGS.test(e.k))).catch(() => {});
  }
  const sync = await browser.storage.local.get(SYNC_KEYS);
  if (Object.keys(sync).length) {
    await browser.storage.local.remove(SYNC_KEYS);
    // Results pulled from a sync server came from other people: drop them, keep our own.
    storeReady.then(st => st && st.deleteWhere(e => e.r || (e.v && e.v.shared))).catch(() => {});
  }
  await migrateTextModels();
}

/** v0.7 had two fixed text models with their own repo settings; v0.8 has a list. */
async function migrateTextModels() {
  const old = await browser.storage.local.get(["modelRepoTextEn", "modelRepoTextDe", "textModels", "modelRecords"]);
  if (old.textModels) {
    const DE_REPO = "aliissa824/german-academic-ai-text-mmbert-small";
    let changed = false;
    for (const e of old.textModels) {
      if (e.id !== "de-mmbert" || !(e.repo === DE_REPO || (e.repo || "").startsWith(DE_REPO + "@"))) continue;
      // v0.8.0 expected the German model of PR #1 in the repo's top folder; the PR now has it in onnx/.
      if (e.modelFile === "model_quantized.onnx") { e.modelFile = "onnx/model_quantized.onnx"; changed = true; }
      // v0.12.3: PR #1 is merged, use the main branch.
      if (e.repo === DE_REPO + "@refs/pr/1") { e.repo = DE_REPO; changed = true; }
      // v0.12.3: this model takes line breaks as an AI signal (see defaults.js). Set only once, so a user's "off" stays.
      if (e.joinLines === undefined) { e.joinLines = true; changed = true; }
    }
    if (changed) await browser.storage.local.set({ textModels: old.textModels });
    return;
  }
  const list = JSON.parse(JSON.stringify(AISCAN_DEFAULTS.textModels));
  if (old.modelRepoTextEn) list.find(e => e.id === "en-fakespot").repo = old.modelRepoTextEn;
  if (old.modelRepoTextDe) list.find(e => e.id === "de-mmbert").repo = old.modelRepoTextDe;
  // Drop v0.7's downloaded text models (stored under the old names) to free the space.
  const recs = old.modelRecords || {};
  for (const k of ["textEn", "textDe"]) { await removeCachedVersion(recs[k]); delete recs[k]; }
  await browser.storage.local.set({ textModels: list, modelRecords: recs });
  await browser.storage.local.remove(["modelRepoTextEn", "modelRepoTextDe"]);
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const VIDEO_HEAD_BYTES = 2 * 1024 * 1024;


async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** 128-bit content fingerprint: first 16 bytes of SHA-256, hex. */
async function fingerprint(data) {
  return (await sha256Hex(data)).slice(0, 32);
}

/* Local result cache. Keys (all stay on this device):
 *   t:<detector>:<fp128>   text        i:<detector>:<fp128>   image bytes
 *   u:<sha256 of URL>      image URL -> image fingerprint
 *   v:<sha256 of URL>      video file metadata
 *   f:<detector>:<sha256 of video id>   video frame result (see videoId) */
async function cacheGet(key) {
  if (!(await storeReady)) return undefined;
  return store.get(key);
}
async function cachePut(key, r) {
  if (!r || r.transient || !(await storeReady)) return;
  const { transient, ...v } = r;
  await store.put(key, v);
}

/** Tags make sure a result is only reused for the detector (and model version) that produced it. */
async function textTag(route) {
  const remote = remoteDetectorFor(settings.remoteDetectors, "text", route.lang);
  if (remote) return remoteTag(remote);
  if (settings.localTextModel) return route.entry ? modelTag("text:" + route.entry.id) : "nomodel-" + (route.lang || "x");
  return settings.textHeuristic ? "heur2" : "off";
}
async function imageTag() {
  const remote = remoteDetectorFor(settings.remoteDetectors, "image");
  if (remote) return remoteTag(remote);
  if (settings.localImageModel) return modelTag("image");
  return "meta1";
}

/* In-memory de-duplication of identical requests that are running at the same time. */
const inflight = new Map();
function once(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function limiter(n) {
  let active = 0;
  const q = [];
  const next = () => {
    if (active >= n || !q.length) return;
    active++;
    const { fn, res, rej } = q.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); });
  };
  return fn => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}
const net = limiter(4);
const capture = limiter(1);

const budget = new Map();
browser.tabs.onUpdated.addListener((id, ch) => { if (ch.status === "loading") budget.delete(id); });
browser.tabs.onRemoved.addListener(id => budget.delete(id));
function takeBudget(tabId) {
  const used = budget.get(tabId) || 0;
  if (used >= settings.maxApiCallsPerPage) return false;
  budget.set(tabId, used + 1);
  return true;
}
const NO_BUDGET = () => ({ score: null, source: "none", transient: true,
  detail: "API budget for this page is used up (see options)." });

const pct = x => (typeof x === "number" ? Math.round(x * 100) + "%" : "?");

/* ---------- downloads ---------- */
async function fetchBytes(url, maxBytes, headers) {
  const r = await fetch(url, { credentials: "include", headers: headers || {} });
  if (!r.ok && r.status !== 206) throw new Error("HTTP " + r.status);
  const type = r.headers.get("content-type") || "";
  const reader = r.body.getReader();
  const chunks = [];
  let total = 0, truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (total >= maxBytes) { truncated = true; reader.cancel(); break; }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return { bytes: out, truncated, type };
}

/* ---------- local provenance check (C2PA / IPTC / generator metadata) ---------- */
const GENERATOR_SIGNS = [
  [/Steps: \d+, Sampler: /, "Stable Diffusion WebUI generation parameters"],
  [/"class_type"\s*:\s*"(KSampler|CheckpointLoaderSimple)/, "ComfyUI workflow"],
  [/Midjourney/i, "Midjourney"],
  [/DALL[·\-\s]?E/, "DALL·E"],
  [/Adobe Firefly/i, "Adobe Firefly"],
  [/NovelAI/i, "NovelAI"],
  [/Stable Diffusion/i, "Stable Diffusion"],
  [/\bComfyUI\b/, "ComfyUI"],
  [/\bInvokeAI\b/i, "InvokeAI"],
  [/\bLeonardo\.Ai\b/i, "Leonardo.Ai"],
  [/\bIdeogram\b/i, "Ideogram"]
];

function scanMetadata(bytes) {
  const s = new TextDecoder("latin1").decode(bytes);
  if (/compositeWithTrainedAlgorithmicMedia/.test(s))
    return { score: 90, source: "meta",
      detail: "The file's built-in label says: edited with AI." };
  if (/trainedAlgorithmicMedia/.test(s))
    return { score: 99, source: "meta",
      detail: "The file's built-in label says: generated by AI." };
  for (const [re, name] of GENERATOR_SIGNS) {
    if (re.test(s))
      return { score: 95, source: "meta",
        detail: `The file names an AI tool: ${name}.` };
  }
  const note = (/c2pa/.test(s) && /jumb/.test(s))
    ? "Has Content Credentials without an AI label."
    : "";
  return { score: null, note };
}

/* ---------- remote detectors (configured in the options, see remote.js) ---------- */
/** True if the user allowed (in Firefox's own prompt) the data this detector sends. */
async function remoteConsented(d) {
  try { return await browser.permissions.contains({ data_collection: remoteConsentNeeded(d) }); }
  catch (e) { return false; } // no built-in consent in this Firefox: never send
}
const CONSENT_NAMES = { websiteContent: "website content", browsingActivity: "browsing activity" };

async function runRemote(d, input, tabId) {
  // Nothing from the page leaves the device without the user's consent in Firefox's permission prompt.
  if (!(await remoteConsented(d)))
    return { score: null, source: "none", unchecked: true, transient: true,
      detail: `Not sent to remote detector "${d.name || d.id}": sending ${remoteConsentNeeded(d).map(x => CONSENT_NAMES[x] || x).join(" and ")} ` +
        "is not allowed. Allow it in the options under Remote detectors." };
  if (!takeBudget(tabId)) return NO_BUDGET();
  try {
    const out = await net(() => remoteCall(d, input));
    return remoteResult(d, out);
  } catch (e) {
    return { score: null, source: "error", transient: true, detail: `Remote detector "${d.name || d.id}" failed: ${e.message}` };
  }
}

/** Options page "Test" button: one request with built-in sample content (not from any page),
 *  so it needs no data collection consent. No cache, no budget. */
const TEST_TEXT = "The quarterly report shows steady growth across all regions. Revenue rose by eight percent, " +
  "driven mainly by new customers in the north. Costs stayed flat, so the margin improved. " +
  "The board expects similar numbers next quarter, although supply problems could slow deliveries.";
async function testRemote(raw) {
  let d;
  try { d = validateRemoteDetector(raw, 0); } catch (e) { return { ok: false, error: e.message }; }
  let input;
  if (d.media === "text") input = { text: TEST_TEXT };
  else {
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const g = c.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 256, 256);
    grad.addColorStop(0, "#4a7bd0"); grad.addColorStop(1, "#e8c070");
    g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
    input = { blob: await new Promise(res => c.toBlob(res, "image/jpeg", 0.9)),
      imageUrl: browser.runtime.getURL("icons/logo-a-question.svg") };
  }
  try {
    const out = await remoteCall(d, input);
    const r = remoteResult(d, out);
    return { ok: true, score: Math.round(out.p * 100), shown: r.score, raw: out.raw.slice(0, 600), summary: out.summary };
  } catch (e) {
    return { ok: false, error: e.message, raw: (e.raw || "").slice(0, 600) };
  }
}

/* ---------- weak local text heuristic ---------- */
// Only phrases that are genuinely overused by LLMs. Everyday connectives
// ("moreover", "zudem", "darüber hinaus") were removed: they caused false alarms.
const MARKERS = [
  "delve", "tapestry", "it's important to note", "it is important to note", "it's worth noting",
  "plays a crucial role", "plays a pivotal role", "navigate the complexities", "a testament to",
  "in today's fast-paced", "in the ever-evolving", "unlock the potential", "embark on a journey",
  "in the realm of", "multifaceted", "game-changer", "whether you're a",
  "es ist wichtig zu beachten", "zusammenfassend lässt sich sagen", "spielt eine entscheidende rolle",
  "in der heutigen schnelllebigen", "vielschichtig", "tauchen wir ein", "eintauchen in die welt",
  "ein zeugnis für", "von entscheidender bedeutung"
];

function heuristic(text) {
  const t = text.replace(/\s+/g, " ").trim();
  const words = Math.max(1, t.split(" ").length);
  const sents = t.split(/(?<=[.!?])\s+(?=["„“(]?[A-ZÄÖÜ0-9])/).filter(s => s.length > 2);
  const lens = sents.map(s => s.split(" ").length);
  const mean = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
  const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, lens.length));
  const cv = mean ? sd / mean : 0.5;
  const lower = t.toLowerCase();
  const found = MARKERS.filter(m => lower.includes(m));
  const dashCount = (t.match(/—/g) || []).length;
  const dashes = dashCount / words * 1000;

  let z = -1.3 + (0.5 - cv) * 2.5 + Math.min(found.length, 5) * 0.45 + Math.min(dashes, 10) * 0.08;
  if (sents.length < 6) z *= 0.6; // short texts: pull towards the middle
  const p = 1 / (1 + Math.exp(-z));

  const evenness = cv < 0.35 ? "very even (more typical of AI)"
    : cv < 0.55 ? "fairly even (neutral)" : "varied (more typical of humans)";
  return { score: Math.round(5 + p * 80), source: "heuristic",
    detail: "Rough guess from the writing style. No AI detector was used.\n\n" +
      "What it looked at:\n" +
      `• Sentence lengths: ${evenness}\n` +
      `• Phrases AI tends to overuse: ${found.length ? found.slice(0, 4).map(f => "“" + f + "”").join(", ") : "none"}\n` +
      `• Long dashes (—): ${dashCount}\n\n` +
      "Easy to fool in both directions, and polished marketing copy often scores high.\n" +
      "For a better check, use an on-device model or add a remote detector in the options." };
}

/* ---------- analysers ---------- */
async function analyzeImage(url, tabId) {
  if (!/^(https?|data):/i.test(url))
    return { score: null, source: "none", unchecked: true,
      detail: "Not checked: the add-on cannot read images from this kind of address (" + url.slice(0, 20) + "…)." };
  if (/\.svg(\?|#|$)/i.test(url))
    return { score: null, source: "none", unchecked: true, detail: "Not checked: vector graphic." };
  // Local-only index URL -> content hash, so revisits skip download and analysis.
  const urlKey = "u:" + await sha256Hex(url);
  const known = await cacheGet(urlKey);
  if (known && known.h) {
    const hit = await cacheGet("i:" + await imageTag() + ":" + known.h);
    if (hit) return hit;
  }
  let dl;
  try { dl = await net(() => fetchBytes(url, MAX_IMAGE_BYTES)); }
  catch (e) { return { score: null, source: "error", transient: true, detail: "Download failed: " + e.message }; }
  return analyzeImageData(dl, url, tabId, urlKey);
}

/** Images the page holds under a blob: address: the content script reads the bytes and sends them.
 *  There is no web address, so a remote detector that needs one cannot check them. */
async function analyzeImageBytes(bytes, type, tabId) {
  // toString, not instanceof: the buffer may come from another realm.
  const isBuf = Object.prototype.toString.call(bytes) === "[object ArrayBuffer]";
  if (!isBuf && !ArrayBuffer.isView(bytes))
    return { score: null, source: "none", unchecked: true, detail: "Not checked: the page did not let the add-on read this image." };
  const u8 = isBuf ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (u8.length > MAX_IMAGE_BYTES)
    return { score: null, source: "none", unchecked: true, detail: "Not checked: image is larger than 8 MB." };
  return analyzeImageData({ bytes: u8, truncated: false, type: String(type || "") }, null, tabId, null);
}

async function analyzeImageData(dl, url, tabId, urlKey) {
  const hash = await fingerprint(dl.bytes);
  const key = "i:" + await imageTag() + ":" + hash;
  if (urlKey && !dl.truncated) await cachePut(urlKey, { h: hash });
  const hit = await cacheGet(key);
  if (hit) return hit;

  const r = await (async () => {
    const m = scanMetadata(dl.bytes);
    if (m.score != null) return m;
    const note = m.note ? "\n" + m.note : "";
    const blob = dl.truncated ? null : new Blob([dl.bytes], { type: dl.type || "image/jpeg" });
    const d = await imageDetector(blob, url, tabId, "the image");
    if (d) { d.detail += note; return d; }
    return { score: null, source: "none", unchecked: true,
      detail: "No AI label in the file — but most sites remove these labels.\nTurn on an image check in the options." + note };
  })();
  if (!dl.truncated) await cachePut("i:" + await imageTag() + ":" + hash, r);
  return r;
}

/** Picks the configured image detector. blob is null for very large files; url is null for video frames. */
async function imageDetector(blob, url, tabId, what) {
  const remote = remoteDetectorFor(settings.remoteDetectors, "image");
  if (remote) {
    const needs = remoteImageNeeds(remote);
    const sendable = /^https?:/i.test(url || "");
    if (needs.url && !sendable)
      return { score: null, source: "none", unchecked: true,
        detail: `Not checked: remote detector "${remote.name || remote.id}" needs a web address, and ${what} has none.` };
    if (needs.bytes && !blob)
      return { score: null, source: "none", unchecked: true, detail: "Not checked: image is larger than 8 MB." };
    const r = await runRemote(remote, { blob, imageUrl: sendable ? url : undefined }, tabId);
    if (!r.transient || !settings.localImageModel || !blob) return r;
    // Remote failed or out of budget: use the on-device model, but don't cache that under the remote tag.
    const local = await localImageScore(blob, what);
    if (local) { local.detail = r.detail.split("\n")[0] + " — used the on-device model instead.\n" + local.detail; local.transient = true; return local; }
    return r;
  }
  if (settings.localImageModel) {
    if (!blob) return { score: null, source: "none", unchecked: true, detail: "Not checked: image is larger than 8 MB." };
    return localImageScore(blob, what);
  }
  return null;
}

async function videoMeta(url) {
  try {
    const dl = await net(() => fetchBytes(url, VIDEO_HEAD_BYTES, { Range: "bytes=0-" + (VIDEO_HEAD_BYTES - 1) }));
    const m = scanMetadata(dl.bytes);
    if (m.score != null) return m;
    return { score: null, source: "none", detail: "No AI metadata in the first 2 MB of the video file." + (m.note ? "\n" + m.note : "") };
  } catch (e) {
    return { score: null, source: "none", unchecked: true, detail: "Could not read video file (" + e.message + ")." };
  }
}

/** A stable name for a video, so a checked video is not captured and classified again:
 *  its file address, or for streamed videos (blob: sources) the page address plus the duration. Null if there is none. */
async function videoFrameKey(video, tab) {
  if (!video) return null;
  let id = "";
  if (/^https?:/i.test(video.src || "")) id = video.src;
  else if (tab && /^https?:/i.test(tab.url || "") && Number.isFinite(video.duration) && video.duration > 0)
    id = tab.url + "#duration=" + Math.round(video.duration);
  if (!id) return null;
  return "f:" + await imageTag() + ":" + await sha256Hex(id);
}

async function analyzeVideoFrame(tab, rect, dpr, tabId) {
  if (!tab || !tab.active)
    return { score: null, source: "none", transient: true, detail: "Tab not visible — frame not captured." };
  const shot = await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const img = new Image();
  img.src = shot;
  await img.decode();
  const sx = Math.max(0, Math.round(rect.x * dpr)), sy = Math.max(0, Math.round(rect.y * dpr));
  const sw = Math.min(img.naturalWidth - sx, Math.round(rect.w * dpr));
  const sh = Math.min(img.naturalHeight - sy, Math.round(rect.h * dpr));
  if (sw < 32 || sh < 32) return { score: null, source: "none", transient: true, detail: "Video not visible enough to capture." };
  const c = document.createElement("canvas");
  c.width = sw; c.height = sh;
  c.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  const blob = await new Promise(res => c.toBlob(res, "image/jpeg", 0.92));
  const r = await imageDetector(blob, null, tabId, "a screenshot of the current video frame");
  if (!r) return { score: null, source: "none", unchecked: true,
    detail: "Not checked: no image detector is enabled (see options)." };
  if (r.score != null) r.detail = "Only the current video frame was checked.\n" + r.detail;
  return r;
}

async function analyzeText(text, tabId, route) {
  text = text.slice(0, 12000);
  const h = heuristic(text);
  const remote = remoteDetectorFor(settings.remoteDetectors, "text", route.lang);
  let remoteMiss = null;
  if (remote) {
    const r = await runRemote(remote, { text }, tabId);
    if (!r.transient) return r;
    remoteMiss = r;
    // Failed or out of budget: fall back to the on-device check, and don't cache that under the remote tag.
    h.transient = true;
    h.detail = r.detail.split("\n")[0] + " — using the fallback check.\n" + h.detail;
  }
  if (settings.localTextModel) {
    const r = await localTextScore(text, route);
    if (r) {
      if (h.transient && r.source !== "error") { r.detail = h.detail.split("\n")[0] + "\n" + r.detail; r.transient = true; }
      return r;
    }
  }
  if (!settings.textHeuristic)
    return remoteMiss || { score: null, source: "none", unchecked: true, detail: "Not checked: no text detector is set up (see options)." };
  return h;
}

async function cachedText(text, tabId) {
  const fp = await fingerprint(text.replace(/\s+/g, " ").trim());
  const route = await routeText(text);
  const hit = await cacheGet("t:" + await textTag(route) + ":" + fp);
  if (hit) return hit;
  const r = await analyzeText(text, tabId, route);
  // Tag again: the model may have been installed or updated during the analysis.
  await cachePut("t:" + await textTag(route) + ":" + fp, r);
  return r;
}

/* ---------- messaging ---------- */
browser.runtime.onMessage.addListener((msg, sender) => {
  const tab = sender.tab;
  const tabId = tab ? tab.id : -1;
  return ready.then(() => {
    switch (msg.type) {
      case "getSettings": return settings;
      case "analyzeImage": return once("img:" + msg.url, () => analyzeImage(msg.url, tabId));
      case "analyzeImageBytes": return once("imgb:" + msg.url, () => analyzeImageBytes(msg.bytes, msg.mime, tabId));
      case "analyzeText": return once("txt:" + msg.text, () => cachedText(msg.text, tabId));
      case "videoMeta": return once("vm:" + msg.url, async () => {
        const key = "v:" + await sha256Hex(msg.url);
        const hit = await cacheGet(key);
        if (hit) return hit;
        const r = await videoMeta(msg.url);
        await cachePut(key, r);
        return r;
      });
      case "cachedVideoFrame": return videoFrameKey(msg.video, tab).then(k => k ? cacheGet(k) : undefined).then(r => r || null);
      case "analyzeVideoFrame": return capture(async () => {
        const key = await videoFrameKey(msg.video, tab);
        const r = await analyzeVideoFrame(tab, msg.rect, msg.dpr, tabId);
        if (key) await cachePut(key, r);
        return r;
      }).catch(e => ({ score: null, source: "error", detail: "Frame capture failed: " + e.message }));
      case "clearCache": return storeReady.then(st => st && st.clear()).then(() => true);
      case "cacheStats": return storeReady.then(st => st ? st.stats() : null);
      case "modelStatus": return Object.fromEntries(modelKinds().map(k =>
        [k, { ...stateFor(k), label: modelSpec(k).label, repo: modelRepo(k), defaultRepo: k === "image" ? DEFAULT_IMAGE_REPO : "" }]));
      case "preloadModel": getModel(msg.kind).catch(() => {}); return true;
      case "checkModelUpdates": return checkModelUpdates();
      case "testRemote": return testRemote(msg.detector);
    }
  });
});
