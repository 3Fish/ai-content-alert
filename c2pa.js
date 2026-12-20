/* AI Content Badges — Content Credentials (C2PA) verification. Background script, loaded before background.js.
 *
 * Finds the C2PA manifest store in a file (JPEG APP11, PNG caBX, WebP C2PA chunk, BMFF 'uuid' box) and checks the
 * active manifest the way the C2PA specification and its reference implementation (c2pa-rs) do:
 *   1. the claim's COSE_Sign1 signature, with the signer's certificate from the x5chain header;
 *   2. the hash of every assertion the claim lists (so the AI label is covered by the signature);
 *   3. the hard binding (c2pa.hash.data) over the file's bytes, so credentials copied into another file fail;
 *   4. the certificate chain up to a trust anchor (by default the C2PA Trust List, c2pa-trust.js).
 * Ingredient manifests are followed when the active manifest's ingredient assertion holds their hash.
 * Not checked: time-stamps, certificate revocation (OCSP), certificate profile (EKU), BMFF and box hashes.
 *
 * Everything lives in one object (C2PA) because all background scripts share one scope.
 */
"use strict";

const C2PA = (() => {
  const AI_GENERATED = "trainedAlgorithmicMedia";
  const AI_EDITED = "compositeWithTrainedAlgorithmicMedia";
  const IPTC = "http://cv.iptc.org/newscodes/digitalsourcetype/";

  /* ---------- CBOR (RFC 8949), only what C2PA uses ---------- */
  function cborDecode(bytes, pos = 0) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const need = n => { if (pos + n > bytes.length) throw new Error("CBOR: truncated"); };
    function arg(info) {
      if (info < 24) return info;
      if (info === 24) { need(1); return bytes[pos++]; }
      if (info === 25) { need(2); const v = dv.getUint16(pos); pos += 2; return v; }
      if (info === 26) { need(4); const v = dv.getUint32(pos); pos += 4; return v; }
      if (info === 27) {
        need(8);
        const v = dv.getUint32(pos) * 2 ** 32 + dv.getUint32(pos + 4); pos += 8;
        if (v > Number.MAX_SAFE_INTEGER) throw new Error("CBOR: integer too large");
        return v;
      }
      if (info === 31) return -1; // indefinite length
      throw new Error("CBOR: bad length");
    }
    function item() {
      need(1);
      const ib = bytes[pos++], major = ib >> 5, info = ib & 31;
      if (major === 7) {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 25) { need(2); const h = dv.getUint16(pos); pos += 2; return half(h); }
        if (info === 26) { need(4); const v = dv.getFloat32(pos); pos += 4; return v; }
        if (info === 27) { need(8); const v = dv.getFloat64(pos); pos += 8; return v; }
        if (info === 31) return BREAK;
        if (info < 24) return { simple: info };
        if (info === 24) { need(1); return { simple: bytes[pos++] }; }
        throw new Error("CBOR: bad simple value");
      }
      const n = arg(info);
      switch (major) {
        case 0: return n;
        case 1: return -1 - n;
        case 2: case 3: {
          let out;
          if (n === -1) {
            const parts = [];
            for (let p = item(); p !== BREAK; p = item()) parts.push(p);
            out = major === 2 ? concat(parts) : parts.join("");
            return out;
          }
          need(n);
          const b = bytes.subarray(pos, pos + n); pos += n;
          return major === 2 ? b : new TextDecoder().decode(b);
        }
        case 4: {
          const a = [];
          if (n === -1) { for (let v = item(); v !== BREAK; v = item()) a.push(v); }
          else for (let i = 0; i < n; i++) a.push(item());
          return a;
        }
        case 5: {
          const m = new Map();
          if (n === -1) { for (let k = item(); k !== BREAK; k = item()) m.set(k, item()); }
          else for (let i = 0; i < n; i++) { const k = item(); m.set(k, item()); }
          return m;
        }
        case 6: return { tag: n, value: item() };
      }
      throw new Error("CBOR: bad major type");
    }
    const v = item();
    return v;
  }
  const BREAK = Symbol("break");
  function half(h) {
    const e = (h >> 10) & 31, f = h & 1023, s = h & 32768 ? -1 : 1;
    if (e === 0) return s * 2 ** -14 * (f / 1024);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * 2 ** (e - 15) * (1 + f / 1024);
  }
  function cborHead(major, n) {
    if (n < 24) return [major << 5 | n];
    if (n < 256) return [major << 5 | 24, n];
    if (n < 65536) return [major << 5 | 25, n >> 8, n & 255];
    return [major << 5 | 26, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  /** Sig_structure for COSE_Sign1 (RFC 9052, 4.4): ["Signature1", protected, external_aad, payload]. */
  function sigStructure(protectedBytes, payload) {
    const ctx = new TextEncoder().encode("Signature1");
    return concat([Uint8Array.from([0x84]), Uint8Array.from(cborHead(3, ctx.length)), ctx,
      Uint8Array.from(cborHead(2, protectedBytes.length)), protectedBytes,
      Uint8Array.from(cborHead(2, 0)),
      Uint8Array.from(cborHead(2, payload.length)), payload]);
  }
  const mget = (m, k) => (m instanceof Map ? m.get(k) : undefined);

  function concat(parts) {
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  const hex = b => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  const sameBytes = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);

  /* ---------- finding the manifest store in a file ---------- */
  const u32 = (b, o) => (b[o] << 24 | b[o + 1] << 16 | b[o + 2] << 8 | b[o + 3]) >>> 0;
  const C2PA_UUID = "d8fec3d61b0e483c92975828877ec481";

  /** { store: Uint8Array, ranges: [[start, end]] of the store's parts in the file } or null.
   *  Only embedded stores; a store the server links to is fetched elsewhere. */
  function findStore(bytes) {
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) return jpegStore(bytes);
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return pngStore(bytes);
    if (String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP")
      return webpStore(bytes);
    if (String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") return bmffStore(bytes);
    return null;
  }

  // JPEG: APP11 segments 'JP', instance (2 bytes), sequence (4 bytes), then box data. Segments after the first
  // repeat the superbox's 8-byte LBox/TBox header, which is dropped when they are joined (ISO 19566-5 / C2PA A.3.1).
  function jpegStore(b) {
    const parts = new Map(); // instance -> [{ z, data, range }]
    let i = 2;
    while (i + 4 <= b.length && b[i] === 0xFF) {
      const m = b[i + 1];
      if (m === 0xD8 || (m >= 0xD0 && m <= 0xD7) || m === 0x01) { i += 2; continue; }
      if (m === 0xDA || m === 0xD9) break;
      const len = b[i + 2] << 8 | b[i + 3];
      const seg = b.subarray(i + 4, i + 2 + len);
      if (m === 0xEB && seg[0] === 0x4A && seg[1] === 0x50 && seg.length > 16) {
        const inst = seg[2] << 8 | seg[3], z = u32(seg, 4), data = seg.subarray(8);
        if (!parts.has(inst)) parts.set(inst, []);
        parts.get(inst).push({ z, data, range: [i, i + 2 + len] });
      }
      i += 2 + len;
    }
    for (const list of parts.values()) {
      list.sort((a, b2) => a.z - b2.z);
      const first = list[0].data;
      if (String.fromCharCode(...first.subarray(4, 8)) !== "jumb") continue;
      const store = concat([first, ...list.slice(1).map(p => p.data.subarray(8))]);
      if (labelOf(store, 0) === "c2pa") return { store, ranges: list.map(p => p.range) };
    }
    return null;
  }
  function pngStore(b) {
    let i = 8;
    while (i + 12 <= b.length) {
      const len = u32(b, i), type = String.fromCharCode(...b.subarray(i + 4, i + 8));
      if (type === "caBX") return { store: b.subarray(i + 8, i + 8 + len), ranges: [[i, i + 12 + len]] };
      if (type === "IEND") break;
      i += 12 + len;
    }
    return null;
  }
  function webpStore(b) {
    let i = 12;
    while (i + 8 <= b.length) {
      const type = String.fromCharCode(...b.subarray(i, i + 4));
      const len = b[i + 4] | b[i + 5] << 8 | b[i + 6] << 16 | b[i + 7] << 24;
      if (type === "C2PA") return { store: b.subarray(i + 8, i + 8 + len), ranges: [[i, i + 8 + len]] };
      i += 8 + len + (len & 1);
    }
    return null;
  }
  // BMFF: top-level 'uuid' box with the C2PA extended type; FullBox header, purpose "manifest", 8-byte offset.
  function bmffStore(b) {
    let i = 0;
    while (i + 8 <= b.length) {
      let size = u32(b, i), hdr = 8;
      if (size === 1) { size = u32(b, i + 8) * 2 ** 32 + u32(b, i + 12); hdr = 16; }
      if (size === 0) size = b.length - i;
      if (size < hdr) break;
      if (String.fromCharCode(...b.subarray(i + 4, i + 8)) === "uuid" && hex(b.subarray(i + hdr, i + hdr + 16)) === C2PA_UUID) {
        const box = b.subarray(i + hdr + 16, Math.min(b.length, i + size));
        const r = storeFromC2paBox(box);
        if (r) return { ...r, ranges: [[i, Math.min(b.length, i + size)]] };
      }
      i += size;
    }
    return null;
  }
  /** Content of a C2PA 'uuid' box after its extended type: version/flags, purpose, [offset,] manifest store. */
  function storeFromC2paBox(box) {
    let p = 4;
    const end = box.indexOf(0, p);
    if (end < 0) return null;
    const purpose = new TextDecoder().decode(box.subarray(p, end));
    p = end + 1;
    if (purpose === "manifest") p += 8;
    else if (purpose !== "update") return null;
    const store = box.subarray(p);
    return labelOf(store, 0) === "c2pa" ? { store } : null;
  }

  /* ---------- JUMBF (ISO 19566-5) ---------- */
  function boxAt(b, o, end) {
    if (o + 8 > end) return null;
    let size = u32(b, o), hdr = 8;
    const type = String.fromCharCode(...b.subarray(o + 4, o + 8));
    if (size === 1) { size = u32(b, o + 8) * 2 ** 32 + u32(b, o + 12); hdr = 16; }
    if (size === 0) size = end - o;
    if (size < hdr || o + size > end) return null;
    return { type, start: o, hdr, end: o + size };
  }
  /** A superbox's description: { uuid (hex), label }. */
  function describe(b, box) {
    const d = boxAt(b, box.start + box.hdr, box.end);
    if (!d || d.type !== "jumd") return null;
    const p = d.start + d.hdr;
    const uuid = hex(b.subarray(p, p + 16)), toggles = b[p + 16];
    let label = "";
    if (toggles & 2) {
      const z = b.indexOf(0, p + 17);
      if (z > 0 && z < d.end) label = new TextDecoder().decode(b.subarray(p + 17, z));
    }
    return { uuid, label, descEnd: d.end };
  }
  function labelOf(b, o) {
    const box = boxAt(b, o, b.length);
    if (!box || box.type !== "jumb") return null;
    const d = describe(b, box);
    return d ? d.label : null;
  }
  /** Parses a superbox into { label, uuid, payload (bytes after its header), children: [superboxes], content: [boxes] }. */
  function parseSuper(b, box) {
    const d = describe(b, box);
    if (!d) throw new Error("JUMBF: superbox without description");
    const node = { label: d.label, uuid: d.uuid, payload: b.subarray(box.start + box.hdr, box.end), children: [], content: [] };
    for (let o = d.descEnd; o < box.end;) {
      const c = boxAt(b, o, box.end);
      if (!c) throw new Error("JUMBF: broken box");
      if (c.type === "jumb") node.children.push(parseSuper(b, c));
      else node.content.push({ type: c.type, data: b.subarray(c.start + c.hdr, c.end) });
      o = c.end;
    }
    return node;
  }
  const child = (node, label) => node && node.children.find(c => c.label === label);

  /* ---------- ASN.1 DER and X.509 ---------- */
  function der(b, o = 0) {
    const tag = b[o];
    let len = b[o + 1], p = o + 2;
    if (len & 0x80) {
      const n = len & 0x7F;
      if (n < 1 || n > 4) throw new Error("DER: bad length");
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + b[p + i];
      p += n;
    }
    if (p + len > b.length) throw new Error("DER: truncated");
    return { tag, start: o, hs: p, end: p + len, bytes: b.subarray(o, p + len), body: b.subarray(p, p + len) };
  }
  function derChildren(b, node) {
    const out = [];
    for (let o = node.hs; o < node.end;) { const c = der(b, o); out.push(c); o = c.end; }
    return out;
  }
  function oid(bytes) {
    const parts = [Math.floor(bytes[0] / 40), bytes[0] % 40];
    let v = 0;
    for (let i = 1; i < bytes.length; i++) {
      v = v * 128 + (bytes[i] & 0x7F);
      if (!(bytes[i] & 0x80)) { parts.push(v); v = 0; }
    }
    return parts.join(".");
  }
  const NAME_OIDS = { "2.5.4.3": "CN", "2.5.4.10": "O", "2.5.4.11": "OU", "2.5.4.6": "C" };
  function nameAttrs(b, nameNode) {
    const out = {};
    for (const rdn of derChildren(b, nameNode)) for (const atv of derChildren(b, rdn)) {
      const [t, v] = derChildren(b, atv);
      const k = NAME_OIDS[oid(t.body)];
      if (!k || out[k]) continue;
      out[k] = v.tag === 0x1E ? String.fromCharCode(...Array.from({ length: v.body.length / 2 }, (_, i) => v.body[2 * i] << 8 | v.body[2 * i + 1]))
        : new TextDecoder().decode(v.body);
    }
    return out;
  }
  function derTime(node) {
    const s = String.fromCharCode(...node.body);
    const m = node.tag === 0x17 ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s) : /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s);
    if (!m) return NaN;
    let y = Number(m[1]);
    if (node.tag === 0x17) y += y < 50 ? 2000 : 1900;
    return Date.UTC(y, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
  }
  function parseCert(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const cert = der(b, 0);
    const [tbs, sigAlg, sigVal] = derChildren(b, cert);
    const f = derChildren(b, tbs);
    let i = f[0].tag === 0xA0 ? 1 : 0; // explicit version
    const issuer = f[i + 2], validity = f[i + 3], subject = f[i + 4], spki = f[i + 5];
    const [nb, na] = derChildren(b, validity);
    const [algId] = derChildren(b, spki);
    const algParts = derChildren(b, algId);
    const sigParts = derChildren(b, sigAlg);
    return {
      der: b, tbs: tbs.bytes, issuerRaw: issuer.bytes, subjectRaw: subject.bytes,
      issuer: nameAttrs(b, issuer), subject: nameAttrs(b, subject),
      notBefore: derTime(nb), notAfter: derTime(na),
      spki: spki.bytes, keyAlg: oid(algParts[0].body), keyParam: algParts[1] && algParts[1].tag === 0x06 ? oid(algParts[1].body) : null,
      sigAlg: oid(sigParts[0].body), sigParams: sigParts[1] && sigParts[1].tag === 0x30 ? { b, node: sigParts[1] } : null,
      signature: sigVal.body.subarray(1) // BIT STRING: drop the unused-bits byte
    };
  }
  function pemToDer(pem) {
    const out = [];
    for (const m of String(pem).matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)) {
      const bin = atob(m[1].replace(/\s+/g, ""));
      out.push(Uint8Array.from(bin, c => c.charCodeAt(0)));
    }
    return out;
  }

  /* ---------- keys and signatures (WebCrypto) ---------- */
  const CURVES = { "1.2.840.10045.3.1.7": ["P-256", 32], "1.3.132.0.34": ["P-384", 48], "1.3.132.0.35": ["P-521", 66] };
  const RSA_ENC = "1.2.840.113549.1.1.1", RSA_PSS = "1.2.840.113549.1.1.10", EC_KEY = "1.2.840.10045.2.1", ED25519 = "1.3.101.112";
  const HASH_OIDS = { "2.16.840.1.101.3.4.2.1": "SHA-256", "2.16.840.1.101.3.4.2.2": "SHA-384", "2.16.840.1.101.3.4.2.3": "SHA-512" };

  // WebCrypto imports RSA keys only with the rsaEncryption identifier; a key marked RSASSA-PSS is re-wrapped.
  function rsaSpki(cert) {
    if (cert.keyAlg === RSA_ENC) return cert.spki;
    const b = cert.spki, s = der(b, 0), [, bits] = derChildren(b, s);
    const algId = Uint8Array.from([0x30, 0x0D, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01, 0x05, 0x00]);
    const body = concat([algId, bits.bytes]);
    return concat([Uint8Array.from(derHead(0x30, body.length)), body]);
  }
  function derHead(tag, n) {
    if (n < 128) return [tag, n];
    if (n < 256) return [tag, 0x81, n];
    if (n < 65536) return [tag, 0x82, n >> 8, n & 255];
    return [tag, 0x83, n >> 16, (n >> 8) & 255, n & 255];
  }
  /** ECDSA signature in DER (X.509) -> raw r||s (WebCrypto). */
  function ecdsaRaw(sig, size) {
    const s = der(sig, 0), [r, sv] = derChildren(sig, s);
    const fix = x => { let v = x.body; while (v.length > size && v[0] === 0) v = v.subarray(1); const o = new Uint8Array(size); o.set(v, size - v.length); return o; };
    return concat([fix(r), fix(sv)]);
  }
  async function verifyWith(cert, scheme, signature, data) {
    const subtle = crypto.subtle;
    if (scheme.kind === "ecdsa") {
      const curve = CURVES[cert.keyParam];
      if (cert.keyAlg !== EC_KEY || !curve) throw new Error("key does not match the signature algorithm");
      const key = await subtle.importKey("spki", cert.spki, { name: "ECDSA", namedCurve: curve[0] }, false, ["verify"]);
      const sig = scheme.der ? ecdsaRaw(signature, curve[1]) : signature;
      return subtle.verify({ name: "ECDSA", hash: scheme.hash }, key, sig, data);
    }
    if (scheme.kind === "pss" || scheme.kind === "pkcs1") {
      if (cert.keyAlg !== RSA_ENC && cert.keyAlg !== RSA_PSS) throw new Error("key does not match the signature algorithm");
      const name = scheme.kind === "pss" ? "RSA-PSS" : "RSASSA-PKCS1-v1_5";
      const key = await subtle.importKey("spki", rsaSpki(cert), { name, hash: scheme.hash }, false, ["verify"]);
      return subtle.verify(scheme.kind === "pss" ? { name, saltLength: scheme.salt } : { name }, key, signature, data);
    }
    if (scheme.kind === "ed25519") {
      if (cert.keyAlg !== ED25519) throw new Error("key does not match the signature algorithm");
      const key = await subtle.importKey("spki", cert.spki, { name: "Ed25519" }, false, ["verify"]);
      return subtle.verify({ name: "Ed25519" }, key, signature, data);
    }
    throw new Error("unsupported signature algorithm");
  }
  // COSE algorithm ids (RFC 9053) that C2PA allows.
  const COSE_ALGS = {
    "-7": { kind: "ecdsa", hash: "SHA-256", name: "ES256" }, "-35": { kind: "ecdsa", hash: "SHA-384", name: "ES384" },
    "-36": { kind: "ecdsa", hash: "SHA-512", name: "ES512" },
    "-37": { kind: "pss", hash: "SHA-256", salt: 32, name: "PS256" }, "-38": { kind: "pss", hash: "SHA-384", salt: 48, name: "PS384" },
    "-39": { kind: "pss", hash: "SHA-512", salt: 64, name: "PS512" }, "-8": { kind: "ed25519", name: "Ed25519" }
  };
  function certScheme(cert) {
    switch (cert.sigAlg) {
      case "1.2.840.10045.4.3.2": return { kind: "ecdsa", hash: "SHA-256", der: true };
      case "1.2.840.10045.4.3.3": return { kind: "ecdsa", hash: "SHA-384", der: true };
      case "1.2.840.10045.4.3.4": return { kind: "ecdsa", hash: "SHA-512", der: true };
      case "1.2.840.113549.1.1.11": return { kind: "pkcs1", hash: "SHA-256" };
      case "1.2.840.113549.1.1.12": return { kind: "pkcs1", hash: "SHA-384" };
      case "1.2.840.113549.1.1.13": return { kind: "pkcs1", hash: "SHA-512" };
      case ED25519: return { kind: "ed25519" };
      case RSA_PSS: {
        // RSASSA-PSS-params: [0] hashAlgorithm, [1] maskGenAlgorithm, [2] saltLength (defaults: SHA-1, 20)
        let hash = "SHA-1", salt = 20;
        if (cert.sigParams) for (const p of derChildren(cert.sigParams.b, cert.sigParams.node)) {
          const inner = der(cert.sigParams.b, p.hs);
          if (p.tag === 0xA0) hash = HASH_OIDS[oid(derChildren(cert.sigParams.b, inner)[0].body)] || hash;
          if (p.tag === 0xA2) salt = inner.body.reduce((a, x) => a * 256 + x, 0);
        }
        return { kind: "pss", hash, salt };
      }
    }
    return null;
  }
  /** issuer signed cert? */
  async function signedBy(cert, issuer) {
    const scheme = certScheme(cert);
    if (!scheme) return false;
    try { return await verifyWith(issuer, scheme, cert.signature, cert.tbs); } catch (e) { return false; }
  }

  /** Is the chain (leaf first) anchored in one of the trust anchors? Returns the anchor's name or null. */
  async function trustedBy(chain, anchors) {
    for (let i = 0; i < chain.length; i++) {
      const c = chain[i];
      for (const a of anchors) {
        if (sameBytes(a.der, c.der) || (sameBytes(a.subjectRaw, c.issuerRaw) && await signedBy(c, a))) {
          // every certificate below must be signed by the next one up
          for (let j = 0; j < i; j++) if (!sameBytes(chain[j].issuerRaw, chain[j + 1].subjectRaw) || !(await signedBy(chain[j], chain[j + 1]))) return null;
          return a.subject.O || a.subject.CN || "a trust anchor";
        }
      }
    }
    return null;
  }

  let anchorCache = null;
  function defaultAnchors() {
    if (!anchorCache) anchorCache = (typeof C2PA_TRUST_ANCHORS !== "undefined" ? C2PA_TRUST_ANCHORS : [])
      .map(b64 => { try { return parseCert(Uint8Array.from(atob(b64), ch => ch.charCodeAt(0))); } catch (e) { return null; } })
      .filter(Boolean);
    return anchorCache;
  }

  /* ---------- manifests ---------- */
  const DIGESTS = { sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" };
  async function digest(alg, data) {
    const name = DIGESTS[String(alg || "sha256").toLowerCase()];
    if (!name) throw new Error("unsupported hash " + alg);
    return new Uint8Array(await crypto.subtle.digest(name, data));
  }

  /** Resolves a JUMBF URI ("self#jumbf=…", relative to manifest or absolute "/c2pa/…") to a superbox. */
  function resolve(root, manifest, url) {
    let path = String(url || "").replace(/^self#jumbf=/, "");
    let node;
    if (path.startsWith("/")) {
      const parts = path.split("/").filter(Boolean);
      if (parts[0] !== root.label) return null;
      node = root;
      for (const p of parts.slice(1)) node = child(node, p);
      return node || null;
    }
    node = manifest;
    for (const p of path.split("/").filter(Boolean)) node = node && child(node, p);
    return node || null;
  }
  function contentOf(node) {
    const c = node && node.content[0];
    if (!c) return null;
    try {
      if (c.type === "cbor") return cborDecode(c.data);
      if (c.type === "json") return JSON.parse(new TextDecoder().decode(c.data));
    } catch (e) { return null; }
    return null;
  }
  /** "generated" / "edited" / null, from the IPTC digital source type anywhere in a value. */
  function aiLabelIn(v, depth = 0) {
    if (depth > 12 || v == null) return null;
    if (typeof v === "string") {
      if (v === IPTC + AI_EDITED || v.endsWith("/" + AI_EDITED)) return "edited";
      if (v === IPTC + AI_GENERATED || v.endsWith("/" + AI_GENERATED)) return "generated";
      return null;
    }
    let best = null;
    const vals = v instanceof Map ? [...v.values()] : Array.isArray(v) ? v : typeof v === "object" && !(v instanceof Uint8Array) ? Object.values(v) : [];
    for (const x of vals) {
      const l = aiLabelIn(x, depth + 1);
      if (l === "generated") return l;
      best = best || l;
    }
    return best;
  }
  const field = (o, k) => (o instanceof Map ? o.get(k) : o && o[k]);

  /** Checks one manifest's signature and assertion hashes. */
  async function checkManifest(root, manifest, anchors) {
    const out = { label: manifest.label, problems: [], signer: null, trustedBy: null, alg: null, signatureValid: null,
      assertionsValid: true, assertions: [], claimGenerator: "" };
    const claimNode = child(manifest, "c2pa.claim.v2") || child(manifest, "c2pa.claim");
    if (!claimNode || !claimNode.content[0]) { out.problems.push("no claim"); out.signatureValid = false; return out; }
    const claimBytes = claimNode.content[0].data;
    const claim = cborDecode(claimBytes);
    const gen = field(claim, "claim_generator_info");
    const g0 = Array.isArray(gen) ? gen[0] : gen;
    out.claimGenerator = String(field(claim, "claim_generator") || (g0 && field(g0, "name")) || "");
    const hashAlg = field(claim, "alg") || "sha256";

    // 1. signature
    const sigNode = resolve(root, manifest, field(claim, "signature")) || child(manifest, "c2pa.signature");
    try {
      if (!sigNode || !sigNode.content[0]) throw new Error("no signature");
      let cose = cborDecode(sigNode.content[0].data);
      if (cose && cose.tag === 18) cose = cose.value;
      if (!Array.isArray(cose) || cose.length !== 4) throw new Error("signature is not COSE_Sign1");
      const [prot, unprot, , signature] = cose;
      const ph = prot.length ? cborDecode(prot) : new Map();
      const alg = COSE_ALGS[String(mget(ph, 1))];
      if (!alg) throw new Error("unsupported signature algorithm " + mget(ph, 1));
      out.alg = alg.name;
      let x5 = mget(ph, 33) ?? mget(unprot, 33) ?? mget(ph, "x5chain") ?? mget(unprot, "x5chain");
      if (x5 instanceof Uint8Array) x5 = [x5];
      if (!Array.isArray(x5) || !x5.length) throw new Error("no signing certificate");
      const chain = x5.map(parseCert);
      const leaf = chain[0];
      out.signer = { O: leaf.subject.O || "", CN: leaf.subject.CN || "", issuer: leaf.issuer.O || leaf.issuer.CN || "",
        notAfter: leaf.notAfter };
      out.signatureValid = await verifyWith(leaf, alg, signature, sigStructure(prot, claimBytes));
      if (!out.signatureValid) out.problems.push("the signature does not match");
      else out.trustedBy = await trustedBy(chain, anchors);
    } catch (e) {
      out.signatureValid = null; // could not be checked
      out.problems.push("signature not checkable: " + e.message);
    }

    // 2. assertion hashes
    const refs = [...(field(claim, "assertions") || []), ...(field(claim, "created_assertions") || []),
      ...(field(claim, "gathered_assertions") || [])];
    for (const ref of refs) {
      const url = field(ref, "url"), want = field(ref, "hash");
      const node = resolve(root, manifest, url);
      if (!node) { out.assertionsValid = false; out.problems.push("missing assertion " + url); continue; }
      const got = await digest(field(ref, "alg") || hashAlg, node.payload);
      if (!sameBytes(got, want)) { out.assertionsValid = false; out.problems.push("changed assertion " + node.label); continue; }
      out.assertions.push(node);
    }
    out.hashAlg = hashAlg;
    return out;
  }

  /** Hard binding of the active manifest to the file. true / false / null (not checkable). */
  async function checkBinding(result, bytes, hashAlg) {
    const hard = result.assertions.find(a => /^c2pa\.hash\.data(__\d+)?$/.test(a.label));
    if (!hard) {
      const other = result.assertions.find(a => /^c2pa\.hash\./.test(a.label));
      return { ok: null, why: other ? `binding type ${other.label.replace(/__\d+$/, "")} is not checked` : "no hard binding" };
    }
    if (!bytes) return { ok: null, why: "only part of the file was downloaded" };
    const h = contentOf(hard);
    const ex = (field(h, "exclusions") || []).map(e => [Number(field(e, "start")), Number(field(e, "length"))]).sort((a, c) => a[0] - c[0]);
    const parts = [];
    let pos = 0;
    for (const [s, l] of ex) {
      if (!(s >= pos) || !(l >= 0) || s + l > bytes.length) return { ok: false, why: "the file does not match its exclusion ranges" };
      parts.push(bytes.subarray(pos, s));
      pos = s + l;
    }
    parts.push(bytes.subarray(pos));
    const got = await digest(field(h, "alg") || hashAlg, concat(parts));
    return sameBytes(got, field(h, "hash")) ? { ok: true } : { ok: false, why: "the picture was changed after signing, or the credentials come from another file" };
  }

  /**
   * Verifies the Content Credentials in a file.
   * bytes: the whole file (or its start when truncated); opts.truncated: binding cannot be checked;
   * opts.anchors: trust anchors (parsed certificates; default: the C2PA Trust List).
   * Returns null when the file has no embedded manifest store, else
   * { label: "generated"|"edited"|null, labelFrom: "active"|"ingredient"|null, intact, signer, trustedBy, binding, problems, generator }.
   */
  async function verify(bytes, opts = {}) {
    const found = opts.store ? { store: opts.store, ranges: [] } : findStore(bytes);
    if (!found) return null;
    const ranges = found.ranges || [];
    const b = found.store;
    const rootBox = boxAt(b, 0, b.length);
    if (!rootBox) return { error: "unreadable manifest store", ranges };
    let root;
    try { root = parseSuper(b, rootBox); } catch (e) { return { error: e.message, ranges }; }
    const manifests = root.children;
    if (!manifests.length) return { error: "empty manifest store", ranges };
    const anchors = opts.anchors || defaultAnchors();
    const active = manifests[manifests.length - 1];
    let r;
    try { r = await checkManifest(root, active, anchors); } catch (e) { return { error: "unreadable manifest: " + e.message, ranges }; }
    const binding = r.signatureValid === false || !r.assertionsValid ? { ok: null, why: "not checked" }
      : await checkBinding(r, opts.truncated || opts.store ? null : bytes, r.hashAlg).catch(e => ({ ok: null, why: e.message }));
    const out = {
      intact: r.signatureValid === true && r.assertionsValid, signatureValid: r.signatureValid, assertionsValid: r.assertionsValid,
      signer: r.signer, trustedBy: r.trustedBy, alg: r.alg, binding, problems: r.problems, generator: r.claimGenerator,
      label: null, labelFrom: null, ranges
    };
    // The AI label: in the active manifest's (hash-checked) assertions, else in an ingredient manifest whose
    // hash the active manifest's ingredient assertion holds and whose own signature is valid.
    for (const a of r.assertions) {
      const l = aiLabelIn(contentOf(a));
      if (l && (!out.label || l === "generated")) { out.label = l; out.labelFrom = "active"; }
    }
    if (!out.label && out.intact) {
      for (const a of r.assertions.filter(x => /^c2pa\.ingredient/.test(x.label))) {
        const ing = contentOf(a);
        const ref = field(ing, "activeManifest") || field(ing, "c2pa_manifest");
        const m = ref && resolve(root, active, field(ref, "url"));
        if (!m || !manifests.includes(m)) continue;
        const want = field(ref, "hash");
        if (!sameBytes(await digest(field(ref, "alg") || r.hashAlg, m.payload), want)) continue;
        const ir = await checkManifest(root, m, anchors).catch(() => null);
        if (!ir || ir.signatureValid !== true || !ir.assertionsValid) continue;
        if (ir.assertions.some(x => aiLabelIn(contentOf(x)))) {
          out.label = "edited"; out.labelFrom = "ingredient";
          out.ingredientSigner = ir.signer; out.ingredientTrustedBy = ir.trustedBy;
          break;
        }
      }
    }
    return out;
  }

  return { verify, findStore, storeFromC2paBox, parseCert, pemToDer, cborDecode, aiLabelIn };
})();
