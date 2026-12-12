/* AI Content Badges — remote detectors you configure yourself.
 * Loaded by the background script (requests) and the options page (validation, presets).
 *
 * A remote detector is a plain HTTP request description, in the style of REST
 * integrations such as Home Assistant's RESTful sensor: URL, method, headers,
 * a body template with placeholders, and a path into the JSON answer.
 * Two answer shapes are understood:
 *   "number": one value at a path, e.g. {"ai_probability": 0.93} or {"result": {"score": 93}}
 *   "labels": a label/score list as returned by Hugging Face-style classifiers,
 *             e.g. [{"label": "AI", "score": 0.93}, {"label": "Human", "score": 0.07}]
 *             (also [[…]], {"labels": [...], "scores": [...]} and {"AI": 0.93, "Human": 0.07}).
 */
"use strict";

const REMOTE_PLACEHOLDERS = ["text", "image", "image_base64", "image_data_url", "image_url", "mime"];

const REMOTE_BLANK = {
  id: "", name: "", enabled: true,
  media: "text",            // "text" | "image" (images and video frames)
  languages: ["*"],         // text only: language codes or "*"
  url: "", method: "POST",  // POST | PUT | GET
  headers: "",              // one "Name: value" per line
  bodyType: "json",         // json | form | multipart | raw
  body: '{"text": "{{text}}"}',
  responseFormat: "number", // number | labels
  scorePath: "",            // dot path, e.g. result.ai_probability or [0].score; empty = whole answer
  labels: "",               // labels format: label(s) to read, comma separated
  scoreScale: 1,            // the value that means 100 % (1 or 100)
  scoreMeans: "ai",         // "ai" | "human": what the value (or the labels) stand for
  flagAt: 0,                // below this % the badge says "AI ?" (0 = always show the %)
  timeoutSec: 30
};

/** Starting points for common request shapes. None of them names or needs a commercial service. */
const REMOTE_PRESETS = [
  { key: "json-number", title: "Text → JSON answer with a probability",
    set: { media: "text", method: "POST", bodyType: "json", body: '{"text": "{{text}}"}',
      responseFormat: "number", scorePath: "ai_probability", labels: "", scoreScale: 1, scoreMeans: "ai",
      urlHint: "https://my-server.example/detect" } },
  { key: "hf-text", title: "Text → Hugging Face-style label list (TEI, transformers pipeline server, Inference API)",
    set: { media: "text", method: "POST", bodyType: "json", body: '{"inputs": "{{text}}"}',
      responseFormat: "labels", scorePath: "", labels: "LABEL_1", scoreScale: 1, scoreMeans: "ai",
      urlHint: "http://localhost:8080/predict" } },
  { key: "hf-image-raw", title: "Image → raw upload, Hugging Face-style label list",
    set: { media: "image", method: "POST", bodyType: "raw", body: "",
      responseFormat: "labels", scorePath: "", labels: "artificial", scoreScale: 1, scoreMeans: "ai",
      urlHint: "http://localhost:8080/predict" } },
  { key: "image-multipart", title: "Image → multipart file upload, JSON probability",
    set: { media: "image", method: "POST", bodyType: "multipart", body: "file={{image}}",
      responseFormat: "number", scorePath: "ai_probability", labels: "", scoreScale: 1, scoreMeans: "ai",
      urlHint: "https://my-server.example/detect-image" } },
  { key: "image-json-b64", title: "Image → JSON with base64 data",
    set: { media: "image", method: "POST", bodyType: "json", body: '{"image": "{{image_base64}}"}',
      responseFormat: "number", scorePath: "ai_probability", labels: "", scoreScale: 1, scoreMeans: "ai",
      urlHint: "https://my-server.example/detect-image" } }
];

/* ---------- small helpers ---------- */
function remoteUses(d, name) {
  const all = (d.url || "") + "\n" + (d.body || "");
  return all.includes("{{" + name + "}}");
}
/** What an image detector needs: the bytes, the address, or either. */
function remoteImageNeeds(d) {
  const bytes = d.bodyType === "raw" || ["image", "image_base64", "image_data_url"].some(p => remoteUses(d, p));
  return { bytes, url: remoteUses(d, "image_url") };
}

function parseHeaderLines(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const at = line.indexOf(":");
    if (at <= 0) throw new Error(`header line "${line.trim().slice(0, 30)}" needs the form Name: value`);
    const name = line.slice(0, at).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error(`"${name}" is not a valid header name`);
    out.push([name, line.slice(at + 1).trim()]);
  }
  return out;
}
function parseFieldLines(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const at = line.indexOf("=");
    if (at <= 0) throw new Error(`body line "${line.trim().slice(0, 30)}" needs the form name=value`);
    out.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  return out;
}

