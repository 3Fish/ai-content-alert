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

const UNSIGNED = "This label is not signed: anyone can add or remove it.";
/** Unsigned labels: the IPTC digital source type (XMP) and AI tool names anywhere in the file. Claims, so at most 90 %. */
function scanMetadata(bytes) {
  const s = new TextDecoder("latin1").decode(bytes);
  if (/compositeWithTrainedAlgorithmicMedia/.test(s))
    return { score: 80, source: "meta", detail: "The file's metadata says: edited with AI.\n" + UNSIGNED };
  if (/trainedAlgorithmicMedia/.test(s))
    return { score: 90, source: "meta", detail: "The file's metadata says: generated by AI.\n" + UNSIGNED };
  for (const [re, name] of GENERATOR_SIGNS) {
    if (re.test(s))
      return { score: 90, source: "meta", detail: `The file names an AI tool: ${name}.\n` + UNSIGNED };
  }
  return { score: null };
}

/* Content Credentials (C2PA, verified by c2pa.js). Scores: [verified, claim].
 * Verified = intact signature and assertions, signer on the C2PA Trust List, and the picture unchanged since signing.
 * Claim = intact, but the signer is unknown or the binding to this file could not be checked.
 * Broken credentials (changed, or copied from another file) give no score; the label in them is ignored. */
const C2PA_SCORES = { generated: [99, 90], edited: [90, 80] };
const META_TAG = "c2"; // in cache keys: results from before the signature check are not reused

const signerName = s => (s && [s.O, s.CN].filter(Boolean).join(", ")) || "an unnamed signer";
function c2paFailure(v) {
  if (v.signatureValid === false) return "the signature does not match";
  if (!v.assertionsValid) return "parts of them were changed after signing";
  if (v.binding && v.binding.ok === false) return v.binding.why;
  return (v.problems || [])[0] || "unknown problem";
}
/** Copy of the file without the manifest store, for the unsigned-label search. */
function withoutRanges(bytes, ranges) {
  if (!ranges || !ranges.length) return bytes;
  const out = new Uint8Array(bytes);
  for (const [a, b] of ranges) out.fill(0, a, Math.min(b, out.length));
  return out;
}

/**
 * Badge result from a file's metadata: verified Content Credentials first, then unsigned labels.
 * opts.truncated: only the start of the file was read; opts.store: bytes are a bare manifest store (video, Link header).
 * Returns a result with a score, or { score: null, note }.
 */
