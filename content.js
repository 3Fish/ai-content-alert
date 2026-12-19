/* AI Content Badges — content script.
 * Finds text blocks, images and videos, analyses them lazily once they scroll
 * into view, and attaches a badge. Text badges sit inline at the start of the
 * block; media badges live in an overlay layer positioned over the element.
 */
(() => {
  "use strict";
  if (window.__aiscanLoaded) return;
  window.__aiscanLoaded = true;

  const BADGE_TAG = "aiscan-badge";
  const INLINE = new Set(["A", "SPAN", "B", "I", "EM", "STRONG", "CODE", "BR", "SMALL", "SUB", "SUP",
    "MARK", "ABBR", "CITE", "Q", "S", "U", "TIME", "WBR", "FONT", "LABEL", "DEL", "INS", "KBD"]);
  const SKIP = "script,style,noscript,textarea,input,select,button,pre,code,nav,footer,svg,[contenteditable='true'],[contenteditable=''],#aiscan-layer";
  const TEXT_CANDIDATES = "p,li,blockquote,dd,figcaption,div,td,article,section";

  let S = null;
  // Each running copy of this script gets an id. After an add-on update, the previous copy can
  // stay attached to an open tab; its badges are removed so only this copy's badges are shown.
  const INSTANCE = Math.random().toString(36).slice(2);
  let initRun = 0;
  const VERSION = (() => { try { return browser.runtime.getManifest().version; } catch (e) { return "?"; } })();
  // Settings that affect this page. Other storage changes (e.g. model downloads) are ignored.
  const PAGE_KEYS = ["enabled", "disabledHosts", "scanText", "scanImages", "scanVideos", "minTextChars",
    "minBlockChars", "minImageSize", "findingsOnly", "findingsMinScore"];

  function removeForeignBadges(root) {
    (root || document).querySelectorAll(BADGE_TAG + ", #aiscan-layer").forEach(el => {
      if (el.dataset.inst !== INSTANCE) el.remove();
    });
  }

  function freshState(settings) {
    return {
      settings,
      seen: new WeakSet(),
      meta: new WeakMap(),
      media: new Map(), // target element -> badge
      layer: null,
      io: null,
      mo: null,
      timers: [],
      stats: { text: 0, image: 0, video: 0, flagged: 0, unknown: 0 }
    };
  }

  const send = msg => browser.runtime.sendMessage(msg);

  /* ---------- lifecycle ---------- */
  async function init() {
    const run = ++initRun;
    // Read settings straight from storage: asking the background can return the value from
    // before a change that it has not processed yet.
    let settings;
    try { settings = await browser.storage.local.get(AISCAN_DEFAULTS); }
    catch (e) { settings = await send({ type: "getSettings" }); }
    if (run !== initRun) return; // a newer init() started meanwhile
    removeForeignBadges();
    if (!settings || !settings.enabled || (settings.disabledHosts || []).includes(location.hostname)) return;
    if (!document.body) return;
    S = freshState(settings);
    console.info(`[AI Content Badges ${VERSION}] active · findings only: ${settings.findingsOnly ? "on" : "off"}`);

    S.layer = document.createElement("div");
    S.layer.id = "aiscan-layer";
    S.layer.dataset.inst = INSTANCE;
    document.documentElement.appendChild(S.layer);

    S.io = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        S.io.unobserve(e.target);
        analyze(e.target);
      }
    }, { rootMargin: "200px" });

    let pending = null;
    S.mo = new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.tagName === BADGE_TAG.toUpperCase() && n.dataset.inst !== INSTANCE) n.remove();
      }
      if (muts.every(m => [...m.addedNodes].every(n => n.nodeType !== 1 || n.tagName === BADGE_TAG.toUpperCase()))) return;
      clearTimeout(pending);
      pending = setTimeout(() => scan(document.body), 600);
    });
    S.mo.observe(document.documentElement, { childList: true, subtree: true });

    const onMove = () => {
      if (S && !S.raf) S.raf = requestAnimationFrame(reposition);
    };
    window.addEventListener("scroll", onMove, { passive: true, capture: true });
    window.addEventListener("resize", onMove, { passive: true });
    S.cleanupListeners = () => {
      window.removeEventListener("scroll", onMove, { capture: true });
      window.removeEventListener("resize", onMove);
    };
    S.timers.push(setInterval(reposition, 1000));

    scan(document.body);
  }

  function teardown() {
    if (!S) return;
    S.io && S.io.disconnect();
    S.mo && S.mo.disconnect();
    S.timers.forEach(clearInterval);
    S.cleanupListeners && S.cleanupListeners();
    document.querySelectorAll(BADGE_TAG).forEach(b => b.remove());
    S.layer && S.layer.remove();
    S = null;
  }

  /* ---------- discovery ---------- */
  function scan(root) {
    if (!S || !root) return;
    const st = S.settings;
    if (st.scanImages) root.querySelectorAll("img").forEach(considerImage);
    if (st.scanVideos) root.querySelectorAll("video").forEach(v => consider(v, { kind: "video" }));
    if (st.scanText) findTextUnits(root).forEach(u => consider(u.el, u));
  }

  function consider(el, info) {
    if (S.seen.has(el)) return;
    S.seen.add(el);
    S.meta.set(el, info);
    S.io.observe(el);
  }

  function considerImage(img) {
    if (S.seen.has(img)) return;
    if (!img.complete || !img.naturalWidth) {
      if (!img.__aiscanWait) {
        img.__aiscanWait = true;
        img.addEventListener("load", () => { img.__aiscanWait = false; if (S) considerImage(img); }, { once: true });
      }
      return;
    }
    const min = S.settings.minImageSize;
    const r = img.getBoundingClientRect();
    if (img.naturalWidth < min || img.naturalHeight < min || r.width < 80 || r.height < 60) return;
    consider(img, { kind: "image" });
  }

  function ownInlineText(el) {
    let t = "";
    for (const n of el.childNodes) {
      if (n.nodeType === 3) t += n.nodeValue;
      // innerText skips hidden (display:none) content, e.g. collapsed UI sections.
      else if (n.nodeType === 1 && INLINE.has(n.tagName)) t += n.innerText ?? n.textContent;
    }
    return t.replace(/\s+/g, " ").trim();
  }

  const CONTEXT_SIBLINGS = /^(P|UL|OL|BLOCKQUOTE|H[1-6]|DIV)$/;
  const clean = t => t.replace(/\s+/g, " ").trim();

  /* One badge per paragraph-like block. Blocks shorter than minTextChars are
   * scored together with neighbouring paragraphs, because detectors need
   * enough text — but the badge still sits on the paragraph itself. */
  function findTextUnits(root) {
    const minBlock = S.settings.minBlockChars;
    const min = S.settings.minTextChars;
    const blocks = [];

    // Lists made of short items count as one block.
    root.querySelectorAll("ul,ol").forEach(list => {
      if (S.seen.has(list) || list.closest(SKIP)) return;
      const items = [...list.children].filter(x => x.tagName === "LI");
      if (items.length < 2) return;
      const texts = items.map(ownInlineText);
      if (texts.some(t => t.length >= minBlock)) return; // long items get their own badges
      const text = texts.join("\n");
      if (text.length < minBlock || text.length < clean(list.textContent).length * 0.6) return;
      items.forEach(li => S.seen.add(li));
      blocks.push({ el: list, anchor: items[0], text });
    });

    root.querySelectorAll(TEXT_CANDIDATES).forEach(el => {
      if (S.seen.has(el) || el.closest(SKIP)) return;
      const own = ownInlineText(el);
      if (own.length < minBlock) return;
      if (own.length < clean(el.textContent).length * 0.6) return;
      blocks.push({ el, anchor: el, text: own });
    });

    for (const b of blocks) {
      b.kind = "text";
      b.scoreText = b.text;
      b.neighbours = 0;
      if (b.text.length >= min || !b.el.parentElement) continue;
      const sibs = [...b.el.parentElement.children].filter(x => CONTEXT_SIBLINGS.test(x.tagName) && !x.closest(SKIP));
      let i = sibs.indexOf(b.el), l = i - 1, r = i + 1, txt = b.text;
      while (txt.length < min && (l >= 0 || r < sibs.length)) {
        if (r < sibs.length) { const t = clean(sibs[r++].textContent); if (t) { txt += "\n\n" + t; b.neighbours++; } }
        if (txt.length < min && l >= 0) { const t = clean(sibs[l--].textContent); if (t) { txt = t + "\n\n" + txt; b.neighbours++; } }
      }
      b.scoreText = txt;
    }
    return blocks;
  }

  /* ---------- badges ---------- */
  function makeBadge() {
    const b = document.createElement(BADGE_TAG);
    b.dataset.inst = INSTANCE;
    b.__state = S; // results that arrive after a restart (e.g. a settings change) are dropped
    b.dataset.level = "pending";
    b.textContent = "AI …";
    b.title = "Analysing…";
    return b;
  }

  const LETTER = { meta: "M", api: "A", local: "L", heuristic: "H", error: "!" };

  function headline(res) {
    const s = res.score;
    if (res.source === "error") return "Check failed";
    if (res.unchecked) return "Not checked by an AI detector";
    if (s == null) return "No evidence either way (this does not mean human-made)";
    const likely = s >= 70 ? "likely AI" : s >= 35 ? "unclear" : "likely not AI";
    if (res.source === "meta" && res.label === "site") return `${s}% — the site labels this as made with AI`;
    if (res.source === "meta") return `${s}% — the file itself is labelled as AI`;
    if (res.source === "api") return `${s}% — ${likely}, according to a detector`;
    if (res.source === "local") return `${s}% — ${likely} (checked on your device)`;
    return `~${s}% — rough guess only (${likely})`;
  }

  /** A result counts as a finding when its score reaches the "findings" threshold. */
  function isFinding(res) {
    return !!res && res.score != null && res.score >= S.settings.findingsMinScore;
  }

  function render(b, res) {
    if (!S || b.__state !== S) { b.remove(); return; }
    if (b.__pinned) return; // a site's own AI label is not replaced by a later frame check
    res = res || { score: null, source: "error", detail: "No response" };
    if (isFinding(res)) S.stats.flagged++;
    if (S.settings.findingsOnly && !isFinding(res)) { b.__hide && b.__hide(); }
    else if (b.__show) b.__show();
    b.textContent = "";
    if (res.score == null) {
      b.dataset.level = res.source === "error" ? "error" : res.unchecked ? "unchecked" : "unknown";
      b.append(res.unchecked ? "AI –" : "AI ?");
      S.stats.unknown++;
    } else {
      const s = res.score;
      b.dataset.level = s >= 70 ? "high" : s >= 35 ? "mid" : "low";
      b.append(`AI ${res.source === "heuristic" ? "~" : ""}${s}%`);
    }
    const letter = LETTER[res.source];
    if (letter) {
      const sm = document.createElement("small");
      sm.textContent = letter;
      b.append(sm);
    }
    b.dataset.src = res.source;
    b.title = `${headline(res)}\n\n${res.detail || ""}`.trim();
  }

  function attachMedia(target, b) {
    S.layer.appendChild(b);
    S.media.set(target, b);
    reposition();
  }

  function reposition() {
    if (!S) return;
    S.raf = 0;
    for (const [target, b] of S.media) {
      if (!target.isConnected) { b.remove(); S.media.delete(target); continue; }
      const r = target.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) { b.style.setProperty("display", "none", "important"); continue; }
      b.style.removeProperty("display");
      b.style.setProperty("left", (r.left + window.scrollX + 4) + "px", "important");
      b.style.setProperty("top", (r.top + window.scrollY + 4) + "px", "important");
    }
  }

  /* ---------- analysis ---------- */
  async function analyze(el) {
    const info = S && S.meta.get(el);
    if (!info) return;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      S.seen.delete(el); // may become visible later
      return;
    }
    const b = makeBadge();
    // Badges are attached lazily: in "findings only" mode a badge appears only once something is found.
    if (info.kind === "text") {
      b.__show = () => { if (!b.isConnected) info.anchor.insertBefore(b, info.anchor.firstChild); };
      b.__hide = () => b.remove();
    } else {
      b.__show = () => { if (!b.isConnected) attachMedia(el, b); };
      b.__hide = () => { b.remove(); if (S && S.media.get(el) === b) S.media.delete(el); };
    }
    if (!S.settings.findingsOnly) b.__show();
    try {
      if (info.kind === "text") {
        S.stats.text++;
        const res = await send({ type: "analyzeText", text: info.scoreText });
        if (res && info.neighbours)
          res.detail = `This paragraph is short, so it was judged together with ${info.neighbours} neighbouring paragraph${info.neighbours > 1 ? "s" : ""}.\n\n` + res.detail;
        render(b, res);
      } else if (info.kind === "image") {
        S.stats.image++;
        render(b, await analyzeImg(el));
      } else if (info.kind === "video") {
        S.stats.video++;
        await analyzeVideo(el, b);
      }
    } catch (e) {
      render(b, { score: null, source: "error", detail: String(e && e.message || e) });
    }
  }

  const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

  /** blob: images (e.g. from AI chat apps) exist only inside the page, so the background cannot
   *  download them: read the bytes here and send them. */
  async function analyzeImg(img) {
    const url = img.currentSrc || img.src;
    if (!/^blob:/i.test(url)) return send({ type: "analyzeImage", url });
    let data = null;
    try {
      const blob = await (await fetch(url)).blob();
      if (blob.size > MAX_IMAGE_BYTES)
        return { score: null, source: "none", unchecked: true, detail: "Not checked: image is larger than 8 MB." };
      data = { bytes: await blob.arrayBuffer(), mime: blob.type };
    } catch (e) {
      data = await canvasBytes(img); // the original file is not readable: use the decoded pixels
    }
    if (!data) return { score: null, source: "none", unchecked: true,
      detail: "Not checked: the page did not let the add-on read this image (blob: address)." };
    return send({ type: "analyzeImageBytes", url, bytes: data.bytes, mime: data.mime });
  }

  async function canvasBytes(img) {
    try {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      const blob = await new Promise(res => c.toBlob(res, "image/png"));
      if (!blob || blob.size > MAX_IMAGE_BYTES) return null;
      return { bytes: await blob.arrayBuffer(), mime: "image/png" };
    } catch (e) {
      return null;
    }
  }

  /* ---------- YouTube's own AI label ---------- */
  // YouTube marks disclosed videos under "How this content was made". There is no official way to read it: the
  // Data API's status.containsSyntheticMedia is "not returned by videos.list". Two sources, in this order:
  // 1. The watch data the YouTube page itself loads (youtubei/v1/next), requested in English without cookies, so the
  //    label text does not depend on the user's language: howThisWasMadeSectionViewModel.bodyHeader = "Made with AI",
  //    and a title badge "AI: Content was made with AI" (seen Dec 2026). Same section: "Auto-dubbed" — not a label.
  // 2. Fallback, the visible page: the item's trailing label "Mit KI erstellt" / "Made with AI" (German/English UI only).
  // The help link (support answer 15447836) is shared by several notes, so only the label text tells them apart.
  const IS_YOUTUBE = /(^|\.)youtube\.com$/i.test(location.hostname);
  const YT_AI_LABELS = new Set(["mit ki erstellt", "made with ai", "altered or synthetic content"]);
  const YT_EN_BADGE = "ai: content was made with ai";
  const YT_CLIENT_VERSION = "2.20261217.11.00"; // used when the page's own version cannot be read
  const ytData = new Map(); // video id -> Promise of { label } (one request per video and page load)

  const siteLabel = (text, how) => ({ score: 90, source: "meta", label: "site",
    detail: `YouTube labels this video “${text}”${how}: the creator disclosed AI use, YouTube added the label, ` +
      "or the video's Content Credentials say it was made with AI. It covers fully generated and meaningfully altered content.\n" +
      "This is YouTube's label, not a check by this add-on. Videos without it can still be made with AI." });

  const currentVideoId = () => new URLSearchParams(location.search).get("v");

  function pageClientVersion() {
    try {
      const v = window.wrappedJSObject.ytcfg.get("INNERTUBE_CLIENT_VERSION");
      if (/^\d+\.\d{8}\.\d{2}\.\d{2}$/.test(v)) return v;
    } catch (e) { /* not readable */ }
    return YT_CLIENT_VERSION;
  }

  /** The label in YouTube's watch data (English): its text, or null. Only the description and the title badges
   *  are searched, not recommendations or comments. */
  function labelInWatchData(d, id) {
    if (!d || !d.currentVideoEndpoint || !d.currentVideoEndpoint.watchEndpoint ||
        d.currentVideoEndpoint.watchEndpoint.videoId !== id) throw new Error("answer is for another video");
    let found = null;
    const walk = (o, depth) => {
      if (found || !o || typeof o !== "object" || depth > 40) return;
      const h = o.howThisWasMadeSectionViewModel;
      if (h && h.bodyHeader && YT_AI_LABELS.has(String(h.bodyHeader.content || "").trim().toLowerCase())) { found = h.bodyHeader.content.trim(); return; }
      const li = o.listItemViewModel;
      if (li && li.trailingLabel && YT_AI_LABELS.has(String(li.trailingLabel.content || "").trim().toLowerCase())) { found = li.trailingLabel.content.trim(); return; }
      for (const k in o) walk(o[k], depth + 1);
    };
    for (const p of d.engagementPanels || []) {
      const r = p && p.engagementPanelSectionListRenderer;
      if (r && r.content && r.content.structuredDescriptionContentRenderer) walk(r.content.structuredDescriptionContentRenderer, 0);
    }
    if (found) return found;
    const results = (((d.contents || {}).twoColumnWatchNextResults || {}).results || {}).results;
    for (const c of (results && results.contents) || []) {
      for (const b of ((c.videoPrimaryInfoRenderer || {}).badges) || []) {
        const m = b.metadataBadgeRenderer;
        if (m && m.accessibilityData && String(m.accessibilityData.label || "").trim().toLowerCase() === YT_EN_BADGE) return "Made with AI";
      }
    }
    return null;
  }

  /** Asks YouTube (as the page itself does) for the watch data in English. Errors resolve to { error }. */
  function youtubeDataLabel(id) {
    if (!ytData.has(id)) {
      const doFetch = (typeof content !== "undefined" && content.fetch) ? content.fetch.bind(content) : fetch;
      ytData.set(id, doFetch(location.origin + "/youtubei/v1/next?prettyPrint=false", {
        method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: pageClientVersion(), hl: "en", gl: "US" } }, videoId: id })
      }).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(d => ({ label: labelInWatchData(d, id) }))
        .catch(e => { ytData.delete(id); return { error: String(e && e.message || e) }; }));
    }
    return ytData.get(id);
  }

  /** Fallback: the label in the visible page, for the video it shows now, or null. Absence means nothing. */
  function youtubeLabel() {
    const id = currentVideoId();
    const flexy = document.querySelector("ytd-watch-flexy");
    if (!id || !flexy) return null;
    const shown = flexy.getAttribute("video-id");
    if (shown && shown !== id) return null; // description still from the previous video
    // The label is the item's trailing label, with an icon element next to its text, so compare single text
    // nodes. The whole text must match, so a song or chapter that merely mentions AI does not count.
    for (const item of flexy.querySelectorAll("yt-list-item-view-model")) {
      const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = n.nodeValue.replace(/\s+/g, " ").trim();
        if (text.length <= 40 && YT_AI_LABELS.has(text.toLowerCase())) return siteLabel(text, " (shown on the page)");
      }
    }
    return null;
  }

  /** YouTube swaps videos without loading a new page and keeps the same <video> element:
   *  start over on each new address, and look for the label for two minutes (it loads late). */
  function watchYoutube(v, b) {
    let page = location.href, since = Date.now(), found = false;
    const pin = r => { if (found || !S || b.__state !== S) return; found = true; b.__pinned = false; render(b, r); b.__pinned = true; };
    const askData = () => {
      const id = currentVideoId(), at = page;
      if (!id) return;
      youtubeDataLabel(id).then(r => { if (r.label && location.href === at) pin(siteLabel(r.label, " (YouTube's page data)")); });
    };
    askData();
    const t = setInterval(() => {
      if (!S || b.__state !== S || !v.isConnected) return clearInterval(t);
      if (location.href !== page) {
        page = location.href; since = Date.now(); found = false; b.__pinned = false;
        b.dataset.level = "pending"; b.textContent = "AI …"; b.title = "Analysing…";
        if (S.settings.findingsOnly) b.__hide && b.__hide();
        analyzeVideoContent(v, b).catch(e => render(b, { score: null, source: "error", detail: String(e && e.message || e) }));
        askData();
        return;
      }
      if (found || Date.now() - since > 120000 || Date.now() - since < 3000) return;
      const r = youtubeLabel();
      if (r) pin(r);
    }, 1500);
    S.timers.push(t);
  }

  async function analyzeVideo(v, b) {
    if (IS_YOUTUBE) watchYoutube(v, b);
    return analyzeVideoContent(v, b);
  }

  async function analyzeVideoContent(v, b) {
    const src = v.currentSrc || v.src || (v.querySelector("source") || {}).src || "";
    let note = "";
    if (/^https?:/i.test(src)) {
      const m = await send({ type: "videoMeta", url: src });
      if (m && m.score != null) return render(b, m);
      if (m && m.detail) note = m.detail + "\n\n"; // what the file check found, shown with the frame result
    }
    const show = r => render(b, r && note ? { ...r, detail: note + (r.detail || "") } : r);
    // A video checked before (same file, or same page and length) is not captured again.
    const known = await send({ type: "cachedVideoFrame", video: videoInfo(v) });
    if (known) return show(known);
    const hasFrame = v.readyState >= 2 && (v.currentTime > 0 || !v.paused);
    if (hasFrame) return show(await captureFrame(v, b));
    if (v.poster) {
      const r = await send({ type: "analyzeImage", url: v.poster });
      if (r && r.detail) r.detail = "Checked the poster image only — play the video for a frame check.\n" + r.detail;
      show(r);
    } else if (!S.settings.findingsOnly) {
      b.dataset.level = "unknown";
      b.textContent = "AI ▶";
      b.title = (note + "Play the video to analyse a frame.").trim();
    }
    v.addEventListener("playing", () => {
      setTimeout(async () => { if (S) show(await captureFrame(v, b)); }, 1500);
    }, { once: true });
  }

  function videoInfo(v) {
    return { src: v.currentSrc || v.src || (v.querySelector("source") || {}).src || "", duration: v.duration };
  }

  async function captureFrame(v, b) {
    if (document.visibilityState !== "visible")
      return { score: null, source: "none", detail: "Tab hidden — frame not captured." };
    const r = v.getBoundingClientRect();
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    const w = Math.min(window.innerWidth, r.right) - x;
    const h = Math.min(window.innerHeight, r.bottom) - y;
    if (w < 64 || h < 64) return { score: null, source: "none", detail: "Video not on screen — scroll to it and replay." };
    // Hide our own badges so they are not part of the screenshot.
    S.layer.style.setProperty("visibility", "hidden", "important");
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    try {
      return await send({ type: "analyzeVideoFrame", rect: { x, y, w, h }, dpr: window.devicePixelRatio || 1, video: videoInfo(v) });
    } finally {
      S && S.layer.style.removeProperty("visibility");
    }
  }

  /* ---------- wiring ---------- */
  browser.runtime.onMessage.addListener(msg => {
    if (msg.type === "stats") return Promise.resolve(S ? { ...S.stats, version: VERSION, findingsOnly: !!S.settings.findingsOnly } : null);
    if (msg.type === "rescan") { teardown(); init(); return Promise.resolve(true); }
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area && area !== "local") return;
    if (!Object.keys(changes).some(k => PAGE_KEYS.includes(k))) return;
    teardown();
    init();
  });

  init();
})();
