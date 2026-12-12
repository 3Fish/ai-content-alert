#!/usr/bin/env node
/* Reference sync server for AI Content Badges — protocol v1 (see ../SYNC.md).
 * No dependencies. Stores everything in one JSON file. Meant as a starting
 * point and for testing, not for many users.
 *
 *   PORT=8787 TOKEN=secret DATA=./aiscan-sync.json node sync-server.js
 */
"use strict";
const http = require("http");
const fs = require("fs");

const PORT = Number(process.env.PORT || 8787);
const TOKEN = process.env.TOKEN || "";
const DATA = process.env.DATA || "./aiscan-sync.json";
const PAGE = 1000;
const KEY_RE = /^[ti]:[a-z0-9-]{1,24}:[0-9a-f]{32}$/;

// entries: key -> { k, v, t, seq, srcs: [up to 20 source addresses, never sent back out] }
let db = { seq: 0, entries: {} };
try { db = JSON.parse(fs.readFileSync(DATA, "utf8")); } catch (e) { /* new store */ }
let saveTimer = null;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFileSync(DATA + ".tmp", JSON.stringify(db)) || fs.renameSync(DATA + ".tmp", DATA), 500);
};

function valid(e) {
  return e && KEY_RE.test(e.k) && typeof e.t === "number" && e.t <= Date.now() + 86400000 &&
    e.v && typeof e.v === "object" && typeof e.v.source === "string" && typeof e.v.detail === "string" &&
    e.v.detail.length <= 2000 && (e.v.score === null || (Number.isInteger(e.v.score) && e.v.score >= 0 && e.v.score <= 100));
}

function handleSync(body, res) {
  if (body.protocol !== 1) return send(res, 400, { error: "bad request" });
  let accepted = 0;
  for (const e of Array.isArray(body.push) ? body.push.slice(0, 1000) : []) {
    if (!valid(e)) continue;
    const cur = db.entries[e.k];
    const srcs = cur && cur.srcs ? cur.srcs : [];
    if (typeof e.v.src === "string" && /^https?:\/\/[^?#\s]{4,300}$/.test(e.v.src) && !srcs.includes(e.v.src) && srcs.length < 20) {
      srcs.push(e.v.src);
      if (cur) { cur.srcs = srcs; accepted++; }
    }
    if (cur && cur.t >= e.t) continue; // last writer wins
    db.entries[e.k] = { k: e.k, v: { score: e.v.score, source: e.v.source, detail: e.v.detail }, t: e.t, seq: ++db.seq, srcs };
    accepted++;
  }
  if (accepted) save();

  const since = Number.isInteger(body.cursor) ? body.cursor : 0;
  const newer = Object.values(db.entries).filter(e => e.seq > since).sort((a, b) => a.seq - b.seq);
  const page = newer.slice(0, PAGE);
  const cursor = page.length ? page[page.length - 1].seq : Math.max(since, 0);
  send(res, 200, {
    cursor,
    more: newer.length > PAGE,
    pull: page.map(({ k, v, t }) => ({ k, v, t })) // source addresses stay on the server
  });
}

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
}

http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "POST" });
    return res.end();
  }
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  if (TOKEN && req.headers.authorization !== "Bearer " + TOKEN) return send(res, 401, { error: "unauthorized" });
  let size = 0;
  const chunks = [];
  req.on("data", c => { size += c.length; if (size > 5e6) req.destroy(); else chunks.push(c); });
  req.on("end", () => {
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) { return send(res, 400, { error: "invalid JSON" }); }
    handleSync(body, res);
  });
}).listen(PORT, () => console.log(`AI badge sync server on :${PORT}, data in ${DATA}`));
