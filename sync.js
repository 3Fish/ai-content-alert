/* Delta sync of the BucketCache with a central server. Protocol: see SYNC.md.
 * Only content-hash keys ("t:" text, "i:" images) are synced. Local-only
 * entries (URL index, video URLs) never leave the device. Source addresses
 * (already reduced by sanitizeSourceUrl) are only sent when syncShareUrls is on.
 */
"use strict";

const SYNC_BATCH = 500;
const SYNC_SOURCES = new Set(["meta", "api", "local", "heuristic", "none"]);

/** Rejects anything from the server that does not look like one of our results. */
function validRemoteEntry(e) {
  if (!e || typeof e.k !== "string" || !/^[ti]:[a-z0-9-]{1,24}:[0-9a-f]{32}$/.test(e.k)) return false;
  if (typeof e.t !== "number" || !isFinite(e.t) || e.t > Date.now() + 86400000) return false;
  const v = e.v;
  if (!v || typeof v !== "object" || !SYNC_SOURCES.has(v.source)) return false;
  if (!(v.score === null || (Number.isInteger(v.score) && v.score >= 0 && v.score <= 100))) return false;
  return typeof v.detail === "string" && v.detail.length <= 2000;
}

async function syncNow(store, cfg) {
  if (!cfg.syncUrl) throw new Error("no sync server configured");
  const push = (await store.pendingChanges(e => cfg.syncHeuristic || e.v.source !== "heuristic"))
    .map(e => {
      const { shared, src, ...v } = e.v;
      if (cfg.syncShareUrls && src) v.src = src;
      return { k: e.k, v, t: e.t };
    });
  const maxT = push.reduce((m, e) => Math.max(m, e.t), store.meta.lastPushT);
  const headers = { "Content-Type": "application/json" };
  if (cfg.syncToken) headers.Authorization = "Bearer " + cfg.syncToken;

  let cursor = store.meta.cursor, pulled = 0, rejected = 0, off = 0;
  for (let round = 0; round < 200; round++) {
    const batch = push.slice(off, off + SYNC_BATCH);
    off += batch.length;
    const r = await fetch(cfg.syncUrl, {
      method: "POST", credentials: "omit", headers,
      // No client ID: uploads cannot be grouped per user by the protocol itself.
      body: JSON.stringify({ protocol: 1, cursor, push: batch })
    });
    if (!r.ok) throw new Error("sync server answered HTTP " + r.status);
    const j = await r.json();
    for (const e of j.pull || []) {
      if (!validRemoteEntry(e)) { rejected++; continue; }
      const v = { score: e.v.score, source: e.v.source, detail: e.v.detail, shared: true };
      if (await store.put(e.k, v, { t: e.t, remote: true })) pulled++;
    }
    cursor = j.cursor ?? cursor;
    if (off >= push.length && !j.more) break;
  }
  store.meta.lastPushT = maxT;
  store.meta.cursor = cursor;
  store.meta.lastSync = Date.now();
  await store.flush();
  await store.saveMeta();
  return { pushed: push.length, pulled, rejected };
}

if (typeof module !== "undefined") module.exports = { syncNow, validRemoteEntry };