async function metadataResult(bytes, opts = {}) {
  let v = null;
  if (opts.unreadable) v = { error: opts.unreadable };
  else try { v = await C2PA.verify(bytes, opts.store ? { store: bytes } : { truncated: !!opts.truncated }); }
  catch (e) { v = { error: e.message }; }
  let note = "";
  if (v && !v.error) {
    const who = signerName(v.signer);
    if (v.label && v.intact && v.binding.ok !== false) {
      const verified = !!v.trustedBy && v.binding.ok === true;
      const what = v.label === "generated" ? "generated by AI"
        : v.labelFrom === "ingredient" ? "made from an image generated by AI" : "edited with AI";
      let detail = `The file's Content Credentials (C2PA) say: ${what}.\n`;
      if (verified) detail += `Verified: signed by ${who}, with a certificate from ${v.trustedBy} on the C2PA Trust List, ` +
        "and the picture has not changed since it was signed.";
      else {
        const why = [];
        if (!v.trustedBy) why.push("the signer is not on the C2PA Trust List (anyone can create a certificate with any name)");
        if (v.binding.ok !== true) why.push(`it was not checked that they belong to this file (${v.binding.why})`);
        detail += `Signed by ${who}. The signature is valid, but ${why.join(", and ")}. Treat the label as the signer's claim.`;
      }
      return { score: C2PA_SCORES[v.label][verified ? 0 : 1], source: "meta", detail: detail + "\nNot checked: time-stamps and revocation." };
    }
    if (v.label) note = `The file's Content Credentials say it was made with AI, but they fail the check (${c2paFailure(v)}). ` +
      "They were changed or come from another file, so that label is ignored.";
    else if (v.intact) note = `Has Content Credentials (signed by ${who}) without an AI label.`;
    else note = `Has Content Credentials that fail the check (${c2paFailure(v)}).`;
  } else if (v && v.error) note = `Has Content Credentials that could not be read (${v.error}).`;
  // Unsigned labels. Readable credentials are blanked out first, so a label in broken credentials is not found again.
  const plain = scanMetadata(v && !v.error && !opts.store ? withoutRanges(bytes, v.ranges) : (v && !v.error ? new Uint8Array(0) : bytes));
  if (plain.score != null) {
    if (v && v.error) plain.detail = plain.detail.replace(UNSIGNED, `It sits in Content Credentials that could not be read (${v.error}), so it could not be verified.`);
    return note && !(v && v.error) ? { ...plain, detail: plain.detail + "\n" + note } : plain;
  }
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
    const hit = await cacheGet("i:" + await imageTag() + "-" + META_TAG + ":" + known.h);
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
  const key = "i:" + await imageTag() + "-" + META_TAG + ":" + hash;
  if (urlKey && !dl.truncated) await cachePut(urlKey, { h: hash });
  const hit = await cacheGet(key);
  if (hit) return hit;

  const r = await (async () => {
    const m = await metadataResult(dl.bytes, { truncated: dl.truncated });
    if (m.score != null) return m;
    const note = m.note ? "\n" + m.note : "";
    const blob = dl.truncated ? null : new Blob([dl.bytes], { type: dl.type || "image/jpeg" });
    const d = await imageDetector(blob, url, tabId, "the image");
    if (d) { d.detail += note; return d; }
    return { score: null, source: "none", unchecked: true,
      detail: "No AI label in the file — but most sites remove these labels.\nTurn on an image check in the options." + note };
  })();
  if (!dl.truncated) await cachePut(key, r);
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

/* ---------- video files: Content Credentials (C2PA) where the specification puts them ----------
 * C2PA 2.2, A.5 (BMFF: MP4, MOV, M4V, fragmented MP4): the manifest store is in a top-level 'uuid' box with
 * extended type d8fec3d6-1b0e-483c-9297-5828877ec481, after 'ftyp' and before the first 'moov' and 'mdat';
 * an update manifest is the last box of the file; fragmented files repeat the box in each initialisation segment.
 * 15.5.3.2: a server can point to the manifest with an HTTP Link header (rel=c2pa-manifest).
 * WebM/Matroska and Ogg have no C2PA embedding in the specification. XMP (IPTC digital source type) in MP4 sits in
 * the top-level 'uuid' box be7acfcb-97a9-42e8-9c71-999491e3afac. Signatures are not verified. */
const C2PA_BOX = "d8fec3d61b0e483c92975828877ec481";
const XMP_BOX = "be7acfcb97a942e89c71999491e3afac";
const MAX_META_BOX = 4 * 1024 * 1024;
const MAX_TOP_BOXES = 64;

const bytesHex = (u8, a, b) => Array.from(u8.subarray(a, b), x => x.toString(16).padStart(2, "0")).join("");
const fourcc = (u8, a) => String.fromCharCode(u8[a], u8[a + 1], u8[a + 2], u8[a + 3]);

/** Bytes [start, start+len) of a file: { bytes, total, ranged, link }, or null if the server cannot start there. */
async function readPart(url, start, len) {
  const r = await fetch(url, { credentials: "include", headers: { Range: `bytes=${start}-${start + len - 1}` } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const ranged = r.status === 206;
  if (!ranged && start > 0) { try { await r.body.cancel(); } catch (e) {} return null; }
  const reader = r.body.getReader();
  const chunks = []; let got = 0;
  while (got < len) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
  }
  if (got >= len) try { await reader.cancel(); } catch (e) {}
  const bytes = new Uint8Array(Math.min(got, len));
  let off = 0;
  for (const c of chunks) { const n = Math.min(c.length, bytes.length - off); bytes.set(c.subarray(0, n), off); off += n; if (off >= bytes.length) break; }
  const cr = /\/(\d+)\s*$/.exec(r.headers.get("content-range") || "");
  const total = cr ? Number(cr[1]) : (!ranged && r.headers.get("content-length") ? Number(r.headers.get("content-length")) : null);
  return { bytes, total, ranged, link: r.headers.get("link") || "" };
}

/** Walks the top-level boxes of an MP4/MOV file and returns its C2PA and XMP boxes.
 *  { format: "bmff" | "other", boxes: [{ kind, purpose, bytes }], complete, problem } */
async function bmffMetaBoxes(url, first) {
  const head = first.bytes;
  if (head.length < 8 || fourcc(head, 4) !== "ftyp") return { format: "other", boxes: [] };
  const boxes = [];
  let off = 0, complete = false, problem = "";
  const at = async (pos, len) => {
    if (pos + len <= head.length) return head.subarray(pos, pos + len);
    if (!first.ranged) { // server sends whole files only: read from the start again, if not too far in
      if (pos + len > MAX_META_BOX + 64 * 1024) return null;
      const p = await readPart(url, 0, pos + len);
      return p && p.bytes.length > pos ? p.bytes.subarray(pos) : null;
    }
    const p = await readPart(url, pos, len);
    return p && p.bytes.length >= Math.min(len, 8) ? p.bytes : null;
  };
  for (let n = 0; n < MAX_TOP_BOXES; n++) {
    if (first.total != null && off >= first.total) { complete = true; break; }
    const h = await at(off, 40);
    if (!h || h.length < 8) { if (first.total == null && h && h.length === 0) complete = true; break; }
    let size = new DataView(h.buffer, h.byteOffset, h.length).getUint32(0);
    const type = fourcc(h, 4);
    let hdr = 8;
    if (size === 1) {
      if (h.length < 16) break;
      size = Number(new DataView(h.buffer, h.byteOffset, h.length).getBigUint64(8)); hdr = 16;
    } else if (size === 0) {
      size = first.total != null ? first.total - off : Infinity; // runs to the end of the file
    }
    if (size < hdr) { problem = "damaged box structure"; break; }
    if (type === "uuid" && h.length >= hdr + 16) {
      const ext = bytesHex(h, hdr, hdr + 16);
      const kind = ext === C2PA_BOX ? "c2pa" : ext === XMP_BOX ? "xmp" : "";
      if (kind) {
        if (size > MAX_META_BOX) problem = "a metadata box is larger than 4 MB and was skipped";
        else {
          const box = await at(off, size);
          if (box && box.length === size) {
            let purpose = "";
            if (kind === "c2pa") { // FullBox: version + flags, then the null-terminated box_purpose
              let i = hdr + 16 + 4;
              while (i < box.length && box[i] !== 0 && purpose.length < 16) purpose += String.fromCharCode(box[i++]);
            }
            boxes.push({ kind, purpose, bytes: box });
          } else problem = "a metadata box could not be read";
        }
      }
    }
    if (type === "moof") { complete = true; break; } // fragmented: the manifest is in the initialisation segment
    if (!Number.isFinite(size)) { complete = true; break; }
    off += size;
  }
  return { format: "bmff", boxes, complete, problem };
}

/** The manifest store inside a C2PA 'uuid' box (whole box with its header), or null. */
function c2paStoreOfBox(box) {
  const hdr = box.length >= 16 && new DataView(box.buffer, box.byteOffset, box.length).getUint32(0) === 1 ? 16 : 8;
  const r = C2PA.storeFromC2paBox(box.subarray(hdr + 16));
  return r ? r.store : null;
}

async function videoMeta(url) {
  try {
    const first = await net(() => readPart(url, 0, 64 * 1024));
    // 15.5.3.2: a Link header can point to the manifest store, e.g. for streamed files.
    const link = /<([^>]+)>\s*;[^,]*rel="?c2pa-manifest"?/i.exec(first.link);
    if (link) {
      try {
        const m = await net(() => fetchBytes(new URL(link[1], url).href, MAX_META_BOX));
        const r = await metadataResult(m.bytes, { store: true });
        if (r.score != null) return { ...r, detail: r.detail + "\nRead from Content Credentials linked by the server." };
      } catch (e) { /* fall back to the file itself */ }
    }
    const res = await bmffMetaBoxes(url, first);
    if (res.format !== "bmff")
      return { score: null, source: "none",
        detail: "Video file is not MP4/MOV: Content Credentials (C2PA) define no place for labels in WebM or Ogg." };
    // Content Credentials, latest (update manifest at the end) first. The binding to the video data (BMFF hash)
    // is not checked, as that needs the whole file: a valid label is reported as the signer's claim.
    for (const box of res.boxes.filter(x => x.kind === "c2pa").reverse()) {
      const store = c2paStoreOfBox(box.bytes);
      const r = await metadataResult(store || box.bytes, store ? { store: true } : { unreadable: "no manifest store in the box" });
      if (r.score != null) return { ...r, detail: r.detail + "\nRead from the video file's Content Credentials." };
    }
    for (const box of res.boxes.filter(x => x.kind === "xmp")) {
      const r = scanMetadata(box.bytes);
      if (r.score != null) return { ...r, detail: r.detail + "\nRead from the video file's XMP metadata." };
    }
    if (res.boxes.some(x => x.kind === "c2pa"))
      return { score: null, source: "none", detail: "The video file has Content Credentials (C2PA), but they do not say it was made with AI." +
        (res.complete ? "" : "\nA later update at the end of the file could not be checked.") };
    if (res.problem) return { score: null, source: "none", detail: "Video file: Content Credentials not fully checked (" + res.problem + ")." };
    if (!res.complete)
      return { score: null, source: "none", detail: "Video file: no Content Credentials at the start; the end of the file could not be checked." };
    return { score: null, source: "none", detail: "No Content Credentials (C2PA) in the video file." };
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
        const key = "v:c2pa2:" + await sha256Hex(msg.url); // c2pa2: signatures verified (c2pa.js)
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

/* ---------- right-click checks ---------- */
// The page's content script reads the selection itself (with its paragraph breaks) and shows the result in a card.
const CHECK_MENU = { "aiscan-check-text": "text", "aiscan-check-image": "image" };
if (browser.menus) {
  browser.menus.removeAll().then(() => {
    browser.menus.create({ id: "aiscan-check-text", title: "Check selected text for AI", contexts: ["selection"] });
    browser.menus.create({ id: "aiscan-check-image", title: "Check this image for AI", contexts: ["image"] });
  });
  browser.menus.onClicked.addListener((info, tab) => {
    const what = CHECK_MENU[info.menuItemId];
    if (!what || !tab) return;
    const msg = what === "text"
      ? { type: "manualCheck", what, text: info.selectionText || "" }
      : { type: "manualCheck", what, url: info.srcUrl || "", targetElementId: info.targetElementId };
    // No content script on this page (about: pages, the add-on store, PDFs): nothing to show the result in.
    return browser.tabs.sendMessage(tab.id, msg, { frameId: info.frameId || 0 }).catch(() => {});
  });
}
