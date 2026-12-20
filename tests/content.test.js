// content.js in jsdom: YouTube's own "Made with AI" label on videos.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path");
const { JSDOM } = require("jsdom");
const { ROOT } = require("./helpers");

const tick = () => new Promise(r => setTimeout(r, 20));

// Watch data as YouTube's youtubei/v1/next returns it in English (shapes seen Dec 2026).
const watchData = (id, header, badge) => ({
  currentVideoEndpoint: { watchEndpoint: { videoId: id } },
  engagementPanels: [{ engagementPanelSectionListRenderer: { content: { structuredDescriptionContentRenderer: { items: [
    header ? { howThisWasMadeSectionViewModel: { sectionTitle: { content: "How this was made" }, bodyHeader: { content: header },
      bodyText: { content: "…" } } } : { videoDescriptionHeaderRenderer: {} }
  ] } } } }],
  contents: { twoColumnWatchNextResults: { results: { results: { contents: [{ videoPrimaryInfoRenderer: {
    badges: badge ? [{ metadataBadgeRenderer: { label: "AI", accessibilityData: { label: badge } } }] : undefined } }] } },
    secondaryResults: { secondaryResults: { results: [{ title: "Made with AI" }] } } } }
});

async function youtubePage(id, data, stored = { findingsOnly: false }) {
  const dom = new JSDOM(`<body><ytd-watch-flexy video-id="${id}"><div id="desc"></div><video></video></ytd-watch-flexy></body>`,
    { url: "https://www.youtube.com/watch?v=" + id, runScripts: "dangerously", pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  const requests = [];
  w.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, init, body });
    const d = data[body.videoId];
    if (d instanceof Error) throw d;
    return { ok: true, json: async () => d || watchData(body.videoId) };
  };
  w.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(el) { queueMicrotask(() => this.cb([{ isIntersecting: true, target: el }])); }
    unobserve() {} disconnect() {}
  };
  w.browser = {
    storage: { local: { get: async d => Object.assign({}, d, { scanText: false, scanImages: false, scanVideos: true }, stored) },
      onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: "t" }), sendMessage: async () => null, onMessage: { addListener() {} } }
  };
  w.console.info = () => {};
  for (const f of ["defaults.js", "ytlabel.js", "content.js"]) {
    const sc = doc.createElement("script");
    sc.textContent = fs.readFileSync(path.join(ROOT, f), "utf8");
    doc.head.append(sc);
  }
  for (let i = 0; i < 4; i++) await tick();
  return { w, doc, requests, badge: () => doc.querySelector("#aiscan-layer aiscan-badge") };
}

