# Cache & sync protocol (v1)

## Local cache
`cachestore.js` stores results in IndexedDB using a `java.util.HashMap` layout:

- **Hash:** `String.hashCode()` (31-polynomial, 32-bit), spread with `h ^ (h >>> 16)`
- **Table:** power-of-two capacity (starts at 64). The bucket index is `spread(h) & (capacity - 1)`
- **Collisions:** separate chaining. Each bucket is a list of entries
- **Resize:** at load factor 0.75 the capacity doubles. Bucket `j` splits into `j` (lo) and `j + oldCap` (hi) via `hash & oldCap`, exactly like `HashMap.resize()`
- **Storage:** one IndexedDB record per bucket (`{ i, entries }`). Changed buckets are written in batches after 1 s
- **Limits:** entries expire after 30 days; above 50,000 entries the oldest 10 % are dropped

Entry: `{ k, h, v, t, l, r }`. These are key, hashCode, value, updated-at in ms, local-only flag, and came-from-server flag.

### Keys
| Prefix | Meaning | Synced |
|---|---|---|
| `t:<detector>:<fp128>` | Text result. First 128 bits of SHA-256 of the whitespace-normalised text | yes |
| `i:<detector>:<fp128>` | Image result. First 128 bits of SHA-256 of the image bytes | yes |
| `u:<sha256 of URL>` | URL → image hash index | **never** |
| `v:<sha256 of URL>` | Video metadata result | **never** |

Detector tags: `heur2`, `meta1`, on-device model tags (derived from the model file's hash), and `r-<12 hex>` for remote detectors
(first 48 bits of SHA-256 over the request and answer settings, headers excluded).
Bump a tag when a detector changes; old results then stop being used.
Note: two people with the same remote detector settings share results through sync. Different settings never collide.

## Sync
`POST <syncUrl>` with an optional `Authorization: Bearer <token>` header.

Request:
```json
{ "protocol": 1, "cursor": 1234,
  "push": [ { "k": "t:r-3fa1c09b2d4e:9f…", "v": { "score": 87, "source": "api", "detail": "…", "src": "https://example.org/blog/post" }, "t": 1765370000000 } ] }
```
- `push` holds entries changed locally since the last successful sync, at most 500 per request.
  Local-only entries and entries received from the server are never pushed.
  Rough text guesses (`source: "heuristic"`) are pushed only when "Also share rough text guesses" is on.
- There is no client or user ID. The client ignores its own entries when they come back (last writer wins).
- `v.src` is only present when "Share where content was found" is on. It is reduced to origin + path, with no query or fragment; token-like path segments become `*`; local and intranet hosts are dropped. The reference server keeps up to 20 addresses per entry and never sends them to clients.
- `cursor` is opaque to the client. Send back what the server returned last time; it is `null` on the first sync.

Response:
```json
{ "cursor": 1301, "more": false, "pull": [ { "k": "i:fev13:ab…", "v": { … }, "t": 1765369000000 } ] }
```
- `pull` holds entries other clients wrote after `cursor`.
- If `more` is true, the client calls again with the new cursor.
- **Conflicts:** last writer wins by `t`, on both client and server.
- **Validation:** the client rejects pulled entries with a malformed key, a timestamp more than 1 day in the future, a score outside 0–100 or null, an unknown `source`, or a `detail` longer than 2,000 characters. The extension shows pulled results with "(Result from the shared cache.)"

### Optional: bucket digests
`BucketCache.bucketDigests()` returns `{ bucketIndex: first 8 bytes of SHA-256 over "key@t" lines }`.
A server that keeps the same capacity can compare digests to find buckets that drifted out of sync, without sending every key.
Protocol v1 doesn't send digests yet.

## Reference server
`server/sync-server.js` needs Node 18+ and has no dependencies. It stores everything in one JSON file.

```
PORT=8787 TOKEN=change-me DATA=./aiscan-sync.json node server/sync-server.js
```
Then set the sync URL to `http://<host>:8787/` and the token in the options.
It is good for one person or a small team. For more users, put the same protocol on a real database.

## Trust and privacy
- **Poisoning:** anyone with the token can write scores that every other client will show. Only share a server with people you trust, or add server-side checks.
- **Not anonymous:** the server sees IP addresses and the token. With source addresses switched on, it learns which pages someone visited, even without a user ID. Put a relay or proxy in front if that matters.
- **Exposure:** fingerprints can't be turned back into content. But a server that already knows a text or image can check whether a client saw it.
