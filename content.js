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
    (root || document).querySelectorAll(BADGE_TAG + ", #aiscan-layer, aiscan-card").forEach(el => {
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
    // A button: click or Enter/Space opens the explanation card. Inside a link, the link is not followed.
    b.setAttribute("role", "button");
    b.setAttribute("tabindex", "0");
    b.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); explain(b); });
    b.addEventListener("keydown", e => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault(); e.stopPropagation(); explain(b);
    });
    return b;
  }

  /** Opens the card for a page badge; a result that is still coming fills it in when it arrives. */
  function explain(b) {
    const c = openCard(b.__kind === "image" ? "Image" : b.__kind === "video" ? "Video" : "Text", b.getBoundingClientRect());
    if (b.__res) return c.show(b.__res);
    if (b.dataset.level !== "pending") // e.g. "AI ▶": a video that must be played first
      return c.show({ score: null, source: "none", unchecked: true, detail: b.title || "" });
    b.__onResult = res => c.show(res);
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
    if (res.score == null) S.stats.unknown++;
    if (S.settings.findingsOnly && !isFinding(res)) { b.__hide && b.__hide(); }
    else if (b.__show) b.__show();
    fillBadge(b, res);
    b.__res = res;
    if (b.__onResult) b.__onResult(res);
  }

  /** Badge text, colour and tooltip for a result (page badges and the result card). */
  function fillBadge(b, res) {
    b.textContent = "";
    if (res.score == null) {
      b.dataset.level = res.source === "error" ? "error" : res.unchecked ? "unchecked" : "unknown";
      b.append(res.unchecked ? "AI –" : "AI ?");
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
    b.__kind = info.kind;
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

  /* ---------- YouTube's own AI label (parsing in ytlabel.js) ---------- */
  // Two sources, in this order: 1. YouTube's watch data in English (any UI language), 2. fallback, the visible
  // page: the item's trailing label "Mit KI erstellt" / "Made with AI" (German/English UI only).
  const IS_YOUTUBE = /(^|\.)youtube\.com$/i.test(location.hostname);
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
    return AISCAN_YT.CLIENT_VERSION;
  }

  /** Asks YouTube (as the page itself does) for the watch data in English. Errors resolve to { error }. */
  function youtubeDataLabel(id) {
    if (!ytData.has(id)) {
      const doFetch = (typeof content !== "undefined" && content.fetch) ? content.fetch.bind(content) : fetch;
      ytData.set(id, doFetch(location.origin + AISCAN_YT.ENDPOINT, {
        method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" },
        body: AISCAN_YT.requestBody(id, pageClientVersion())
      }).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(d => ({ label: AISCAN_YT.labelInWatchData(d, id) }))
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
        if (text.length <= 40 && AISCAN_YT.isLabel(text)) return siteLabel(text, " (shown on the page)");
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
        b.__res = null; // the card must not explain the previous video's result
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

  /* ---------- result card (right-click checks) ---------- */
  // In a shadow root, so the page's styles cannot change it. Badge colours repeat content.css.
  const CARD_CSS = `
    :host { all: initial; position: fixed !important; z-index: 2147483647 !important; }
    .card { box-sizing: border-box; width: min(380px, calc(100vw - 16px)); max-height: min(60vh, 420px); overflow: auto;
      font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f1f1f; background: #fff;
      border: 1px solid #c8c8c8; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.25); padding: 10px 12px; }
    header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; font-weight: 600; }
    header .what { flex: 1; }
    button.close { all: initial; cursor: pointer; font: 18px/1 system-ui, sans-serif; color: #555; padding: 0 4px; }
    button.close:focus-visible { outline: 2px solid #1a73e8; }
    .headline { font-weight: 600; margin: 4px 0; }
    .detail { white-space: pre-wrap; color: #333; }
    .meaning { margin-top: 8px; padding-top: 6px; border-top: 1px solid #ddd; color: #555; font-size: 12px; }
    .meaning p { margin: 0 0 4px; }
    aiscan-badge { display: inline-flex; align-items: center; gap: 3px; font: 600 11px/16px system-ui, sans-serif;
      padding: 0 6px; height: 18px; border-radius: 9px; color: #fff; background: #455a64; white-space: nowrap; }
    aiscan-badge small { font: 700 9px/1 system-ui, sans-serif; opacity: .75; }
    aiscan-badge[data-level="mid"] { background: #f2a900; color: #1a1a1a; }
    aiscan-badge[data-level="high"] { background: #c62828; }
    aiscan-badge[data-level="low"] { background: #2e7d32; }
    aiscan-badge[data-level="unknown"] { background: #616161; }
    aiscan-badge[data-level="unchecked"] { background: rgba(97,97,97,.55); }
    aiscan-badge[data-level="error"] { background: #6d4c41; }
    @media (prefers-color-scheme: dark) {
      .card { color: #eee; background: #2b2a33; border-color: #555; } .detail { color: #ddd; } button.close { color: #ccc; }
      .meaning { color: #bbb; border-color: #555; }
    }`;
  let card = null;

  function closeCard() {
    if (card) card.host.remove();
    card = null;
    document.removeEventListener("keydown", onCardKey, true);
    document.removeEventListener("mousedown", onOutside, true);
  }
  function onCardKey(e) { if (e.key === "Escape") closeCard(); }
  // Events from inside the shadow root are retargeted to the host element.
  function onOutside(e) { if (card && e.target !== card.host) closeCard(); }

  /** Shows a card next to rect (or in the top right corner); returns { show(result) }. Replaces an open card. */
  function openCard(what, rect) {
    closeCard();
    const host = document.createElement("aiscan-card");
    host.dataset.inst = INSTANCE;
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CARD_CSS;
    const box = document.createElement("div");
    box.className = "card";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "AI check: " + what);
    const head = document.createElement("header");
    const b = document.createElement(BADGE_TAG);
    b.dataset.level = "pending";
    b.textContent = "AI …";
    const label = document.createElement("span");
    label.className = "what";
    label.textContent = what;
    const close = document.createElement("button");
    close.className = "close";
    close.textContent = "×";
    close.title = "Close (Esc)";
    close.addEventListener("click", closeCard);
    head.append(b, label, close);
    const line = document.createElement("div");
    line.className = "headline";
    line.textContent = "Checking…";
    const detail = document.createElement("div");
    detail.className = "detail";
    const meaning = document.createElement("div");
    meaning.className = "meaning";
    box.append(head, line, detail, meaning);
    root.append(style, box);
    const w = Math.min(380, window.innerWidth - 16);
    const left = rect ? Math.min(Math.max(8, rect.left), window.innerWidth - w - 8) : window.innerWidth - w - 16;
    const top = rect && rect.bottom + 8 < window.innerHeight - 120 ? rect.bottom + 8 : 16;
    host.style.setProperty("left", left + "px", "important");
    host.style.setProperty("top", Math.max(8, top) + "px", "important");
    document.documentElement.appendChild(host);
    document.addEventListener("keydown", onCardKey, true);
    document.addEventListener("mousedown", onOutside, true);
    const c = {
      host,
      show(res) {
        if (card !== c) return; // closed or replaced meanwhile
        res = res || { score: null, source: "error", detail: "No response" };
        fillBadge(b, res);
        b.removeAttribute("title");
        line.textContent = headline(res);
        detail.textContent = res.detail || "";
        meaning.textContent = "";
        for (const t of meaningOf(res)) { const el = document.createElement("p"); el.textContent = t; meaning.append(el); }
      }
    };
    card = c;
    return c;
  }

  /** What the badge means, for the card: its letter, its state, and the limits that apply. */
  const LETTER_MEANING = {
    meta: "M = the file's own metadata or the site's label. The add-on reports what the label says; it did not judge the content.",
    local: "L = on-device model. For images it flags about 1 in 20 real images in our test. For text it is weak: it also flags " +
      "many texts written by humans, especially encyclopedic and academic writing.",
    api: "A = a remote detector you set up yourself. The add-on cannot judge how good it is.",
    heuristic: "H = a rough style guess, measured at chance level.",
    error: "! = the check failed."
  };
  function meaningOf(res) {
    const out = [];
    if (LETTER_MEANING[res.source]) out.push(LETTER_MEANING[res.source]);
    if (res.source === "error") { /* nothing more to say */ }
    else if (res.score == null && res.unchecked) out.push("AI – = not checked (no detector for this, or it could not be read).");
    else if (res.score == null) out.push("AI ? = checked, no evidence either way. It does not mean a person made it.");
    else out.push("The % is the source's score, not proof.");
    out.push("No badge ever says “made by a person”: most content from current AI models is not detected.");
    return out;
  }

  /* ---------- right-click checks ---------- */
  const MANUAL_MIN_CHARS = AISCAN_DEFAULTS.minBlockChars; // shorter selections are not checked at all

  function selectionRect() {
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const r = sel.getRangeAt(0).getBoundingClientRect();
        if (r && (r.width || r.height)) return r;
      }
    } catch (e) { /* no layout */ }
    return null;
  }

  async function manualCheck(msg) {
    const fail = e => ({ score: null, source: "error", detail: String(e && e.message || e) });
    if (msg.what === "text") {
      // The page's selection keeps paragraph breaks; the menu's copy of it does not.
      let text = "";
      try { text = String(window.getSelection() || "").trim(); } catch (e) { /* none */ }
      if (!text) text = String(msg.text || "").trim();
      const c = openCard("Selected text", selectionRect());
      if (text.length < MANUAL_MIN_CHARS)
        return c.show({ score: null, source: "none", unchecked: true,
          detail: `Not checked: the selection is too short (${text.length} characters). ` +
            `Select at least ${MANUAL_MIN_CHARS} characters; the models need more text to say anything.` });
      const minText = (S && S.settings.minTextChars) || AISCAN_DEFAULTS.minTextChars;
      let res;
      try { res = await send({ type: "analyzeText", text }); } catch (e) { res = fail(e); }
      if (res && text.length < minText)
        res = { ...res, detail: `This selection is shorter than ${minText} characters. The models were measured on longer ` +
          "texts, so treat this result as less reliable.\n\n" + (res.detail || "") };
      return c.show(res);
    }
    if (msg.what === "image") {
      let el = null;
      try {
        if (msg.targetElementId != null && browser.menus && browser.menus.getTargetElement)
          el = browser.menus.getTargetElement(msg.targetElementId);
      } catch (e) { /* not available */ }
      if (!el || el.tagName !== "IMG")
        el = [...document.images].find(i => (i.currentSrc || i.src) === msg.url) || null;
      const c = openCard("Image", el && el.getBoundingClientRect ? el.getBoundingClientRect() : null);
      let res;
      try { res = el ? await analyzeImg(el) : await send({ type: "analyzeImage", url: msg.url || "" }); } catch (e) { res = fail(e); }
      return c.show(res);
    }
  }

  /* ---------- wiring ---------- */
  browser.runtime.onMessage.addListener(msg => {
    if (msg.type === "manualCheck") return manualCheck(msg).then(() => true);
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