test("YouTube page data in English: 'Made with AI' gives an M badge in any UI language", async () => {
  const p = await youtubePage("abc", { abc: watchData("abc", "Made with AI", "AI: Content was made with AI") });
  assert.equal(p.badge().textContent, "AI 90%M");
  assert.match(p.badge().title, /“Made with AI” \(YouTube's page data\)/);
  const req = p.requests[0];
  assert.equal(req.url, "https://www.youtube.com/youtubei/v1/next?prettyPrint=false");
  assert.equal(req.init.credentials, "omit");
  assert.equal(req.body.context.client.hl, "en");
  assert.equal(req.body.videoId, "abc");
  p.w.close();
});

test("YouTube label is shown with the default 'findings only'; an unlabelled video gets no badge", async () => {
  const p = await youtubePage("abc", { abc: watchData("abc", "Made with AI") }, {});
  try { assert.equal(p.badge().textContent, "AI 90%M"); } finally { p.w.close(); }
  const q = await youtubePage("abc", { abc: watchData("abc", "Auto-dubbed") }, {});
  try { assert.equal(q.badge(), null); } finally { q.w.close(); }
});

test("YouTube page data: auto-dubbing, a recommendation titled 'Made with AI', or an answer for another video are no label", async () => {
  for (const data of [watchData("abc", "Auto-dubbed"), watchData("abc"), watchData("xyz", "Made with AI")]) {
    const p = await youtubePage("abc", { abc: data });
    assert.equal(p.badge().textContent, "AI ▶");
    p.w.close();
  }
  // The title badge alone is enough.
  const p = await youtubePage("abc", { abc: watchData("abc", null, "AI: Content was made with AI") });
  assert.equal(p.badge().textContent, "AI 90%M");
  p.w.close();
});

test("YouTube: 'Mit KI erstellt' gives an M badge; auto-dubbing, a stale description or a new video do not", async () => {
  const dom = new JSDOM(`<body><ytd-watch-flexy video-id="abc"><div id="desc"></div><video></video></ytd-watch-flexy></body>`,
    { url: "https://www.youtube.com/watch?v=abc", runScripts: "dangerously", pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  const intervals = [];
  w.setInterval = fn => { intervals.push(fn); return intervals.length; };
  w.clearInterval = id => { intervals[id - 1] = null; };
  let now = 1e12;
  w.Date.now = () => now;
  const later = async ms => { now += ms; intervals.forEach(f => f && f()); await tick(); };
  w.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(el) { queueMicrotask(() => this.cb([{ isIntersecting: true, target: el }])); }
    unobserve() {} disconnect() {}
  };
  w.browser = {
    storage: { local: { get: async d => Object.assign({}, d, { scanText: false, scanImages: false, scanVideos: true, findingsOnly: false }) },
      onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: "t" }), sendMessage: async () => null, onMessage: { addListener() {} } }
  };
  w.fetch = async () => { throw new Error("offline"); }; // page data unavailable: the visible page is the fallback
  w.console.info = () => {};
  for (const f of ["defaults.js", "ytlabel.js", "content.js"]) {
    const sc = doc.createElement("script");
    sc.textContent = fs.readFileSync(path.join(ROOT, f), "utf8");
    doc.head.append(sc);
  }
  await tick(); await tick();
  const badge = () => doc.querySelector("#aiscan-layer aiscan-badge");
  // As YouTube renders it (Dec 2026): title "Wie wurde dieser Inhalt erstellt?", the label as trailing text with a chevron icon.
  const item = label => {
    const el = doc.createElement("yt-list-item-view-model");
    el.innerHTML = `<div class="ytListItemViewModelTitleWrapper"><span class="ytAttributedStringHost ytListItemViewModelTitle">Wie wurde dieser Inhalt erstellt?</span></div>` +
      `<span class="ytAttributedStringHost">${label}<span><img alt=""></span></span>`;
    doc.getElementById("desc").append(el);
    return el;
  };
  assert.equal(badge().textContent, "AI ▶", "no frame yet: play prompt");

  item("Auto-dubbed");
  item("Song: Made with AI and love");
  await later(4000);
  assert.equal(badge().textContent, "AI ▶", "auto-dubbing is not an AI label for the video");

  const label = item("Mit KI erstellt");
  await later(1500);
  assert.equal(badge().textContent, "AI 90%M");
  assert.match(badge().title, /site labels this as made with AI/);
  assert.match(badge().title, /not a check by this add-on/);

  // A later frame result does not replace the label.
  await later(1500);
  assert.equal(badge().textContent, "AI 90%M");

  // YouTube switches to another video in place; the description still belongs to the old one.
  w.history.pushState({}, "", "/watch?v=def");
  await later(1500);
  assert.equal(badge().textContent, "AI ▶", "the old video's label must not stay");
  badge().click();
  const card = doc.querySelector("aiscan-card").shadowRoot;
  assert.doesNotMatch(card.textContent, /Mit KI erstellt/, "the card does not explain the previous video");
  await later(4000);
  assert.equal(badge().textContent, "AI ▶", "stale description (video-id still abc) is ignored");

  // The page catches up: new video, no label.
  doc.querySelector("ytd-watch-flexy").setAttribute("video-id", "def");
  label.remove();
  await later(1500);
  assert.equal(badge().textContent, "AI ▶");
  item("Made with AI");
  await later(1500);
  assert.equal(badge().textContent, "AI 90%M");
  w.close();
});