/** Reads a value from a JSON answer. Accepts a.b[0].c, [0].score, $.a.b and "" (whole answer). */
function remoteGetPath(obj, path) {
  const p = String(path || "").trim().replace(/^\$\.?/, "");
  if (!p) return obj;
  let cur = obj;
  const re = /([^.[\]]+)|\[(\d+)\]|\["([^"]*)"\]/g;
  let m, any = false;
  while ((m = re.exec(p))) {
    any = true;
    if (cur == null || typeof cur !== "object") return undefined;
    const k = m[1] !== undefined ? m[1] : m[2] !== undefined ? Number(m[2]) : m[3];
    cur = cur[k];
  }
  return any ? cur : undefined;
}

/** Turns a label answer into [{label, score}]. */
function remoteLabelList(v) {
  while (Array.isArray(v) && v.length && Array.isArray(v[0])) v = v[0];
  if (Array.isArray(v)) {
    return v.filter(x => x && typeof x === "object" && "label" in x)
      .map(x => ({ label: String(x.label), score: Number(x.score) }));
  }
  if (v && typeof v === "object") {
    if (Array.isArray(v.labels) && Array.isArray(v.scores))
      return v.labels.map((l, i) => ({ label: String(l), score: Number(v.scores[i]) }));
    if (Array.isArray(v.predictions)) return remoteLabelList(v.predictions);
    const entries = Object.entries(v).filter(([, s]) => typeof s === "number");
    if (entries.length) return entries.map(([label, score]) => ({ label, score }));
  }
  return [];
}

