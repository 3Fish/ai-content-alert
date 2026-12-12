/* Persistent result cache modelled on java.util.HashMap, stored in IndexedDB.
 *
 *   - String.hashCode() style 32-bit key hash, spread with h ^ (h >>> 16)
 *   - power-of-two table, bucket index = spread(hash) & (capacity - 1)
 *   - separate chaining: each bucket is a list of entries
 *   - resize at load factor 0.75: capacity doubles and every bucket j splits
 *     into j ("lo") and j + oldCapacity ("hi") by testing (hash & oldCapacity)
 *
 * Each bucket is one IndexedDB record, so a bucket is the unit that is
 * loaded, written and (for sync) compared via its digest.
 *
 * Entry: { k: key, h: hash, v: value, t: updatedAt ms, l: local-only, r: came from server }
 */
"use strict";

class BucketCache {
  constructor(opts = {}) {
    this.dbName = opts.dbName || "aiscan-cache";
    this.loadFactor = opts.loadFactor || 0.75;
    this.initialCapacity = opts.initialCapacity || 64;
    this.maxEntries = opts.maxEntries || 50000;
    this.ttlMs = opts.ttlMs || 30 * 24 * 3600 * 1000;
    this.flushDelayMs = opts.flushDelayMs ?? 1000;
    this.db = null;
    this.meta = null;            // { capacity, size, clientId, lastPushT, cursor, lastSync }
    this.table = [];             // index -> entries[] (undefined = not loaded yet)
    this.dirty = new Set();      // bucket indexes to write
    this.flushTimer = null;
    this.lock = Promise.resolve(); // serialises mutations (resize must not interleave)
  }

  /* ---------- hashing (java.util.HashMap semantics) ---------- */
  static hashCode(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
    return h;
  }
  static spread(h) { return (h ^ (h >>> 16)) | 0; }
  indexFor(h) { return BucketCache.spread(h) & (this.meta.capacity - 1); }

  /* ---------- IndexedDB plumbing ---------- */
  static req(r) {
    return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  }
  static done(tx) {
    return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
  }

  async open() {
    if (this.db) return this;
    const r = indexedDB.open(this.dbName, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("buckets", { keyPath: "i" });
      r.result.createObjectStore("meta");
    };
    this.db = await BucketCache.req(r);
    const tx = this.db.transaction("meta", "readonly");
    this.meta = await BucketCache.req(tx.objectStore("meta").get("meta"));
    if (!this.meta) {
      this.meta = { capacity: this.initialCapacity, size: 0, clientId: BucketCache.uuid(), lastPushT: 0, cursor: null, lastSync: 0 };
      await this.saveMeta();
    }
    this.table = new Array(this.meta.capacity);
    return this;
  }

  static uuid() {
    return (crypto.randomUUID && crypto.randomUUID()) ||
      [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("");
  }

  async saveMeta() {
    const tx = this.db.transaction("meta", "readwrite");
    tx.objectStore("meta").put(this.meta, "meta");
    await BucketCache.done(tx);
  }

  async loadBucket(i) {
    if (this.table[i]) return this.table[i];
    const tx = this.db.transaction("buckets", "readonly");
    const rec = await BucketCache.req(tx.objectStore("buckets").get(i));
    // Another call may have loaded or created it while we waited.
    if (!this.table[i]) this.table[i] = rec ? rec.entries : [];
    return this.table[i];
  }

  async loadAll() {
    const tx = this.db.transaction("buckets", "readonly");
    const all = await BucketCache.req(tx.objectStore("buckets").getAll());
    for (const rec of all) if (!this.table[rec.i] && rec.i < this.meta.capacity) this.table[rec.i] = rec.entries;
    for (let i = 0; i < this.meta.capacity; i++) if (!this.table[i]) this.table[i] = [];
  }

  markDirty(i) {
    this.dirty.add(i);
    if (this.flushDelayMs === 0) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush().catch(() => {}), this.flushDelayMs);
  }

  async flush() {
    clearTimeout(this.flushTimer);
    if (!this.dirty.size) return;
    const idx = [...this.dirty];
    this.dirty.clear();
    const tx = this.db.transaction(["buckets", "meta"], "readwrite");
    const store = tx.objectStore("buckets");
    for (const i of idx) {
      const entries = this.table[i] || [];
      if (entries.length) store.put({ i, entries });
      else store.delete(i);
    }
    tx.objectStore("meta").put(this.meta, "meta");
    await BucketCache.done(tx);
  }

  mutate(fn) {
    const p = this.lock.then(fn);
    this.lock = p.catch(() => {});
    return p;
  }

  /* ---------- map operations ---------- */
  async get(key) {
    await this.lock;
    const h = BucketCache.hashCode(key);
    const bucket = await this.loadBucket(this.indexFor(h));
    const e = bucket.find(x => x.h === h && x.k === key);
    if (!e) return undefined;
    if (Date.now() - e.t > this.ttlMs) { this.delete(key); return undefined; }
    return e.v;
  }

