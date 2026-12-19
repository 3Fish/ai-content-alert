// LIVE check against YouTube: does the AI label detection still work with YouTube as it is today?
// Not part of `npm test` (needs the network). Run: cd tests && npm run test:live
// Runs weekly in GitHub Actions (.github/workflows/youtube-label-check.yml), which opens an issue when it fails.
//
// The videos below are public. If one is deleted or its label changes, replace it with another video whose
// description shows "How this content was made" → "Made with AI" (or, for the controls, the stated case).
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path"), vm = require("vm");

const YT = vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "..", "ytlabel.js"), "utf8") + ";AISCAN_YT", {});

const VIDEOS = [
  { id: "zJNCkxpwsuY", label: "Made with AI", why: "labelled by YouTube (found by Dirk, Dec 2026)" },
  { id: "-zM0ZJzOhQg", label: null, section: true, why: "automatic dubbing: same section, no AI label" },
  { id: "dQw4w9WgXcQ", label: null, why: "music video from 2009, no AI label" }
];

async function watchData(id) {
  // Same request as content.js, with the built-in fallback client version, so an outdated constant is noticed too.
  const r = await fetch("https://www.youtube.com" + YT.ENDPOINT, {
    method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0" },
    body: YT.requestBody(id)
  });
  assert.equal(r.status, 200, `YouTube answered HTTP ${r.status} for ${id} (endpoint or client version ${YT.CLIENT_VERSION} rejected?)`);
  return r.json();
}

for (const v of VIDEOS) {
  test(`${v.id}: ${v.why}`, async () => {
    const d = await watchData(v.id);
    const s = YT.structure(d);
    assert(s.primaryInfo && s.descriptionPanels > 0,
      `No video details for ${v.id}: the video may be gone (replace it in VIDEOS) or YouTube changed its watch data format.`);
    const label = YT.labelInWatchData(d, v.id);
    if (v.label) {
      assert.equal(label, v.label, `Label not found for ${v.id}. "How this was made" sections found: ${s.howSections}. ` +
        "Either YouTube changed the format (fix ytlabel.js) or the video lost its label (replace it).");
    } else {
      assert.equal(label, null, `${v.id} should have no AI label, but "${label}" was found.`);
    }
    if (v.section) assert(s.howSections > 0, `The "How this was made" section is no longer found for ${v.id}: format changed?`);
  });
}
