// Right-click "Check … for AI": the content script checks the selection or image and shows a result card.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path");
const { JSDOM } = require("jsdom");
const { ROOT } = require("./helpers");

const tick = () => new Promise(r => setTimeout(r, 20));
const LONG = "Erster Absatz mit genug Wörtern für eine Prüfung durch das Modell. ".repeat(4) +
  "\n\nZweiter Absatz, ebenfalls lang genug, damit der Text über vierhundert Zeichen kommt. ".repeat(3);

/** A page; answers(msg) is the background. stored = storage.local contents. */
async function page(stored, answers) {
  const dom = new JSDOM(`<body><p id="p">${LONG.replace(/\n\n/g, "</p><p>")}</p><img id="img" src="https://example.org/a.jpg"></body>`,
    { url: "https://example.org/", runScripts: "dangerously", pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  const sent = [];
  let onMessage = null;
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.browser = {
    storage: { local: { get: async d => Object.assign({}, d, { scanText: false, scanImages: false, scanVideos: false }, stored) },
      onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: "t" }), onMessage: { addListener: f => { onMessage = f; } },
      sendMessage: async msg => { sent.push(msg); return answers(msg); } }
  };
  w.console.info = () => {};
  for (const f of ["defaults.js", "content.js"]) {
    const sc = doc.createElement("script");
    sc.textContent = fs.readFileSync(path.join(ROOT, f), "utf8");
    doc.head.append(sc);
  }
  for (let i = 0; i < 3; i++) await tick();
  const card = () => {
    const host = doc.querySelector("aiscan-card");
    return host && host.shadowRoot;
  };
  const select = text => {
    // The selection as Firefox gives it: the page text, with line breaks between paragraphs.
    w.getSelection = () => ({ toString: () => text, rangeCount: 0 });
  };
  return { w, doc, sent, card, select, check: async m => { await onMessage(m); await tick(); } };
}

const finding = { score: 91, source: "local", detail: "Checked on your device (German, mmBERT)." };

test("selected text: checked even on a disabled site and with 'findings only'; result card shows score and details", async () => {
  const p = await page({ disabledHosts: ["example.org"], findingsOnly: true }, () => finding);
  try {
    p.select(LONG);
    await p.check({ type: "manualCheck", what: "text", text: "flattened text from the menu" });
    const msg = p.sent.find(m => m.type === "analyzeText");
    assert.equal(msg.text, LONG.trim(), "the page selection (with paragraph breaks) is checked, not the menu's copy");
    const c = p.card();
    assert.ok(c, "a result card is shown");
    assert.equal(c.querySelector("aiscan-badge").textContent, "AI 91%L");
    assert.match(c.textContent, /likely AI \(checked on your device\)/);
    assert.match(c.textContent, /mmBERT/);
  } finally { p.w.close(); }
});

test("selected text: falls back to the menu's text when the page selection is gone", async () => {
  const p = await page({}, () => finding);
  try {
    p.select("");
    await p.check({ type: "manualCheck", what: "text", text: LONG });
    assert.ok(p.sent.find(m => m.type === "analyzeText" && m.text.startsWith("Erster Absatz")));
  } finally { p.w.close(); }
});

test("too short a selection is not checked: AI –, nothing sent", async () => {
  const p = await page({}, () => finding);
  try {
    p.select("Nur ein kurzer Satz.");
    await p.check({ type: "manualCheck", what: "text", text: "Nur ein kurzer Satz." });
    assert.equal(p.sent.filter(m => m.type === "analyzeText").length, 0);
    assert.equal(p.card().querySelector("aiscan-badge").textContent, "AI –");
    assert.match(p.card().textContent, /too short/i);
  } finally { p.w.close(); }
});

test("a selection under 400 characters is checked, with a warning that short texts are less reliable", async () => {
  const p = await page({}, () => ({ score: null, source: "local", rawScore: 30, detail: "Model score: 30% — below the 80% needed." }));
  try {
    const text = "Ein mittellanger Text. ".repeat(10);
    p.select(text);
    await p.check({ type: "manualCheck", what: "text", text });
    assert.equal(p.sent.filter(m => m.type === "analyzeText").length, 1);
    assert.equal(p.card().querySelector("aiscan-badge").textContent, "AI ?L");
    assert.match(p.card().textContent, /shorter than 400 characters/);
    assert.match(p.card().textContent, /does not mean human-made/);
  } finally { p.w.close(); }
});

test("image: the clicked image is checked and the card shows the result", async () => {
  const p = await page({}, m => m.type === "analyzeImage" ? { score: 97, source: "local", detail: "image model" } : null);
  try {
    await p.check({ type: "manualCheck", what: "image", url: "https://example.org/a.jpg" });
    assert.ok(p.sent.find(m => m.type === "analyzeImage" && m.url === "https://example.org/a.jpg"));
    assert.equal(p.card().querySelector("aiscan-badge").textContent, "AI 97%L");
  } finally { p.w.close(); }
});

test("only one card at a time; Escape and the close button remove it", async () => {
  const p = await page({}, () => finding);
  try {
    p.select(LONG);
    await p.check({ type: "manualCheck", what: "text", text: LONG });
    await p.check({ type: "manualCheck", what: "text", text: LONG });
    assert.equal(p.doc.querySelectorAll("aiscan-card").length, 1);
    p.doc.dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "Escape" }));
    assert.equal(p.doc.querySelector("aiscan-card"), null);
    await p.check({ type: "manualCheck", what: "text", text: LONG });
    p.card().querySelector("button.close").click();
    assert.equal(p.doc.querySelector("aiscan-card"), null);
  } finally { p.w.close(); }
});

test("while the check runs, the card says so", async () => {
  let release;
  const p = await page({}, () => new Promise(r => { release = () => r(finding); }));
  try {
    p.select(LONG);
    const done = p.check({ type: "manualCheck", what: "text", text: LONG });
    await tick();
    assert.equal(p.card().querySelector("aiscan-badge").textContent, "AI …");
    release();
    await done;
    assert.equal(p.card().querySelector("aiscan-badge").textContent, "AI 91%L");
  } finally { p.w.close(); }
});