/** Probability of "AI" (0..1) from a parsed JSON answer, plus a short readable summary. */
function remoteExtract(d, json) {
  const v = remoteGetPath(json, d.scorePath);
  const scale = Number(d.scoreScale) > 0 ? Number(d.scoreScale) : 1;
  let p, summary;
  if (d.responseFormat === "labels") {
    const list = remoteLabelList(v);
    if (!list.length) throw new Error(`no label/score list found${d.scorePath ? ` at "${d.scorePath}"` : ""}`);
    const wanted = String(d.labels || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
    const hits = list.filter(x => wanted.includes(x.label.toLowerCase()));
    if (!hits.length) throw new Error(`label ${wanted.map(w => `"${w}"`).join(" / ")} not in the answer (found: ${list.map(x => x.label).slice(0, 8).join(", ")})`);
    p = hits.reduce((a, x) => a + x.score, 0) / scale;
    summary = list.slice(0, 6).map(x => `${x.label} ${Number.isFinite(x.score) ? Math.round(x.score / scale * 100) + "%" : "?"}`).join(", ");
  } else {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    if (typeof n !== "number" || !Number.isFinite(n))
      throw new Error(`no number at "${d.scorePath || "(whole answer)"}"` + (v !== undefined ? ` (found ${JSON.stringify(v).slice(0, 60)})` : ""));
    p = n / scale;
    summary = `${d.scorePath || "value"} = ${n}`;
  }
  if (!Number.isFinite(p)) throw new Error("the score is not a number");
  if (p < -0.001 || p > 1.001) throw new Error(`score ${Math.round(p * 100)}% is outside 0–100 % — check "value for 100 %"`);
  p = Math.min(1, Math.max(0, p));
  if (d.scoreMeans === "human") p = 1 - p;
  return { p, summary };
}

/* ---------- request building ---------- */
function jsonFill(template, vals) {
  // "{{x}}" (in quotes) and a bare {{x}} both become a JSON string literal.
  return template.replace(/"\{\{(\w+)\}\}"|\{\{(\w+)\}\}/g, (all, a, b) => {
    const k = a || b;
    return k in vals ? JSON.stringify(vals[k]) : all;
  });
}
function plainFill(template, vals, enc) {
  return template.replace(/\{\{(\w+)\}\}/g, (all, k) => (k in vals ? (enc ? enc(vals[k]) : vals[k]) : all));
}

function blobToBase64(blob) {
  return blob.arrayBuffer().then(buf => {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  });
}

/** input: { text } or { blob, imageUrl }. Returns fetch arguments. */
async function remoteBuildRequest(d, input) {
  const vals = {};
  if (d.media === "text") vals.text = input.text || "";
  else {
    const mime = (input.blob && input.blob.type) || "image/jpeg";
    vals.mime = mime;
    if (input.imageUrl) vals.image_url = input.imageUrl;
    if (input.blob && (remoteUses(d, "image_base64") || remoteUses(d, "image_data_url"))) {
      vals.image_base64 = await blobToBase64(input.blob);
      vals.image_data_url = "data:" + mime + ";base64," + vals.image_base64;
    }
  }
  const url = plainFill(d.url, vals, encodeURIComponent);
  const headers = new Headers();
  for (const [k, v] of parseHeaderLines(d.headers)) headers.append(k, v);
  const init = { method: d.method || "POST", headers, credentials: "omit", redirect: "follow" };
  if (init.method !== "GET") {
    if (d.bodyType === "raw") {
      init.body = d.media === "text" ? vals.text : input.blob;
      if (!headers.has("Content-Type")) headers.set("Content-Type", d.media === "text" ? "text/plain; charset=utf-8" : vals.mime);
    } else if (d.bodyType === "form") {
      const fd = new URLSearchParams();
      for (const [k, v] of parseFieldLines(d.body)) fd.append(k, plainFill(v, vals));
      init.body = fd;
    } else if (d.bodyType === "multipart") {
      const fd = new FormData();
      for (const [k, v] of parseFieldLines(d.body)) {
        if (v === "{{image}}") {
          if (!input.blob) throw new Error("no image data to upload");
          fd.append(k, input.blob, "image." + ((input.blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg")));
        } else fd.append(k, plainFill(v, vals));
      }
      init.body = fd; // the browser sets the multipart boundary itself
    } else {
      init.body = jsonFill(d.body || "", vals);
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    }
  }
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  return { url, init };
}

/** Sends one request and returns { p, summary, status, raw }. Throws with a readable message. */
async function remoteCall(d, input, fetchFn) {
  const { url, init } = await remoteBuildRequest(d, input);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(1, Number(d.timeoutSec) || 30) * 1000);
  let r, raw;
  try {
    r = await (fetchFn || fetch)(url, Object.assign(init, { signal: ctl.signal }));
    raw = await r.text();
  } catch (e) {
    throw new Error(e.name === "AbortError" ? `no answer within ${d.timeoutSec || 30} s` : e.message);
  } finally { clearTimeout(timer); }
  let json;
  try { json = JSON.parse(raw); } catch (e) { json = undefined; }
  if (!r.ok) {
    const msg = json && (json.error && (json.error.message || json.error) || json.detail || json.message);
    throw Object.assign(new Error(`HTTP ${r.status}${msg ? ": " + String(typeof msg === "string" ? msg : JSON.stringify(msg)).slice(0, 160) : ""}`), { raw });
  }
  if (json === undefined) throw Object.assign(new Error("the answer is not JSON"), { raw });
  try { return Object.assign(remoteExtract(d, json), { status: r.status, raw }); }
  catch (e) { throw Object.assign(e, { raw }); }
}

/** Badge result for one call. Same shape as every other result. */
function remoteResult(d, out) {
  const score = Math.round(out.p * 100);
  let host = "";
  try { host = new URL(d.url.replace(/\{\{\w+\}\}/g, "x")).host; } catch (e) { /* shown without host */ }
  const who = `"${d.name || d.id}"${host ? " (" + host + ")" : ""}`;
  const answer = `Answer: ${out.summary}`.slice(0, 400);
  if (d.flagAt > 0 && score < d.flagAt) {
    return { score: null, source: "api", rawScore: score,
      detail: `Remote detector ${who}: ${score}% — below the ${d.flagAt}% set for showing a result.\n${answer}\n` +
        "A low score does not mean a person made it." };
  }
  return { score, source: "api",
    detail: `Remote detector ${who}, configured by you. Its quality is whatever that service delivers; no detector is proof.\n${answer}` };
}

/** Firefox data collection permissions a detector needs before real page content may be sent:
 *  always "websiteContent" (text, image or frame); "browsingActivity" too when it sends an image's web address. */
function remoteConsentNeeded(d) {
  const out = ["websiteContent"];
  if (remoteUses(d, "image_url")) out.push("browsingActivity");
  return out;
}
/** Union of what all enabled detectors in a list need. */
function remoteConsentNeededAll(list) {
  const set = new Set();
  for (const d of list || []) if (d.enabled) remoteConsentNeeded(d).forEach(x => set.add(x));
  return [...set];
}

/** Cache tag: changes whenever anything that affects the score changes. Headers are left out (secrets). */
const remoteTagMemo = new Map();
async function remoteTag(d) {
  const sig = JSON.stringify([d.media, d.url, d.method, d.bodyType, d.body, d.responseFormat, d.scorePath,
    d.labels, Number(d.scoreScale), d.scoreMeans, Number(d.flagAt)]);
  if (!remoteTagMemo.has(sig)) {
    const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sig));
    remoteTagMemo.set(sig, "r-" + [...new Uint8Array(h)].slice(0, 6).map(b => b.toString(16).padStart(2, "0")).join(""));
  }
  return remoteTagMemo.get(sig);
}

/** The detector for a text in language lang, or for an image: the first enabled match in list order. */
function remoteDetectorFor(list, media, lang) {
  return (list || []).find(d => d.enabled && d.media === media && d.url &&
    (media !== "text" || (d.languages || ["*"]).some(l => l === "*" || l === lang || (lang && lang.split("-")[0] === l)))) || null;
}

/** Checks one entry; throws with a readable message. Returns the cleaned entry. */
function validateRemoteDetector(raw, i) {
  const d = Object.assign({}, REMOTE_BLANK, raw);
  const label = d.name || `remote detector ${i + 1}`;
  const fail = m => { throw new Error(`${label}: ${m}`); };
  if (!/^[a-z0-9][a-z0-9-]{0,14}$/.test(d.id)) fail("ID must be 1–15 characters a-z, 0-9, -");
  if (!["text", "image"].includes(d.media)) fail("content type must be text or image");
  if (!["GET", "POST", "PUT"].includes(d.method)) fail("method must be GET, POST or PUT");
  if (!["json", "form", "multipart", "raw"].includes(d.bodyType)) fail("unknown body type");
  if (!["number", "labels"].includes(d.responseFormat)) fail("unknown answer format");
  let u;
  try { u = new URL(d.url.replace(/\{\{\w+\}\}/g, "x")); } catch (e) { fail("URL is not valid"); }
  if (!/^https?:$/.test(u.protocol)) fail("URL must start with http:// or https://");
  // Plain http would send page content unencrypted across the internet: only for this computer or the local network.
  if (u.protocol === "http:" && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[\w-]+|[\w.-]+\.(local|lan|home\.arpa|internal))$/.test(u.hostname))
    fail("use https:// (plain http is only accepted for localhost and the local network)");
  try { parseHeaderLines(d.headers); } catch (e) { fail(e.message); }
  const unknown = ((d.url + " " + d.body).match(/\{\{(\w+)\}\}/g) || []).map(x => x.slice(2, -2)).filter(x => !REMOTE_PLACEHOLDERS.includes(x));
  if (unknown.length) fail(`unknown placeholder {{${unknown[0]}}} (known: ${REMOTE_PLACEHOLDERS.map(p => "{{" + p + "}}").join(", ")})`);
  if (d.media === "text") {
    if (d.languages.some(l => l !== "*" && !/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(l))) fail('language codes look like "en", "de" or "*"');
    if (!d.languages.length) fail("add at least one language code (or *)");
    if (["image", "image_base64", "image_data_url", "image_url"].some(p => remoteUses(d, p))) fail("image placeholders only work for image detectors");
    if (d.bodyType !== "raw" && !remoteUses(d, "text")) fail("the URL or body must contain {{text}}");
  } else {
    if (remoteUses(d, "text")) fail("{{text}} only works for text detectors");
    const n = remoteImageNeeds(d);
    if (!n.bytes && !n.url) fail("the URL or body must contain an image placeholder ({{image}}, {{image_base64}}, {{image_data_url}} or {{image_url}}), or use body type raw");
    if (remoteUses(d, "image") && d.bodyType !== "multipart") fail("{{image}} (a file upload) only works with body type multipart");
  }
  if (d.method === "GET" && d.bodyType === "raw") fail("GET requests have no body: put the placeholder in the URL");
  if (d.method !== "GET") {
    if (d.bodyType === "json") {
      const sample = jsonFill(d.body, { text: "x", image_base64: "x", image_data_url: "x", image_url: "x", mime: "x" });
      try { JSON.parse(sample); } catch (e) { fail("the JSON body is not valid JSON (" + e.message + ")"); }
    } else if (d.bodyType === "form" || d.bodyType === "multipart") {
      try { parseFieldLines(d.body); } catch (e) { fail(e.message); }
    }
  }
  if (d.responseFormat === "labels" && !String(d.labels).trim()) fail("name the label(s) to read, e.g. AI or LABEL_1");
  if (!(Number(d.scoreScale) > 0)) fail('"value for 100 %" must be more than 0');
  if (!["ai", "human"].includes(d.scoreMeans)) fail("the value must mean AI or human");
  if (!(d.flagAt >= 0 && d.flagAt <= 100)) fail('"show % from" must be 0–100');
  if (!(d.timeoutSec >= 1 && d.timeoutSec <= 300)) fail("timeout must be 1–300 s");
  d.scoreScale = Number(d.scoreScale);
  return d;
}

if (typeof module !== "undefined") module.exports = {
  REMOTE_BLANK, REMOTE_PRESETS, REMOTE_PLACEHOLDERS, remoteGetPath, remoteLabelList, remoteExtract,
  remoteBuildRequest, remoteCall, remoteResult, remoteTag, remoteDetectorFor, validateRemoteDetector, remoteImageNeeds,
  remoteConsentNeeded, remoteConsentNeededAll,
  jsonFill, parseHeaderLines
};
