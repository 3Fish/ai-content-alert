// remote.js: request building, answer parsing, validation, routing, cache tags.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { ROOT, startServer } = require("./helpers");
const R = require(path.join(ROOT, "remote.js"));

let srv;
before(async () => {
  srv = await startServer((req, body, res, send) => {
    if (req.url === "/num") return send(200, { result: { ai_probability: 0.93 } });
    if (req.url === "/pct") return send(200, { human: 20 });
    if (req.url === "/hf") return send(200, [[{ label: "LABEL_1", score: 0.8 }, { label: "LABEL_0", score: 0.2 }]]);
    if (req.url === "/par") return send(200, { labels: ["fake", "real"], scores: [0.3, 0.7] });
    if (req.url === "/map") return send(200, { AI: 0.6, Human: 0.4 });
    if (req.url === "/err") return send(401, { error: { message: "bad token" } });
    if (req.url === "/range") return send(200, { p: 5 });
    if (req.url === "/html") { res.writeHead(200); return res.end("<html>"); }
    if (req.url === "/slow") return setTimeout(() => send(200, { x: 1 }), 2500);
    if (req.url.startsWith("/get")) return send(200, { score: 0.5 });
    send(404, {});
  });
});
after(() => srv.close());

const D = o => R.validateRemoteDetector(Object.assign({ id: "t1", name: "T", url: srv.base + "/num" }, o), 0);
const BLOB = () => new Blob([new Uint8Array([255, 216, 255, 1, 2, 3])], { type: "image/jpeg" });

test("number at a path, JSON body escaping, headers", async () => {
  const d = D({ scorePath: "result.ai_probability", headers: "Authorization: Bearer abc" });
  const o = await R.remoteCall(d, { text: 'He said "hi"\nbye' });
  assert.equal(Math.round(o.p * 100), 93);
  const last = srv.last();
  assert.deepEqual(JSON.parse(last.body), { text: 'He said "hi"\nbye' });
  assert.equal(last.headers.authorization, "Bearer abc");
  assert.equal(last.headers["content-type"], "application/json");
  assert.equal(last.headers.cookie, undefined);
  assert.equal(R.remoteResult(d, o).score, 93);
  assert.equal(R.remoteResult(d, o).source, "api");
});

test("'show % from' turns low scores into AI ? with the raw score", async () => {
  const d = D({ scorePath: "result.ai_probability", flagAt: 95 });
  const r = R.remoteResult(d, await R.remoteCall(d, { text: "x" }));
  assert.equal(r.score, null);
  assert.equal(r.rawScore, 93);
  assert.match(r.detail, /does not mean a person made it/);
});

test("percent scale and 'value means human' invert", async () => {
  const o = await R.remoteCall(D({ url: srv.base + "/pct", scorePath: "$.human", scoreScale: 100, scoreMeans: "human" }), { text: "x" });
  assert.equal(Math.round(o.p * 100), 80);
});

test("label list formats", async () => {
  let o = await R.remoteCall(D({ url: srv.base + "/hf", body: '{"inputs": {{text}}}', responseFormat: "labels", labels: "label_1" }), { text: "x" });
  assert.equal(Math.round(o.p * 100), 80);
  assert.deepEqual(JSON.parse(srv.last().body), { inputs: "x" });
  o = await R.remoteCall(D({ url: srv.base + "/par", responseFormat: "labels", labels: "real", scoreMeans: "human" }), { text: "x" });
  assert.equal(Math.round(o.p * 100), 30);
  o = await R.remoteCall(D({ url: srv.base + "/map", responseFormat: "labels", labels: "ai" }), { text: "x" });
  assert.equal(Math.round(o.p * 100), 60);
  await assert.rejects(R.remoteCall(D({ url: srv.base + "/hf", responseFormat: "labels", labels: "AI" }), { text: "x" }),
    /not in the answer \(found: LABEL_1, LABEL_0\)/);
});

test("errors: HTTP status, non-JSON, timeout, out-of-range score", async () => {
  await assert.rejects(R.remoteCall(D({ url: srv.base + "/err" }), { text: "x" }), /HTTP 401: bad token/);
  await assert.rejects(R.remoteCall(D({ url: srv.base + "/html" }), { text: "x" }), /not JSON/);
  await assert.rejects(R.remoteCall(D({ url: srv.base + "/slow", timeoutSec: 1 }), { text: "x" }), /no answer within 1 s/);
  await assert.rejects(R.remoteCall(D({ url: srv.base + "/range", scorePath: "p" }), { text: "x" }), /outside 0–100/);
});

test("GET with URL placeholder and form body", async () => {
  await R.remoteCall(D({ url: srv.base + "/get?q={{text}}", method: "GET", body: "", scorePath: "score" }), { text: "a b&c" });
  assert.equal(srv.last().url, "/get?q=a%20b%26c");
  assert.equal(srv.last().method, "GET");
  await R.remoteCall(D({ bodyType: "form", body: "content={{text}}\nlang=en", scorePath: "result.ai_probability" }), { text: "a&b" });
  assert.equal(srv.last().body.toString(), "content=a%26b&lang=en");
});

