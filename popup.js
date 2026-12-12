"use strict";
(async () => {
  const $ = id => document.getElementById(id);
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  let host = "";
  try { host = new URL(tab.url).hostname; } catch (e) { /* about: pages */ }
  $("host").textContent = host || "this page";

  const s = await browser.storage.local.get(AISCAN_DEFAULTS);
  $("enabled").checked = s.enabled;
  $("site").checked = !s.disabledHosts.includes(host);
  $("site").disabled = !host;
  $("warn").hidden = (s.remoteDetectors || []).some(d => d.enabled && d.media === "text");
  $("warn").textContent = "No remote text detector set up — the on-device text check misses many AI texts.";
  const ms = await browser.runtime.sendMessage({ type: "modelStatus" });
  const notes = Object.values(ms).map(st =>
    st.status === "downloading" || st.status === "updating" ? `${st.label}: downloading ${Math.round(st.progress * 100)}%`
    : st.status === "error" ? `${st.label}: ${st.error}` : "").filter(Boolean);
  if (notes.length) { $("model").hidden = false; $("model").textContent = notes.join(" · "); }

  $("enabled").onchange = e => browser.storage.local.set({ enabled: e.target.checked });
  $("findingsOnly").checked = s.findingsOnly;
  $("findingsOnly").onchange = e => browser.storage.local.set({ findingsOnly: e.target.checked });
  $("site").onchange = e => {
    const set = new Set(s.disabledHosts);
    e.target.checked ? set.delete(host) : set.add(host);
    s.disabledHosts = [...set];
    browser.storage.local.set({ disabledHosts: s.disabledHosts });
  };
  $("options").onclick = () => browser.runtime.openOptionsPage();
  $("rescan").onclick = () => browser.tabs.sendMessage(tab.id, { type: "rescan" }).catch(() => {});

  try {
    const st = await browser.tabs.sendMessage(tab.id, { type: "stats" });
    if (st) {
      $("stats").innerHTML = "";
      const lines = [
        `Checked: ${st.text} text, ${st.image} images, ${st.video} videos`,
        `AI findings (≥${s.findingsMinScore}%): ${st.flagged}`,
        `No evidence (AI ?): ${st.unknown}`
      ];
      lines.push(`This page: version ${st.version}, findings only ${st.findingsOnly ? "on" : "off"}`);
      if (st.version !== browser.runtime.getManifest().version) lines.push("⚠ This tab runs an older version — reload the page.");
      else if (st.findingsOnly !== $("findingsOnly").checked) lines.push("⚠ This tab has not picked up the setting yet — reload the page.");
      for (const l of lines) { const d = document.createElement("div"); d.textContent = l; $("stats").append(d); }
    }
  } catch (e) { /* content script not present on this page */ }
})();
