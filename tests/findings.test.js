// "Findings only" is the default: pages show badges only for AI findings, not a page full of "AI ?".
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { JSDOM } = require("jsdom");
const { ROOT } = require("./helpers");

const tick = () => new Promise(r => setTimeout(r, 20));
const para = n => `<p id="p${n}">` + `Paragraph ${n} has enough words to be checked on its own by the add-on. `.repeat(8) + "</p>";

/** A page with three paragraphs; the background answers per paragraph. stored = what storage.local holds. */
async function page(stored, answers) {
  const dom = new JSDOM(`<body>${para(1)}${para(2)}${para(3)}</body>`,
    { url: "https://example.org/", runScripts: "dangerously", pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  w.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(el) { queueMicrotask(() => this.cb([{ isIntersecting: true, target: el }])); }
    unobserve() {} disconnect() {}
  };
  w.browser = {
    storage: { local: { get: async d => Object.assign({}, d, { scanImages: false, scanVideos: false }, stored) },
      onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: "t" }), onMessage: { addListener() {} },
      sendMessage: async msg => answers[/Paragraph (\d)/.exec(msg.text)[1]] }
  };
  w.console.info = () => {};
  for (const f of ["defaults.js", "content.js"]) {
    const sc = doc.createElement("script");
    sc.textContent = fs.readFileSync(path.join(ROOT, f), "utf8");
    doc.head.append(sc);
  }
  for (let i = 0; i < 4; i++) await tick();
  return { w, badgeOf: n => doc.querySelector(`#p${n} aiscan-badge`) };
}

const answers = {
  1: { score: null, source: "local", detail: "below threshold" },   // AI ?
  2: { score: 91, source: "local", detail: "flagged" },               // finding
  3: { score: 40, source: "api", detail: "remote detector, unclear" } // below findingsMinScore
};

test("defaults: 'findings only' is on", () => {
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "defaults.js"), "utf8") + ";this.D = AISCAN_DEFAULTS;", ctx);
  assert.equal(ctx.D.findingsOnly, true);
  assert.equal(ctx.D.findingsMinScore, 70);
});

test("with default settings only findings get a badge", async () => {
  const p = await page({}, answers);
  try {
    assert.equal(p.badgeOf(1), null, "AI ? is not shown");
    assert.equal(p.badgeOf(2).textContent, "AI 91%L");
    assert.equal(p.badgeOf(3), null, "a score below the findings threshold is not shown");
  } finally { p.w.close(); }
});

test("someone who switched 'findings only' off keeps every badge", async () => {
  const p = await page({ findingsOnly: false }, answers);
  try {
    assert.equal(p.badgeOf(1).textContent, "AI ?L");
    assert.equal(p.badgeOf(2).textContent, "AI 91%L");
    assert.equal(p.badgeOf(3).textContent, "AI 40%A");
  } finally { p.w.close(); }
});
