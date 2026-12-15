"use strict";
const FIELDS = Object.keys(AISCAN_DEFAULTS).filter(k => !["enabled", "disabledHosts", "textModels", "remoteDetectors"].includes(k));

/* ---------- text model list ---------- */
const TM_KEYS = ["id", "name", "languages", "repo", "enabled", "modelFile", "tokenizerFile", "tokenizerConfigFile",
  "calibrationFile", "humanClass", "flagAt", "maxTokens", "joinLines"];
const TM_BLANK = { id: "", name: "", languages: [], repo: "", enabled: true, modelFile: "onnx/model_quantized.onnx",
  tokenizerFile: "tokenizer.json", tokenizerConfigFile: "tokenizer_config.json", calibrationFile: "",
  humanClass: 0, flagAt: 80, maxTokens: 512, joinLines: false };

function renderTextModels(list) {
  const box = document.getElementById("textModels");
  box.textContent = "";
  for (const m of list) addTextModelCard(m);
}
function addTextModelCard(m) {
  const card = document.getElementById("textModelTpl").content.firstElementChild.cloneNode(true);
  m = Object.assign({}, TM_BLANK, m);
  for (const k of TM_KEYS) {
    const el = card.querySelector(".f-" + k);
    if (k === "enabled" || k === "joinLines") el.checked = !!m[k];
    else if (k === "languages") el.value = m.languages.join(", ");
    else el.value = m[k];
  }
  card.dataset.id = m.id;
  card.querySelector(".rm").onclick = () => card.remove();
  card.querySelector(".dl").onclick = async () => {
    const saved = (await browser.storage.local.get({ textModels: [] })).textModels.some(x => x.id === card.dataset.id);
    if (!saved) { card.querySelector(".st").textContent = "Save first, then download."; return; }
    browser.runtime.sendMessage({ type: "preloadModel", kind: "text:" + card.dataset.id }).then(showModelStatus);
  };
  document.getElementById("textModels").append(card);
  return card;
}
function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 15); }

/** Reads and validates the cards. Throws with a readable message on bad input. */
function collectTextModels() {
  const out = [], ids = new Set();
  document.querySelectorAll("#textModels .tm").forEach((card, i) => {
    const v = k => card.querySelector(".f-" + k);
    const m = {};
    for (const k of TM_KEYS) {
      if (k === "enabled" || k === "joinLines") m[k] = v(k).checked;
      else if (k === "languages") m[k] = v(k).value.split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
      else if (["humanClass", "flagAt", "maxTokens"].includes(k)) m[k] = Number(v(k).value);
      else m[k] = v(k).value.trim();
    }
    const label = m.name || `model ${i + 1}`;
    if (!m.id) m.id = slug((m.languages[0] || "x") + "-" + (m.name || "model" + (i + 1)));
    if (!/^[a-z0-9][a-z0-9-]{0,14}$/.test(m.id)) throw new Error(`${label}: ID must be 1–15 characters a-z, 0-9, -`);
    if (ids.has(m.id)) throw new Error(`${label}: ID "${m.id}" is used twice`);
    ids.add(m.id);
    if (!m.languages.length) throw new Error(`${label}: add at least one language code (or *)`);
    if (m.languages.some(l => l !== "*" && !/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(l))) throw new Error(`${label}: language codes look like "en", "de" or "pt-br"`);
    if (m.repo && !/^[\w.-]+\/[\w.-]+(@[\w./-]+)?$/.test(m.repo)) throw new Error(`${label}: repo must look like owner/name or owner/name@branch`);
    if (!m.modelFile || !m.tokenizerFile || !m.tokenizerConfigFile) throw new Error(`${label}: model, tokenizer and tokenizer config file are needed`);
    if (!(m.flagAt >= 1 && m.flagAt <= 100)) throw new Error(`${label}: "Flag at" must be 1–100`);
    if (!(Number.isInteger(m.humanClass) && m.humanClass >= 0)) throw new Error(`${label}: "Human" class index must be 0 or more`);
    if (!(m.maxTokens >= 16)) throw new Error(`${label}: max tokens must be at least 16`);
    card.dataset.id = m.id;
    v("id").value = m.id;
    out.push(m);
  });
  return out;
}
document.getElementById("addTextModel").onclick = () => addTextModelCard({}).querySelector(".f-name").focus();
document.getElementById("resetTextModels").onclick = () => {
  if (confirm("Replace the text model list with the two default models?")) renderTextModels(AISCAN_DEFAULTS.textModels);
};