  /** opts.local: never synced. opts.t / opts.remote: used when merging server data. */
  put(key, value, opts = {}) {
    return this.mutate(async () => {
      const h = BucketCache.hashCode(key);
      const i = this.indexFor(h);
      const bucket = await this.loadBucket(i);
      const t = opts.t || Date.now();
      const e = bucket.find(x => x.h === h && x.k === key);
      if (e) {
        if (opts.remote && e.t >= t) return false; // last writer wins
        e.v = value; e.t = t; e.l = !!opts.local; e.r = !!opts.remote;
      } else {
        bucket.push({ k: key, h, v: value, t, l: !!opts.local, r: !!opts.remote });
        this.meta.size++;
      }
      this.markDirty(i);
      if (this.meta.size > this.meta.capacity * this.loadFactor) await this.resize();
      if (this.meta.size > this.maxEntries) await this.evict();
      return true;
    });
  }

  delete(key) {
    return this.mutate(async () => {
      const h = BucketCache.hashCode(key);
      const i = this.indexFor(h);
      const bucket = await this.loadBucket(i);
      const at = bucket.findIndex(x => x.h === h && x.k === key);
      if (at < 0) return false;
      bucket.splice(at, 1);
      this.meta.size--;
      this.markDirty(i);
      return true;
    });
  }

  /** Doubles the table; bucket j splits into j (lo) and j + oldCap (hi), as in HashMap.resize(). */
  async resize() {
    await this.loadAll();
    const oldCap = this.meta.capacity;
    const next = new Array(oldCap * 2);
    for (let j = 0; j < oldCap; j++) {
      const lo = [], hi = [];
      for (const e of this.table[j]) ((BucketCache.spread(e.h) & oldCap) === 0 ? lo : hi).push(e);
      next[j] = lo;
      next[j + oldCap] = hi;
    }
    this.table = next;
    this.meta.capacity = oldCap * 2;
    for (let i = 0; i < this.meta.capacity; i++) this.dirty.add(i);
    await this.flush();
  }

  /** Drops expired entries, then the oldest 10 % if still above maxEntries. */
  async evict() {
    await this.loadAll();
    const now = Date.now();
    let all = [];
    for (let i = 0; i < this.meta.capacity; i++) {
      const keep = this.table[i].filter(e => now - e.t <= this.ttlMs);
      if (keep.length !== this.table[i].length) { this.table[i] = keep; this.dirty.add(i); }
      for (const e of keep) all.push([e.t, i, e]);
    }
    if (all.length > this.maxEntries) {
      all.sort((a, b) => a[0] - b[0]);
      const drop = new Set(all.slice(0, Math.ceil(all.length * 0.1)).map(x => x[2]));
      for (let i = 0; i < this.meta.capacity; i++) {
        const keep = this.table[i].filter(e => !drop.has(e));
        if (keep.length !== this.table[i].length) { this.table[i] = keep; this.dirty.add(i); }
      }
      all = all.filter(x => !drop.has(x[2]));
    }
    this.meta.size = all.length;
    await this.flush();
  }

  clear() {
    return this.mutate(async () => {
      const tx = this.db.transaction("buckets", "readwrite");
      tx.objectStore("buckets").clear();
      await BucketCache.done(tx);
      Object.assign(this.meta, { capacity: this.initialCapacity, size: 0, lastPushT: 0, cursor: null });
      this.table = new Array(this.meta.capacity);
      this.dirty.clear();
      await this.saveMeta();
    });
  }

  /** Removes every entry for which pred(entry) is true. Returns how many were removed. */
  deleteWhere(pred) {
    return this.mutate(async () => {
      await this.loadAll();
      let n = 0;
      for (let i = 0; i < this.meta.capacity; i++) {
        const keep = this.table[i].filter(e => !pred(e));
        if (keep.length === this.table[i].length) continue;
        n += this.table[i].length - keep.length;
        this.table[i] = keep;
        this.markDirty(i);
      }
      this.meta.size -= n;
      if (n) await this.flush();
      return n;
    });
  }

  /* ---------- sync support ---------- */
  /** Entries created or changed locally since the last push (not local-only, not from the server). */
  async pendingChanges(filter) {
    await this.lock;
    await this.loadAll();
    const out = [];
    for (const b of this.table) for (const e of b) {
      if (!e.l && !e.r && e.t > this.meta.lastPushT && (!filter || filter(e))) out.push({ k: e.k, v: e.v, t: e.t });
    }
    return out;
  }

  /** SHA-256 per bucket over its syncable entries; lets a server spot differing buckets cheaply. */
  async bucketDigests() {
    await this.lock;
    await this.loadAll();
    const out = {};
    for (let i = 0; i < this.meta.capacity; i++) {
      const rows = this.table[i].filter(e => !e.l).map(e => e.k + "@" + e.t).sort();
      if (!rows.length) continue;
      const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rows.join("\n")));
      out[i] = [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, "0")).join("");
    }
    return out;
  }

  async stats() {
    await this.lock;
    await this.loadAll();
    let used = 0, longest = 0, local = 0;
    for (const b of this.table) {
      if (b.length) used++;
      longest = Math.max(longest, b.length);
      local += b.filter(e => e.l).length;
    }
    return { entries: this.meta.size, capacity: this.meta.capacity, bucketsUsed: used, longestChain: longest,
      localOnly: local, lastSync: this.meta.lastSync, clientId: this.meta.clientId };
  }
}

if (typeof module !== "undefined") module.exports = { BucketCache };
