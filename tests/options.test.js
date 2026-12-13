// options.html + options.js in jsdom: remote detector templates, validation, Test button, Save.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path");
const { JSDOM } = require("jsdom");
const { ROOT } = require("./helpers");

const tick = () => new Promise(r => setTimeout(r, 20));

test("add a detector from a template, test it and save it", async () => {
  const html = fs.readFileSync(path.join(ROOT, "options.html"), "utf8").replace(/<script src="[^"]+"><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "dangerously" });
  const w = dom.window;
  const store = {};
  const requested = [];
  let granted = [];
  w.browser = {
    storage: { local: { get: async d => Object.assign({}, d, store), set: async o => { Object.assign(store, o); } }, onChanged: { addListener() {} } },
    permissions: {
      request: async p => { requested.push(p); granted = granted.concat(p.data_collection); return true; },
      getAll: async () => ({ permissions: [], origins: [], data_collection: granted }),
      onAdded: { addListener() {} }, onRemoved: { addListener() {} }
    },
    runtime: { sendMessage: async m => m.type === "modelStatus" ? {}
      : m.type === "testRemote" ? { ok: true, score: 42, shown: 42, summary: "s", raw: "{}" } : null }
  };
  w.setInterval = () => 0;
  w.confirm = () => true;
  // Real <script> elements, so top-level const declarations are shared as in the browser.
  for (const f of ["defaults.js", "remote.js", "options.js"]) {
    const sc = w.document.createElement("script");
    sc.textContent = fs.readFileSync(path.join(ROOT, f), "utf8");
    w.document.body.append(sc);
  }
  await tick();
  const $ = s => w.document.querySelector(s);

  const sel = $("#remotePreset");
  assert.equal(sel.options.length, 6);
  sel.value = "hf-text";
  sel.dispatchEvent(new w.Event("change"));
  const card = $("#remoteDetectors .rd");
  assert.equal(card.querySelector(".f-body").value, '{"inputs": "{{text}}"}');

  $("#save").click(); await tick();
  assert.match($("#saved").textContent, /Not saved: .*URL/);

  card.querySelector(".f-url").value = "http://localhost:8080/predict";
  card.querySelector(".f-name").value = "Local RoBERTa";
  card.querySelector(".f-headers").value = "Authorization: Bearer xyz";
  card.querySelector(".test").click(); await tick();
  assert.match(card.querySelector(".res").textContent, /Works: AI 42%/);

  $("#save").click(); await tick();
  assert.equal($("#saved").textContent, "Saved.");
  assert.equal(requested.length, 0, "a disabled detector needs no consent");
  // The "line breaks" checkbox shows the default and is saved per text model.
  assert.equal($('#textModels .tm[data-id="de-mmbert"] .f-joinLines').checked, true);
  assert.equal($('#textModels .tm[data-id="en-fakespot"] .f-joinLines').checked, false);
  assert.deepEqual(store.textModels.map(m => m.joinLines), [false, true]);

  // Enabling an image detector that sends image addresses asks for both permissions on Save.
  sel.value = "image-json-b64";
  sel.dispatchEvent(new w.Event("change"));
  const img = w.document.querySelectorAll("#remoteDetectors .rd")[1];
  img.querySelector(".f-url").value = "https://img.example/detect";
  img.querySelector(".f-body").value = '{"image": "{{image_base64}}", "u": "{{image_url}}"}';
  img.querySelector(".f-enabled").checked = true;
  $("#save").click(); await tick();
  assert.deepEqual(requested, [{ data_collection: ["websiteContent", "browsingActivity"] }]);
  assert.equal($("#saved").textContent, "Saved.");
  assert.equal($("#consentBox").hidden, true);
  const d = store.remoteDetectors[0];
  assert.equal(d.id, "r-local-roberta");
  assert.equal(d.responseFormat, "labels");
  assert.equal(d.headers, "Authorization: Bearer xyz");
  assert.equal(d.enabled, false, "templates start switched off");
  for (const k of ["pangramKey", "gptzeroKey", "textProvider", "imageProvider", "sightengineUser", "sightengineSecret"])
    assert(!(k in store), k + " should no longer be saved");
});