/* ---------- remote detector list ---------- */
const RD_KEYS = Object.keys(REMOTE_BLANK);
const RD_NUM = ["scoreScale", "flagAt", "timeoutSec"];

function renderRemote(list) {
  const box = document.getElementById("remoteDetectors");
  box.textContent = "";
  for (const d of list) addRemoteCard(d);
}
function addRemoteCard(d, urlHint) {
  const card = document.getElementById("remoteTpl").content.firstElementChild.cloneNode(true);
  d = Object.assign({}, REMOTE_BLANK, d);
  for (const k of RD_KEYS) {
    const el = card.querySelector(".f-" + k);
    if (!el) continue;
    if (k === "enabled") el.checked = !!d.enabled;
    else if (k === "languages") el.value = (d.languages || []).join(", ");
    else el.value = d[k];
  }
  if (urlHint) card.querySelector(".f-url").placeholder = urlHint;
  const syncMedia = () => { card.querySelector(".langs").style.visibility = card.querySelector(".f-media").value === "text" ? "" : "hidden"; };
  card.querySelector(".f-media").addEventListener("change", syncMedia);
  syncMedia();
  card.querySelector(".rm").onclick = () => card.remove();
  card.querySelector(".up").onclick = () => { if (card.previousElementSibling) card.parentNode.insertBefore(card, card.previousElementSibling); };
  card.querySelector(".test").onclick = async () => {
    const res = card.querySelector(".res");
    let d;
    try { d = readRemoteCard(card, 0); } catch (e) { res.style.color = "#c62828"; res.textContent = e.message; return; }
    res.style.color = ""; res.textContent = "Sending a sample…";
    const r = await browser.runtime.sendMessage({ type: "testRemote", detector: d });
    res.style.color = r.ok ? "#2e7d32" : "#c62828";
    res.textContent = r.ok
      ? `Works: AI ${r.score}%${r.shown == null ? " (below \"show % from\": badge would say AI ?)" : ""} — ${r.summary}\nAnswer: ${r.raw}`
      : `Failed: ${r.error}${r.raw ? "\nAnswer: " + r.raw : ""}`;
  };
  document.getElementById("remoteDetectors").append(card);
  return card;
}
function readRemoteCard(card, i) {
  const d = {};
  for (const k of RD_KEYS) {
    const el = card.querySelector(".f-" + k);
    if (!el) continue;
    if (k === "enabled") d[k] = el.checked;
    else if (k === "languages") d[k] = el.value.split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
    else if (RD_NUM.includes(k)) d[k] = el.value === "" ? REMOTE_BLANK[k] : Number(el.value);
    else if (k === "headers" || k === "body") d[k] = el.value.trim();
    else d[k] = el.value.trim();
  }
  if (!d.id) d.id = slug("r-" + (d.name || d.media + (i + 1)));
  if (d.media !== "text") d.languages = ["*"];
  const v = validateRemoteDetector(d, i);
  card.querySelector(".f-id").value = v.id;
  return v;
}
function collectRemote() {
  const out = [], ids = new Set();
  document.querySelectorAll("#remoteDetectors .rd").forEach((card, i) => {
    const d = readRemoteCard(card, i);
    if (ids.has(d.id)) throw new Error(`${d.name || d.id}: ID "${d.id}" is used twice`);
    ids.add(d.id);
    out.push(d);
  });
  return out;
}
document.getElementById("addRemote").onclick = () => addRemoteCard({}).querySelector(".f-name").focus();
{
  const sel = document.getElementById("remotePreset");
  for (const p of REMOTE_PRESETS) {
    const o = document.createElement("option");
    o.value = p.key; o.textContent = p.title;
    sel.append(o);
  }
  sel.onchange = () => {
    const p = REMOTE_PRESETS.find(x => x.key === sel.value);
    sel.value = "";
    if (!p) return;
    const { urlHint, ...set } = p.set;
    addRemoteCard(Object.assign({}, set, { name: "", enabled: false }), urlHint).querySelector(".f-name").focus();
  };
}