test("image uploads: multipart, raw, base64 / data URL / image URL in JSON", async () => {
  await R.remoteCall(D({ media: "image", bodyType: "multipart", body: "file={{image}}\nmodel=x", scorePath: "result.ai_probability" }), { blob: BLOB() });
  assert.match(srv.last().headers["content-type"], /multipart\/form-data/);
  assert.match(srv.last().body.toString("latin1"), /filename="image.jpg"/);
  await R.remoteCall(D({ media: "image", bodyType: "raw", body: "", url: srv.base + "/hf", responseFormat: "labels", labels: "LABEL_1" }), { blob: BLOB() });
  assert.equal(srv.last().headers["content-type"], "image/jpeg");
  assert.equal(srv.last().body.length, 6);
  await R.remoteCall(D({ media: "image", body: '{"img": "{{image_data_url}}", "u": "{{image_url}}"}', scorePath: "result.ai_probability" }),
    { blob: BLOB(), imageUrl: "https://x.org/a.jpg" });
  const j = JSON.parse(srv.last().body);
  assert.equal(j.img, "data:image/jpeg;base64," + Buffer.from([255, 216, 255, 1, 2, 3]).toString("base64"));
  assert.equal(j.u, "https://x.org/a.jpg");
});

test("validation", () => {
  const bad = (o, re) => assert.throws(() => D(o), re);
  bad({ url: "http://example.com/x" }, /https/);
  D({ url: "http://192.168.1.5:8000/x" });
  D({ url: "http://gpu-box:8000/x" });
  bad({ body: '{"text": {{txt}}}' }, /unknown placeholder/);
  bad({ body: '{"text": {{text}},}' }, /not valid JSON/);
  bad({ body: '{"a": 1}' }, /must contain \{\{text\}\}/);
  bad({ media: "image" }, /\{\{text\}\} only works/);
  bad({ media: "image", body: '{"f": "{{image}}"}' }, /only works with body type multipart/);
  bad({ responseFormat: "labels", labels: "" }, /name the label/);
  bad({ headers: "nocolon" }, /Name: value/);
  bad({ id: "Bad ID" }, /ID must/);
  bad({ body: '{"t":"{{text}}","i":"{{image_url}}"}' }, /image placeholders/);
  bad({ method: "GET", bodyType: "raw" }, /GET requests have no body/);
  assert.deepEqual(R.remoteImageNeeds(D({ media: "image", body: '{"u":"{{image_url}}"}' })), { bytes: false, url: true });
});

test("routing: first enabled match by media and language", () => {
  const list = [D({ id: "a", languages: ["de"] }), D({ id: "b", enabled: false }), D({ id: "c", languages: ["*"] }),
    D({ id: "i", media: "image", bodyType: "raw", body: "" })];
  assert.equal(R.remoteDetectorFor(list, "text", "de").id, "a");
  assert.equal(R.remoteDetectorFor(list, "text", "en").id, "c");
  assert.equal(R.remoteDetectorFor(list, "text", "de-at").id, "a");
  assert.equal(R.remoteDetectorFor(list, "image").id, "i");
  assert.equal(R.remoteDetectorFor([], "text", "en"), null);
});

test("cache tags ignore headers, change with settings, fit the sync key format", async () => {
  const t1 = await R.remoteTag(D({ headers: "A: 1" })), t2 = await R.remoteTag(D({ headers: "A: 2" })), t3 = await R.remoteTag(D({ flagAt: 50 }));
  assert.equal(t1, t2);
  assert.notEqual(t1, t3);
  assert.match(t1, /^[a-z0-9-]{1,24}$/);
});

test("consent needed: website content always, browsing activity only for image addresses", () => {
  assert.deepEqual(R.remoteConsentNeeded(D({})), ["websiteContent"]);
  assert.deepEqual(R.remoteConsentNeeded(D({ media: "image", bodyType: "raw", body: "" })), ["websiteContent"]);
  assert.deepEqual(R.remoteConsentNeeded(D({ media: "image", body: '{"u":"{{image_url}}"}' })), ["websiteContent", "browsingActivity"]);
  assert.deepEqual(R.remoteConsentNeededAll([D({ enabled: false, media: "image", body: '{"u":"{{image_url}}"}' }), D({})]), ["websiteContent"]);
  assert.deepEqual(R.remoteConsentNeededAll([]), []);
});

test("every preset is valid once a URL is filled in", () => {
  for (const p of R.REMOTE_PRESETS) {
    const { urlHint, ...set } = p.set;
    R.validateRemoteDetector(Object.assign({}, set, { id: "p", url: urlHint }), 0);
  }
});
