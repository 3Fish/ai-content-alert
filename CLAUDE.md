# AI Content Badges — notes for Claude Code

Firefox extension (Manifest V2, Firefox ≥ 142) that marks text, images and videos on web pages
with a badge such as `AI 90% L`. The letter is the source of the number. Written in plain JS,
no build step except `lib/tokenizers.min.js` (an esbuild bundle of `@huggingface/tokenizers@0.2.0`, reproducible byte for byte with
`tools/build-tokenizers`: `npm ci && npm run verify`). `ort/` is unmodified `onnxruntime-web@1.31.1` `dist/` files.
Licence: GPL-3.0-or-later (`LICENSE` = canonical GNU text, `NOTICE`), chosen by Dirk: anyone incl. companies may use it,
changes must be published under the same licence. He first wanted "derivatives must be free of charge"; no standard licence
does that (GPL allows selling; Commons Clause add-ons are legally contested), so he chose GPL knowingly.
Owner: Dirk Peters (GitHub `3Fish`). He prefers direct, critical answers, uncomfortable truths first,
and claims marked as certain / likely / guess. Never invent numbers or APIs.

## Core principle: never be falsely confident
This is the product's most important rule. Every change must keep it.
- `AI ?`: checked, no evidence either way. It does **not** mean "human".
- `AI –`: not checked (no model for that language, no key, etc.).
- Local models are precise but blind to current AI models: when they flag, it's usually right; when they don't, that means nothing.
  So local text models show a % only at or above their threshold (default 80 %); below it the badge says `AI ?`
  and the tooltip gives the raw model score.
- **No green "human" badge.** Measured: the models give 91–100 % "human" confidence to most text from current models
  (e.g. 9/9 short Claude texts, 7/13 current-model German texts). Dirk asked about this and accepted the reasoning.
- "Findings only" option: badges only for scores ≥ `findingsMinScore` (default 70). **On by default since v0.13.0** (Dirk, Dec 2026):
  a page full of `AI ?` teaches people to ignore badges. No migration: everyone who never changed the option gets it (settings are read with defaults filled in); anyone who toggled it keeps their choice.