(async () => {
  const s = await browser.storage.local.get(AISCAN_DEFAULTS);
  for (const k of FIELDS) {
    const el = document.getElementById(k);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = !!s[k];
    else el.value = s[k];
  }
  renderTextModels(s.textModels);
  renderRemote(s.remoteDetectors);
})();

/* Simple settings save as soon as they change, and follow changes made elsewhere (e.g. the popup),
 * so a later "Save" can never write back an old value. Text models still need "Save" (validation). */
function fieldValue(el, k) {
  if (el.type === "checkbox") return el.checked;
  if (el.type === "number") return Number.isFinite(parseFloat(el.value)) ? Math.max(0, parseFloat(el.value)) : AISCAN_DEFAULTS[k];
  return el.value.trim();
}
for (const k of FIELDS) {
  const el = document.getElementById(k);
  if (el) el.addEventListener("change", () => browser.storage.local.set({ [k]: fieldValue(el, k) }));
}
browser.storage.onChanged.addListener(ch => {
  for (const k of FIELDS) {
    const el = document.getElementById(k);
    if (!el || !(k in ch) || document.activeElement === el) continue;
    const v = ch[k].newValue ?? AISCAN_DEFAULTS[k];
    if (el.type === "checkbox") el.checked = !!v; else el.value = v;
  }
});

document.getElementById("save").onclick = async () => {
  const out = {};
  for (const k of FIELDS) {
    const el = document.getElementById(k);
    if (!el) continue;
    if (el.type === "checkbox") out[k] = el.checked;
    else if (el.type === "number") out[k] = Number.isFinite(parseFloat(el.value)) ? Math.max(0, parseFloat(el.value)) : AISCAN_DEFAULTS[k];
    else out[k] = el.value.trim();
  }
  try { out.textModels = collectTextModels(); out.remoteDetectors = collectRemote(); }
  catch (e) {
    const m = document.getElementById("saved");
    m.style.color = "#c62828"; m.textContent = "Not saved: " + e.message;
    return;
  }
  // Ask Firefox for consent now: permissions.request() only works directly inside a click handler,
  // so it must come before any other await.
  const needed = remoteConsentNeededAll(out.remoteDetectors);
  const granted = needed.length ? await requestConsent(needed) : true;
  document.getElementById("saved").style.color = "";
  await browser.storage.local.set(out);
  const m = document.getElementById("saved");
  m.textContent = granted ? "Saved." : "Saved. Nothing will be sent to remote detectors until you allow it (see Remote detectors).";
  setTimeout(() => { m.textContent = ""; }, granted ? 2000 : 8000);
  showConsent();
};

