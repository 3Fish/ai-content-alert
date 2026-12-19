// ytlabel.js against real YouTube answers (saved Dec 2026, session data removed): catches changes in our parser.
// Whether YouTube itself still answers like this is checked by tests/live/ (weekly in GitHub Actions).
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path"), zlib = require("zlib"), vm = require("vm");
const { ROOT } = require("./helpers");

const YT = vm.runInNewContext(fs.readFileSync(path.join(ROOT, "ytlabel.js"), "utf8") + ";AISCAN_YT", {});
const DIR = path.join(__dirname, "fixtures", "youtube");
const load = f => JSON.parse(f.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(path.join(DIR, f))) : fs.readFileSync(path.join(DIR, f), "utf8"));

test("English watch data of a labelled video: 'Made with AI'", () => {
  const d = load("zJNCkxpwsuY.made-with-ai.en.json.gz");
  assert.equal(YT.labelInWatchData(d, "zJNCkxpwsuY"), "Made with AI");
  const s = YT.structure(d);
  assert.equal(s.howSections, 1);
  assert(s.primaryInfo);
});

test("the title badge alone is enough", () => {
  const d = load("zJNCkxpwsuY.made-with-ai.en.json.gz");
  for (const p of d.engagementPanels) delete p.engagementPanelSectionListRenderer;
  assert.equal(YT.labelInWatchData(d, "zJNCkxpwsuY"), "Made with AI");
});

test("automatic dubbing uses the same section, but is no AI label", () => {
  const d = load("-zM0ZJzOhQg.auto-dubbed.en.json.gz");
  assert.equal(YT.labelInWatchData(d, "-zM0ZJzOhQg"), null);
  assert.equal(YT.structure(d).howSections, 1, "the section is there, so a null is a real 'no label'");
});

test("German logged-in page (excerpt): trailing label 'Mit KI erstellt'", () => {
  assert.equal(YT.labelInWatchData(load("zJNCkxpwsuY.mit-ki-erstellt.de-excerpt.json"), "zJNCkxpwsuY"), "Mit KI erstellt");
});

test("an answer for another video is rejected", () => {
  assert.throws(() => YT.labelInWatchData(load("zJNCkxpwsuY.made-with-ai.en.json.gz"), "-zM0ZJzOhQg"), /another video/);
});

test("request: English, the given video, a client version", () => {
  const b = JSON.parse(YT.requestBody("abc"));
  assert.equal(b.videoId, "abc");
  assert.equal(b.context.client.hl, "en");
  assert.equal(b.context.client.clientName, "WEB");
  assert.match(b.context.client.clientVersion, /^\d+\.\d{8}\.\d{2}\.\d{2}$/);
});