## Files
| File | Role |
|---|---|
| `manifest.json` | ID `ai-content-badges@addons.3fish.org` (since v0.12.2). **Never reuse** `ai-content-badges@3fish.org`: Dirk created and deleted it on AMO, and AMO blocks IDs of deleted add-ons forever ("Duplicate add-on ID found"). Older test ID `ai-content-badges@local`. Each ID has separate storage. `data_collection_permissions`: required `none`, optional `websiteContent`, `browsingActivity`. MV2, background scripts in load order: `ort/ort.wasm.min.js`, `defaults.js`, `cachestore.js`, `lib/tokenizers.min.js`, `localmodel.js`, `models.js`, `textmodel.js`, `remote.js`, `background.js`. CSP allows `wasm-unsafe-eval`. |
| `ytlabel.js` | `AISCAN_YT`: parses YouTube's watch data for its AI label (`labelInWatchData`, `structure`, `requestBody`). Content script (before `content.js`), also loaded by `tests/youtube.test.js` (saved real answers in `tests/fixtures/youtube/`, session data removed) and `tests/live/` (live check, `npm run test:live`). |
| `defaults.js` | `AISCAN_DEFAULTS`, shared by background, content script, options, popup. Includes the default `textModels` list. |
| `content.js` / `content.css` | `blob:` images (AI chat apps such as ChatGPT) are read in the page (fetch, else canvas) and sent as bytes (`analyzeImageBytes`), since the background cannot load them. Finds text blocks (one badge per paragraph ≥ `minBlockChars`; shorter than `minTextChars` → scored together with neighbours), images, videos; lazy via IntersectionObserver; badges in an overlay layer for media. Reads settings **directly from storage** (asking the background raced). `manualCheck` (right-click): reads the page selection (keeps paragraph breaks; falls back to the menu's `selectionText`), < 150 chars not checked, < 400 warned, result in an `aiscan-card` (open shadow root, own CSS), works on disabled sites and with findings only. Page badges are buttons (role, tabindex 0; v0.16.0): click / Enter / Space opens the same card for that badge (`explain`, `b.__res` holds the shown result; `meaningOf` adds what the letter and state mean, incl. the measured text-model weakness), the surrounding link is not followed; Esc, ×, or a click outside closes it. Each script copy has an `INSTANCE` id and removes badges of other copies (stale scripts after add-on updates). Restarts only when keys in `PAGE_KEYS` change. |
| `background.js` | Right-click menus ("Check selected text / this image for AI", `menus` permission since v0.14.0) send `manualCheck` to the content script of the clicked frame. Messaging, metadata scan (C2PA/IPTC `trainedAlgorithmicMedia`, SD/ComfyUI params, generator names; video files since v0.12.8: `videoMeta` (signatures verified by c2pa.js since v0.15.0) walks MP4 top-level boxes per C2PA 2.2 A.5 — C2PA `uuid` d8fec3d6-…-c481 after `ftyp`/before `moov`+`mdat`, `update` box last in file, XMP `uuid` be7acfcb-…, `Link: rel=c2pa-manifest`; only metadata boxes are scanned, never `mdat`; signature and assertions verified, BMFF binding not; cache key `v:c2pa2:`), remote detector calls with on-device fallback, video frame capture via `tabs.captureVisibleTab`, cache keys, settings migration (v0.10 deletes the old commercial-API settings and their cached results). |
| `c2pa.js` / `c2pa-trust.js` | Content Credentials verification (since v0.15.0), all in one `C2PA` object: finds the store (JPEG APP11, PNG caBX, WebP C2PA, BMFF uuid), parses JUMBF + CBOR, verifies COSE_Sign1 (ES256/384/512, PS256/384/512, Ed25519 via WebCrypto) over the claim, every assertion hash (superbox payload after its header, as c2pa-rs hashes it), the `c2pa.hash.data` hard binding, the x5chain up to a trust anchor (bundled C2PA Trust List, 34 CAs, list issued 2026-11-26, next due 2027-02-24: rebuild with `tools/c2pa-trust/build.mjs`). Follows hash-linked ingredient manifests for the AI label. Not checked: time-stamps, OCSP, EKU/profile, BMFF/box hashes. Checked against the c2pa-rs fixtures (CA.jpg valid, XCA.jpg data hash mismatch, E-sig-CA.jpg bad signature) in Node and Chromium; not in Firefox. Scores in background.js `metadataResult`: verified 99/90, claim 90/80, broken → label ignored; unsigned XMP/generator labels 90/80 (were 99/95). Cache keys `i:<tag>-c2:`, `v:c2pa2:`. Real Adobe Photoshop file (ocsp.jpg) is valid but its chain is not on today's list. |
| `remote.js` | Consent: `remoteConsentNeeded()` (websiteContent; + browsingActivity if `{{image_url}}`); background `runRemote` checks `permissions.contains({data_collection})` before every send, options requests it on Save/Allow (must stay the first await in the click handler). User-configured remote detectors (`remoteDetectors` setting): request templates (json/form/multipart/raw, placeholders `{{text}}`, `{{image}}`, `{{image_base64}}`, `{{image_data_url}}`, `{{image_url}}`, `{{mime}}`), answer parsing (number at a path, or HF-style label/score list), validation, presets, cache tag `r-<sha256 prefix>`. Shared by background and options. No commercial service is built in — by Dirk's decision (v0.10). |
| `models.js` | Model manager: downloads from Hugging Face at one commit, verifies each file (LFS → SHA-256, small files → git blob SHA-1), self-tests, daily update check; a rejected version is remembered and not retried. Kinds: `image`, `text:<id>`. Repo can be `owner/name@revision` (e.g. `@refs/pr/1`). Cache tag = model id (+ `-j` if `joinLines`) + model file hash. |
| `localmodel.js` | Image model preprocessing (shortest edge 440, center crop 384, the model's mean/std from `IMAGE_MODELS`), calibration, threshold: below `flagAt` → `AI ?` with `rawScore` (floored, so a shown score is never below the threshold). |
| `textmodel.js` | Language detection (`browser.i18n.detectLanguage`, word-list fallback for en/de), routing to the first enabled matching text model, chunked inference (≤ 4 chunks), temperature calibration, threshold. Validates `humanClass` at every inference. Per-model `joinLines`: replace all whitespace incl. line breaks with one space before tokenizing (otherwise paragraph breaks are kept). |
| `cachestore.js` | `BucketCache`: java.util.HashMap layout (String.hashCode, spread, power-of-two table, chaining, resize at 0.75 with lo/hi split), one IndexedDB record per bucket, TTL 30 days, max 50k entries. Local only. Keys: `t:`, `i:`, `u:`, `v:`, `f:` (video frames: file URL, or page URL + duration for `blob:` videos); see README "Cache". |
| Sync (removed) | **Disabled in v0.11 by Dirk's decision ("for now").** Everything for it (`sync.js`, `SYNC.md`, `server/sync-server.js`, sync options, `syncShareUrls`/`sanitizeSourceUrl`, cache flags `l`/`r`, `pendingChanges`, `bucketDigests`) is on branch `feature/sync-server` (= v0.10.2). The v0.11 migration deletes the sync settings (token included) and cached results pulled from a server. To bring it back: merge that branch and reconcile with the `f:` video-frame cache keys. |
| `options.*` / `popup.*` | Simple settings auto-save on change and follow external changes (fixes "Save" overwriting popup changes). Text model list and remote detector list need "Save" (validated); remote detectors have a "Test" button. Popup shows the version and the "findings only" state the open tab actually uses. |
| `tools/german-model/` | Conversion script + model card for the German ONNX model (the 142 MB file is on Hugging Face, too big for git). |
| `PRIVACY.md` | Privacy policy (draft, Dirk responsible). Stays in the repo because the AMO listing links to its public URL. |
| `.github/workflows/release-amo.yml` | Release to AMO, started by hand on `main` (creates the tag) or by a pushed tag `vX.Y.Z` (see "Releasing to AMO"). Added by Dirk. |
| `.github/workflows/youtube-label-check.yml` | Weekly (Mon 05:23 UTC) + manual: `npm run test:live` against YouTube (labelled video zJNCkxpwsuY, auto-dubbed -zM0ZJzOhQg, plain dQw4w9WgXcQ); a failed scheduled run opens or comments on the issue "YouTube AI label check failed". Added at Dirk's request (v0.12.10). Not tested in Actions yet. |
| `tools/image-eval/` | Benchmark for image models (not packaged): Commons test set (`set.json`: 350 real pre-2022 images in 7 kinds, 471 AI images by generator), models pinned by revision + SHA-256 (`models.json`), ONNX Runtime Web WASM in Node, variants web / video frame / thumbnail, report with Wilson intervals. `parity.mjs` compares the add-on's canvas preprocessing (in Chromium) with the tool's sharp preprocessing. See its README. |
| `tools/text-eval/` | Measurement of the on-device text models (not packaged): pinned public data + Claude-written German texts, the add-on's own textmodel.js in Node with ORT WASM, `joinLines` on/off. See its README. |
| `tools/build-tokenizers/` | Reproducible build of `lib/tokenizers.min.js` (pinned versions, `npm run verify` compares byte for byte). Needed for AMO source review. |

## Models (defaults)
| Model | Repo | Notes |
|---|---|---|
| Image & video frames | `Thermostatic/community-forensics-low-quality-detector-2026-08@6fca3e7f…` (`community_forensics_low_quality_fp16.onnx`, 44 MB, MIT; since v0.12.4) | ImageNet mean/std, P = sigmoid(0.6352·logit − 0.2643), % shown only at ≥ 96 (`IMAGE_MODELS` in `models.js`). Pinned commit because the threshold depends on the calibration. Old default `angelhd25/ull-ai-image-detector` (fev v13, CLIP mean/std, plain sigmoid, threshold 65, tag `fev-t`) still works if set; unknown repos are treated like fev. v0.12.4 `dropStaleImageModel` deletes a downloaded model that no longer matches the settings. The first candidate (onnx-community CommunityForensics) was broken: random head. |
| English text | `hbhanushali/fakespot-ai-detector-onnx` (int8, Apache-2.0) | 2 classes, human = 0. |
| German text | `aliissa824/german-academic-ai-text-mmbert-small` (main; Dirk's PR #1 with the ONNX file was merged in Dec 2026), file `onnx/model_quantized.onnx` | 3 classes (human, ai_generated, ai_assisted), temperature from `calibration.json` (3.4476). **`joinLines: true`**: per the model author, no human training text had a line break, so line breaks are an AI signal (85 % of human texts split into paragraphs flagged vs. 4.6 %). Trained on academic texts from four LLMs; more false positives outside that domain. v0.12.3 migration (`migrateTextModels`) drops `@refs/pr/1` and sets `joinLines` once. |

## Measured results (keep these honest; re-measure before changing claims)
- Old style heuristic: AUC 0.52 (chance). Off by default.
- Old (before Dec 2026, too optimistic): English Fakespot human 1/65 flagged (HC3 + chat), ChatGPT-2022 59/59, Claude 0/9;
  German human news 1/60, current models 4/13, Claude 0/8.
- **Re-measured 2026-12-20** (`tools/text-eval`, add-on code + ORT WASM in Node, threshold 80; see its README for data and limits):
  - German mmBERT, `joinLines` on (default): human news 1/100, human Wikipedia (2023 dump) single paragraphs 11/100, short
    paragraphs joined like content.js 7/150; ChatGPT-5/DeepSeek answers (public set, provenance unverifiable) 3/100; Claude
    German texts 1/14. With `joinLines` off: 150/150 human Wikipedia texts with breaks flagged → `joinLines` must stay on.
    **The German model flags human encyclopedic text at least as often as AI text: a German `L` flag is no evidence.**
    At 98: Wikipedia 7 % / 1 %, AI 2 %, Claude 0–1/14 — a higher threshold does not fix it.
  - English Fakespot (TextSight control set: pre-2022 human Wikipedia 155, non-native academic papers 183, literature 306;
    56 AI texts from 2026, genre-matched): human Wikipedia 32 % flagged (19 % with paragraph breaks), papers 21 % (16 %),
    literature 6 % (3 %); GPT-4.1 / gpt-oss / Claude Haiku 4.5 all caught, Claude Opus 5 6/12, Qwen 3.8 7/8 (3/8 with breaks).
    No line-break bias (breaks lower scores slightly) → `joinLines` stays off for English.
  - Not decided yet (Dirk): what to do about the false positives (disable German model by default? raise thresholds? genre warning?).
- Rejected: GPTTrace-150M (15/48 short human texts flagged; flags any German text; 0/5 long Claude texts), XLM-R "multilingual" (58/60 human flagged), tmr, e5-small-lora, ModernBERT-ai-detector.
- Image models (`tools/image-eval`, Commons set: 350 real pre-2022 images in 7 kinds, 278 AI images uploaded 2025+,
  193 from 2022–24; scored by Dirk, Dec 2026; `results/report.md`). Web-size image, real flagged / ai-current caught:
  fev v13 (current) at 0.65: 9 % / 63 %, AUC 0.866. Thermostatic low-quality at 0.9: 12 % / 86 %, AUC 0.936.
  Thermostatic frontier at 0.65: 30 % / 92 % (its card threshold is far too low for web images), AUC 0.933.
  At 5 % real flagged (threshold chosen on this set, optimistic for all): fev 48 %, frontier 77 %, low-quality 77 %
  (frame: 54 / 68 / 65 %; thumbnail: 43 / 65 / 62 %). Weak spots for all: digital art, CGI, illustrations
  (low-quality at 0.9: 18 %, 22 %, 18 % flagged); Midjourney, Canva, Gemini caught least.
  No case for a separate video model: frontier and low-quality are within each other's intervals on frames.
  Held-out check (`threshold.mjs`: threshold picked on a random half for 5 % real flagged on web images, measured on
  the other half, 300 splits; medians, 5–95 % range): low-quality threshold 0.964 (0.951–0.974) → web 5.1 % real
  flagged / 77 % ai-current caught (72–82), frame 4.7 % / 65 %, thumbnail 0.6 % / 49 %. fev v13 at the same 5 % on web
  (threshold 0.958): 48 % caught. Frontier needs 0.996 (0.991–0.999) for the same, too close to 1 to be stable.
- Add-on code path (real `ort/`, `models.js`, `localmodel.js`, real low-quality model, in Chromium, not Firefox) vs. the
  benchmark tool on 54 local images: same badge decision at 96 for 54/54, max |Δ| 21 points (canvas resize).
- Preprocessing: the add-on's canvas resize (localmodel.js, measured in Chromium) vs. the model cards' bicubic resize:
  mean |Δp| 0.024, max 0.196 on 25 images, no verdict flip at 0.65. Not measured in Firefox.
- Int8 in Firefox's WASM runtime differs slightly from native ONNX Runtime; choose thresholds on WASM scores.

## How to test
Committed tests: `tests/` (`cd tests && npm install && npm test`, `node:test`, devDeps `fake-indexeddb`, `jsdom`).
They cover `remote.js`, `background.js` (vm context, model code stubbed), the options page, the YouTube label in `content.js` (jsdom), `ytlabel.js` on saved YouTube answers, and `scripts.test.js`: all background scripts (and all content scripts) loaded together in manifest order, as Firefox does. Extend them with every change.
Not yet covered by committed tests (approach that worked earlier):
- Background / model code: run the real files in Node with `vm` contexts and shims (`browser.storage`, `caches`, `fetch`),
  with `onnxruntime-web`'s `ort.node.min.mjs` (same WASM kernels as Firefox).
- Content script and options page: jsdom with stubbed `IntersectionObserver`, `getBoundingClientRect`, image `complete/naturalWidth`.
- Lint: `npx web-ext lint --self-hosted --ignore-files "tools/**" "tests/**" "web-ext-artifacts/**" "CLAUDE.md" ".github/**"`. Expect 0 errors and 1 warning (inside vendored ONNX Runtime).
- **Never tested in a real Firefox by Claude.** Dirk tests manually. Ask him for screenshots and the console line `[AI Content Badges x.y.z] active · findings only: on/off`.

## Open items
- Text models: re-measured Dec 2026 (see "Measured results"); decision on the false positives pending (Dirk).
- v0.12.4 switched the image model to Thermostatic low-quality with threshold 96 (Dirk's decision after the benchmark).
  Needs Dirk's real-Firefox test (first download 44 MB, badges on images and videos). Possible next step: make the
  add-on's resize match the model cards' bicubic resize (measured gap up to 21 points on single images).
  Wikimedia blocks image downloads from the cloud's shared IP; benchmark downloads must run on Dirk's machine.
- Candidates checked and rejected for on-device use: Smaug-AI-Image-Detector (439M params, no ONNX; possible as remote
  detector), OpenFake-SwinV2 (CC-BY-NC, flags text graphics), DeMamba / ResNet50 video detectors (weak or tiny evaluations).
- Remote detectors are tested only against a local Node test server, not against a real classifier server.
- AMO: the add-on passed Mozilla's review (Dec 2026); ask Dirk which version number was approved.
  Listing text and reviewer notes stay out of the repo (Dirk's decision, v0.12.1); give such material to him directly.
  The release workflow is the exception: Dirk added it himself. AMO licence: custom "GPL-3.0-or-later"
  (AMO only predefines GPL-3.0-only). If sync comes back, it needs `browsingActivity`/`websiteContent` consent too.
- Possible next features discussed: right-click "check this text with a remote detector";
  a grey raw score on `?` badges (Dirk did not ask for it; off by default if added).
- v0.12.5: unreadable images (other URL schemes, SVG, > 8 MB) give `AI –`, not `AI ?` (was a core-rule bug). `blob:` reading confirmed by Dirk in Firefox on ChatGPT (fetch path: C2PA label read, `AI 99% M`); canvas fallback untested.
  Video frames confirmed by Dirk in Firefox on YouTube (v0.12.5): real presenter 6 % → `AI ?`; space-ship scene 99 % → `AI 99% L`
  (unknown whether that video is AI or CGI; CGI is a known false-positive weak spot). Captured frames include site overlays (captions, labels).
- v0.12.6: YouTube's own AI label → `AI 90% M` (content.js `youtubeLabel`). Found by Dirk (Dec 2026, German UI): description
  `yt-list-item-view-model` with title "Wie wurde dieser Inhalt erstellt?" and trailing label "Mit KI erstellt" (+ chevron icon
  element, so element-text/leaf matching misses it; v0.12.6 matched titles and failed in Firefox; v0.12.7 matches single text nodes).
  In `ytInitialData`: `structuredDescriptionContentRenderer…listItemViewModel.trailingLabel.content`, and a `videoPrimaryInfoRenderer`
  badge (`label` "KI", accessibility "KI-Hinweis: Inhalt wurde mit KI erstellt"); `ytInitialData` is stale after in-page navigation. The same section holds "Auto-dubbed" and "Captured with a camera"; the help link
  (support answer 15447836) is shared by all, so only the title distinguishes them; titles are localised (only en/de known).
  "AI-generated video summary" / answer 14089423 is YouTube's own summary, not a label. The item exists with the description collapsed
  and `ytd-watch-flexy` has `video-id` (Dirk's check). Confirmed by Dirk in Firefox (v0.12.7): `AI 90% M` on the labelled video; after switching videos the badge resets (`AI …`, then a new frame check). Untested: Shorts.
  Also fixed: YouTube swaps videos in place (same `<video>`), the badge kept the previous video's result; now redone on each new address.
- YouTube Data API: `status.containsSyntheticMedia` exists (added 2024-10-30) but per the docs is "echoed in write responses,
  not returned by `videos.list`" — no official read access to YouTube's AI label (checked Dec 2026).
- v0.12.9 (Dirk's choice "Englische Daten laden"): content.js asks `youtubei/v1/next` (the page's own internal endpoint, not
  documented) via `content.fetch`, `credentials: "omit"` (no consent wall, no change to the user's language), `hl: "en"`, client
  version from `ytcfg` (fallback constant). English data for zJNCkxpwsuY: `howThisWasMadeSectionViewModel.bodyHeader` "Made with AI"
  (body "Sounds or visuals were altered or fully generated"), title badge accessibility "AI: Content was made with AI"; an auto-dubbed
  video has the same section with bodyHeader "Auto-dubbed" and no badge. Only description panels and title badges are searched;
  answers for another video id are rejected. The visible-page check (de/en) stays as fallback. PRIVACY.md item 2 describes the request.
  Untested in Firefox: whether YouTube accepts the request from the content script.
- v0.12.8 and v0.12.9 were broken: `const hex` in background.js collided with `function hex` in models.js (one shared scope),
  background.js did not load, every badge showed `AI ? !` "Receiving end does not exist" (Dirk, Dec 2026). Fixed in v0.12.10 (Dirk: "looks good" in Firefox; not confirmed which source the YouTube label came from);
  `tests/scripts.test.js` now catches such collisions. Never give a top-level name in one background script that another uses.
- Extend `tests/` to the model code (real ONNX inference) and the content script.
- Dec 2026 feature round (Dirk's order 5, 6, 1, 3, 4, 2): v0.13.0 findings only default, text re-measure, v0.14.0 right-click
  check, v0.15.0 C2PA verification, v0.16.0 explanation card are merged to main, **untested in Firefox** (Dirk tests all at once;
  not submitted to AMO). Feature 2 (AI labels of Instagram/Facebook/TikTok/Pinterest) waits for saved sample pages from Dirk
  (labelled + unlabelled post per platform); the cloud cannot reach those sites, and selectors must not be guessed.
  Firefox-specific risks to check: `menus` permission prompt on update, `menus.getTargetElement`, WebCrypto RSA-PSS /
  Ed25519 / P-521 in NSS (only Node and Chromium tested).

## Releasing to AMO
Automated by `.github/workflows/release-amo.yml` (Dirk's file; changed at his request in Dec 2026: start by hand, the workflow sets the tag).
1. Bump `version` in `manifest.json`, merge to `main`.
2. Actions → "Release to AMO" → "Run workflow" on `main` (optional input: release title). The job stops if tag `vX.Y.Z`
   already exists. Alternatively push a tag `vX.Y.Z` yourself (must equal the manifest version).
3. The job runs: tests (`tests/`), `npm run verify` in `tools/build-tokenizers`, web-ext lint, a source zip via `git archive`,
   `web-ext@10.10.0 sign --channel listed --approval-timeout 0 --upload-source-code <zip>`, and only after a successful
   submission creates the tag (on the checked commit) and the GitHub release with the unsigned package and the source zip.
   An existing release for the tag is kept; only the files are uploaded (`gh release upload --clobber`).
- v0.12.10 (Dec 2026): Dirk created tag + release by hand; AMO submission succeeded (AMO version 6890846), the old last step
  failed on "release already exists", so that release has no files. Never re-run a release job after a successful submission.
- Tags created by the workflow with `GITHUB_TOKEN` do not trigger the workflow again (GitHub rule), so there is no second run.
- Claude cannot push tags from its cloud session (proxy 403); Dirk starts releases.
- Secrets (repo settings, set by Dirk): `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` (AMO API key page). Never put them in files.
- "Listed" means submitted, not live: the minified `ort/` and `lib/tokenizers.min.js` mean every version goes to manual
  review; AMO publishes it when approved. Nothing waits for that (`--approval-timeout 0`), so no signed `.xpi` is downloaded.
- No release notes are sent (`--amo-metadata` not used, untested). A version number can only be used once on AMO:
  if a submission fails after upload, bump the version instead of re-tagging.
- `--ignore-files` in the workflow must match the lint command above; add new non-extension folders to both.

## Conventions
- Bump `manifest.json` version for every delivered change; Dirk installs `.xpi` files via `about:debugging`.
- After an add-on update, open tabs must be reloaded (F5); the content script copes with stale copies, but say so.
- Changing a file that Firefox caches (icons): use a new file name. The logo is `icons/logo-a-question.svg`.
- Commit messages end with the Co-Authored-By line for Claude.