/* ---------- Firefox data collection consent for remote detectors ---------- */
const CONSENT_LABEL = { websiteContent: "website content", browsingActivity: "browsing activity" };
function requestConsent(needed) {
  return browser.permissions.request({ data_collection: needed }).catch(() => false);
}
async function missingConsent() {
  const { remoteDetectors } = await browser.storage.local.get({ remoteDetectors: [] });
  const needed = remoteConsentNeededAll(remoteDetectors);
  let have = [];
  try { have = (await browser.permissions.getAll()).data_collection || []; } catch (e) { /* treated as none */ }
  return { needed, missing: needed.filter(x => !have.includes(x)) };
}
async function showConsent() {
  const { missing } = await missingConsent();
  const box = document.getElementById("consentBox");
  box.hidden = !missing.length;
  document.getElementById("consentText").textContent = missing.length
    ? `Your enabled remote detectors need permission to send ${missing.map(x => CONSENT_LABEL[x] || x).join(" and ")}. ` +
      "Until you allow it, they are skipped and the on-device check is used."
    : "";
}
document.getElementById("allowConsent").onclick = () => {
  // Read the needed list from the saved settings synchronously enough: request() must run inside this click.
  const needed = [...document.querySelectorAll("#remoteDetectors .rd")].some(c => c.querySelector(".f-enabled").checked)
    ? (() => { try { return remoteConsentNeededAll(collectRemote()); } catch (e) { return ["websiteContent"]; } })()
    : [];
  if (needed.length) requestConsent(needed).then(showConsent);
};
if (browser.permissions && browser.permissions.onAdded) {
  browser.permissions.onAdded.addListener(showConsent);
  browser.permissions.onRemoved.addListener(showConsent);
}
browser.storage.onChanged.addListener(ch => { if ("remoteDetectors" in ch) showConsent(); });
showConsent();

document.getElementById("clear").onclick = async () => {
  if (!confirm("Delete all cached results on this device?")) return;
  await browser.runtime.sendMessage({ type: "clearCache" });
  showCacheStats();
};

async function showCacheStats() {
  const st = await browser.runtime.sendMessage({ type: "cacheStats" });
  const el = document.getElementById("cacheStats");
  if (!st) { el.textContent = "Cache unavailable."; return; }
  el.textContent = `${st.entries} entries in ${st.bucketsUsed} of ${st.capacity} buckets, longest chain ${st.longestChain}.`;
}
showCacheStats();

const STATUS_TEXT = st => ({
  idle: "not downloaded (downloads on first use)",
  downloading: `downloading… ${Math.round((st.progress || 0) * 100)}%`,
  testing: "self-test…", loading: "starting…", updating: `updating… ${Math.round((st.progress || 0) * 100)}%`,
  ready: "ready", error: "error"
}[st.status] || st.status);

async function showModelStatus() {
  const all = await browser.runtime.sendMessage({ type: "modelStatus" });
  for (const [kind, st] of Object.entries(all)) {
    if (kind.startsWith("text:")) {
      const card = document.querySelector(`#textModels .tm[data-id="${kind.slice(5)}"]`);
      if (card) {
        const el = card.querySelector(".st");
        el.textContent = (st.version ? st.version + " · " : "") + STATUS_TEXT(st) + (st.error ? ": " + st.error : "");
        el.title = st.lastCheck ? "Last update check: " + new Date(st.lastCheck).toLocaleString() : "";
      }
      continue;
    }
    const row = document.querySelector(`tr[data-kind="${kind}"]`);
    if (!row) continue;
    const input = row.querySelector("input");
    if (!input.value && st.defaultRepo) input.placeholder = st.defaultRepo;
    row.querySelector(".ver").textContent = st.version || "–";
    row.querySelector(".st").textContent = STATUS_TEXT(st) + (st.error ? ": " + st.error : "");
    row.querySelector(".st").title = st.lastCheck ? "Last update check: " + new Date(st.lastCheck).toLocaleString() : "";
  }
}
document.querySelectorAll("#models .dl").forEach(btn => {
  btn.onclick = () => browser.runtime.sendMessage({ type: "preloadModel", kind: btn.closest("tr").dataset.kind }).then(showModelStatus);
});
document.getElementById("checkUpdates").onclick = async () => {
  const m = document.getElementById("updateResult");
  m.textContent = "Checking…";
  const res = await browser.runtime.sendMessage({ type: "checkModelUpdates" });
  m.textContent = res.map(r => r.updated ? `${r.kind}: updated ${r.from} → ${r.to}` : `${r.kind}: ${r.reason}`).join(" · ");
  showModelStatus();
};
showModelStatus();
setInterval(showModelStatus, 1000);
