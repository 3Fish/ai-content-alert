# AI Content Badges (Firefox)

Marks text blocks, images and videos with a badge like `AI 87% A`.
The letter tells you where the number comes from:

| Badge | Source | How much to trust it |
|---|---|---|
| `M` | Embedded provenance metadata: Content Credentials (C2PA, signature checked), IPTC `trainedAlgorithmicMedia`, SD/ComfyUI parameters, generator names; on YouTube, the site's own "Made with AI" / "Mit KI erstellt" label (90 %) | Strong when present, but most platforms strip metadata. 99 % only for verified Content Credentials (see below); unsigned or unverifiable labels are claims (90 %, edited 80 %). YouTube's label depends on creators disclosing, and only English and German titles are recognised |
| `A` | A remote detector you configured yourself (any HTTP classifier, see below) | As good as that classifier — the add-on cannot judge it |
| `L` | On-device model: images, video frames, and text (a % only at the model's threshold — images 96 %, text 80 % — otherwise `AI ?`) | Images: medium; catches ~3 in 4 AI images from 2025–26 generators, wrongly flags ~1 in 20 real images (own test, see below). Text: weak; flags many human encyclopedic and academic texts (English ~1 in 5, German ~1 in 10 Wikipedia paragraphs), see below |
| `H` (dashed, `~`) | Old style heuristic, **off by default** | Measured at chance level (AUC 0.52). Don't use it |
| `AI ?` | No evidence | Does **not** mean human-made |

Hover over a badge for the details, or click it (or press Enter on it) for a card that explains the result, what the letter means and what the badge does not say (since v0.16.0).

**Findings only (on by default since v0.13.0):** badges appear only for scores of at least 70 % (adjustable). Switch it off in the toolbar popup or the options to see every badge, including `AI ?` and `AI –`.
Unclear and unchecked items then get no badge. No badge does not mean "made by a person": most content from current AI models is not detected.

**Right-click check (since v0.14.0):** select text and choose "Check selected text for AI", or right-click an image and choose
"Check this image for AI". A card next to it shows the badge, what it means and the details. This works on every page where
the add-on runs, including sites you switched off and with "findings only". Selections under 150 characters are not checked;
under 400 characters the card warns that the result is less reliable. Uses the same detectors as the badges (a remote
detector only if you set one up and allowed sending). Not available inside frames, on Firefox's own pages, in the add-on
store or in PDFs (the add-on cannot run there).

**Content Credentials (since v0.15.0):** the add-on checks C2PA credentials in JPEG, PNG, WebP and MP4/MOV files itself
(`c2pa.js`, no server involved): the signature over the claim, the hash of every assertion (so the AI label is covered),
the binding to the picture (`c2pa.hash.data`: credentials copied into another picture fail), and the signer's certificate
chain against the C2PA Trust List (bundled, `c2pa-trust.js`).
| Credentials | Badge |
|---|---|
| intact, signer on the C2PA Trust List, picture unchanged since signing | `AI 99% M` (generated) / `AI 90% M` (edited) |
| intact, but signer not on the list, or binding not checkable (videos, files over 8 MB) | `AI 90% M` / `AI 80% M`, the tooltip calls it the signer's claim |
| signature broken, assertions changed, or picture changed after signing | label ignored; the image is checked like one without credentials, the tooltip says why |
Not checked: time-stamps, revocation (OCSP), certificate profile. Many files signed before the C2PA Conformance Program
(e.g. Adobe's older certificates) chain to CAs that are not on today's list, so they count as claims. The bundled trust list
must be updated by hand (`tools/c2pa-trust/build.mjs`); the list says when its next version is due.

## Install (temporary, for testing)
1. Open `about:debugging#/runtime/this-firefox`
2. Click "Load Temporary Add-on…" and pick `manifest.json` (or the `.xpi`)
3. Open the options from the toolbar popup. Everything works without accounts or keys; remote detectors are optional.

Privacy policy: [`PRIVACY.md`](PRIVACY.md).

A permanent install in release Firefox without AMO listing needs a signed add-on:
`npx web-ext sign --channel=unlisted --api-key=… --api-secret=…` (free AMO account).
Or use Firefox Developer Edition/Nightly with `xpinstall.signatures.required = false`.

Requires Firefox 142+ because of the `data_collection_permissions` key.

## Remote detectors
No service is built in and nothing needs an account. In the options (Remote detectors) you can add any classifier that answers over HTTP:
a model you serve yourself, one on your network, or a service you trust. Each entry is a request description, in the style of
REST integrations such as Home Assistant's RESTful sensor (`remote.js`):

| Field | Meaning |
|---|---|
| Content type | Text, or images & video frames |
| Languages | Text only: codes such as `en`, `de`, or `*` |
| Method, URL | `POST`, `PUT` or `GET`. Placeholders in the URL are URL-encoded |
| Headers | One `Name: value` per line, e.g. `Authorization: Bearer …` |
| Body type | `json` (template), `form` / `multipart` (`name=value` lines), `raw` (the text or image bytes as the body) |
| Body template | Placeholders `{{text}}`, `{{image}}` (multipart file), `{{image_base64}}`, `{{image_data_url}}`, `{{image_url}}`, `{{mime}}`. In JSON they become JSON strings |
| Answer format | `number`: a value at a path (`result.ai_probability`, `[0].score`, `$.a.b`). `labels`: a Hugging Face-style list `[{"label","score"}]` (also `[[…]]`, `{"labels":[],"scores":[]}`, `{"AI":0.9}`); the named label(s) are added up |
| Value for 100 %, value means | `1` for probabilities, `100` for percentages; "human" inverts the score |
| Show % from | Below this, the badge says `AI ?` and the tooltip shows the raw score (like the on-device text models). 0 = always show |
| Timeout | Seconds |

Templates in the options cover the common shapes: JSON in / probability out, Hugging Face-style label lists for text and images
(raw upload), multipart upload, and base64 in JSON. A **Test** button sends a short sample text or a small generated image and shows the answer.

Rules:
- For each text or image the **first enabled** matching detector is used (order with ↑). If it fails, times out or the per-page limit is reached,
  the on-device check is used instead, and that fallback result is not cached.
- **Consent:** nothing from a page is sent until you allow it in Firefox's own data collection prompt (shown when you save an enabled detector).
  "Website content" is always needed; "browsing activity" only for detectors that send `{{image_url}}`. Without consent the detector is skipped
  and the on-device check is used. The manifest declares `required: ["none"]`, `optional: ["websiteContent", "browsingActivity"]`.
- Requests are sent without cookies. Plain `http://` is only accepted for localhost and the local network.
- Detectors that only take `{{image_url}}` cannot check video frames or `blob:` images (they have no web address) and report `AI –` for them.
- Results are cached under a tag derived from the request and answer settings (not from the headers, so a new token keeps the cache).

## Models: download and updates
All models come from Hugging Face. None of them are in the install file, because together they exceed Mozilla's 200 MB signing limit.
`models.js` handles them:
- **Download:** on first use, all files of one version at the same commit.
- **Verification:** large files are checked against the SHA-256 the Hub reports, small files against their git hash.
- **Self-test:** a new version must load and produce valid output before it is used.
- **Updates:** checked once a day. A version that fails a check is rejected, remembered, and the old version keeps running.
- **Cache keys** include the model file's hash, so results of an old version are not reused.

| Model | Default repo | Size |
|---|---|---|
| Images & video frames | `Thermostatic/community-forensics-low-quality-detector-2026-08` (pinned commit, so no updates) | 44 MB |
| Text, English | `hbhanushali/fakespot-ai-detector-onnx` | 129 MB |
| Text, German | `aliissa824/german-academic-ai-text-mmbert-small` (file in `onnx/`) | 176 MB |

### Text models for any language
Text models are a list in the options (Models → Text models). Each entry has:
- **Languages:** two-letter codes, or `*` for any language.
- **Repo:** an optional `@branch`, such as `@refs/pr/1`.
- **File names:** the ONNX model, `tokenizer.json`, `tokenizer_config.json`, and an optional calibration JSON with a `temperature`.
- **"Human" class:** the index of the model's output that means "human".
- **Replace line breaks with spaces:** for models trained on texts without line breaks, which take a line break as a sign of AI. On for the German default.
- **Threshold** and **max tokens**.

The text's language is detected with Firefox's built-in detector (`browser.i18n.detectLanguage`). Word lists for English and German are a fallback. The first enabled model whose languages match is used.
Requirements for a model: an ONNX file that takes `input_ids` (+ `attention_mask`) and outputs one logit per class, and a Hugging Face `tokenizer.json`.
A new or changed model is self-tested before use, including a check that the "human" class exists. The same check runs at every inference.
Only English and German come preset. They were the only two we measured.

### German model
No browser-ready copy of the German model is public. The folder `german-ai-text-mmbert-small-onnx` (delivered separately) holds an int8 ONNX conversion of
`aliissa824/german-academic-ai-text-mmbert-small`, plus its model card and `convert.py`. To use it:
1. Create a model repo on huggingface.co, e.g. `your-name/german-ai-text-mmbert-small-onnx`.
2. Upload the folder's contents, keeping `onnx/model_quantized.onnx` in its subfolder: `huggingface-cli upload your-name/german-ai-text-mmbert-small-onnx ./german-ai-text-mmbert-small-onnx .`
3. Enter the repo name in the options under Models → German text.

The original repo now contains the ONNX file as `onnx/model_quantized.onnx` (our pull request #1, merged), and the default uses it. Uploading to your own repo is no longer needed.

Limits, from the model's author:
- **Line breaks:** none of the human training texts contained a line break, but most AI texts did, so the model learned line breaks as an AI signal.
  In the author's tests, 85 % of human texts split into paragraphs were flagged as AI (4.6 % without line breaks).
  The add-on therefore replaces all line breaks with spaces before this model scores a text (option "Replace line breaks with spaces").
  Up to v0.12.2 it did not, and short paragraphs were joined with blank lines, so earlier German results could be wrong.
  Measured in Dec 2026: without this, all 150 human Wikipedia texts with paragraph breaks were flagged; with it, 7 (`tools/text-eval`).
- **Scope:** trained on German academic texts from four LLMs. It misses many texts from newer models, and on non-academic texts it flags human writing more often than in its own domain.
  Its score is a hint, not proof.


## On-device image model
- Model (since v0.12.4): Thermostatic `community-forensics-low-quality-detector-2026-08`, a fine-tune of Community Forensics
  ViT-Small/16@384, MIT license (https://huggingface.co/Thermostatic/community-forensics-low-quality-detector-2026-08),
  fp16 ONNX, 44 MB, pinned to the measured commit. Run with ONNX Runtime Web (WASM, bundled in `ort/`, MIT).
- Preprocessing: shortest edge to 440, center crop 384, ImageNet mean/std. Output: P(AI) = sigmoid(0.6352 · logit − 0.2643)
  (the repo's calibration). A % is shown only at 96 % or more; below that the badge says `AI ?` and the tooltip gives the score.
- Own test (`tools/image-eval`, Wikimedia Commons: 350 real images uploaded before 2022 in 7 kinds, 278 AI images uploaded
  2025 or later). Threshold picked on half of the images, measured on the other half (median of 300 splits):
  | Image | Real images flagged | AI images (2025+) caught |
  |---|---|---|
  | Full size (web) | ~5 % (2–10 %) | ~77 % (72–82 %) |
  | 640 px, like a video frame | ~5 % | ~65 % |
  | 320 px thumbnail | ~1 % | ~49 % |
  Digital art and 3D renders are flagged more often (~1 in 8); Midjourney, Canva and Gemini images are caught least.
  The previous model (fev v13) caught 48 % at the same 5 % real flagged. Real images in the test are older uploads;
  today's photos were not measured.
- Other models can be set by repo in the options ("Models"); `angelhd25/ull-ai-image-detector` (fev v13, threshold 65 %) is supported.
- Speed: about 1.5–2 s per image on one CPU thread. Images are processed one at a time.

## On-device text model
- English model: Fakespot `roberta-base-ai-text-detection-v1` (Apache-2.0), int8 ONNX conversion `hbhanushali/fakespot-ai-detector-onnx`.
- Tokenizer code: `@huggingface/tokenizers` (Apache-2.0), bundled as `lib/tokenizers.min.js`. Tokenizer files are downloaded with each model. Its output matched transformers.js on 137 of 137 test texts.
- **Re-measured in Dec 2026** (`tools/text-eval`, the add-on's own code, threshold 80). The earlier numbers below were too optimistic:
  | | English (Fakespot) | German (mmBERT) |
  |---|---|---|
  | Human Wikipedia paragraphs flagged | 19–32 % (pre-2022) | 5–11 % (2023 dump) |
  | Other human text flagged | papers by non-native authors 16–21 %, literature 3–6 % | news 1 % |
  | AI texts caught | GPT-4.1, gpt-oss, Claude Haiku 4.5: all; Claude Opus 5: ~half; Qwen 3.8: 3–7 of 8 | ChatGPT-5/DeepSeek (unverified): 3 %; Claude: 1 of 14 |

  On encyclopedic or academic text an `L` text badge is often wrong; for German it is no evidence of AI at all on these sets.
  Details, data and limits: `tools/text-eval/README.md`.
- Earlier test (before Dec 2026): 60 human and 60 ChatGPT answers from HC3, 11 answers by a current model, 6 human chat messages. Scores were computed with the WASM runtime Firefox uses:

| | flagged at ≥ 80 % |
|---|---|
| human (HC3 + chat) | 1 / 65 |
| ChatGPT (2022) | 59 / 59 |
| current model | 0 / 9 |

  That set made the model look precise; the Dec 2026 measurement shows it is not on encyclopedic and academic writing.
- Other local models tested and rejected: tmr-ai-text-detector and e5-small-lora flagged most human texts; ModernBERT-ai-detector flagged 3 of 6 chat messages; chatgpt-detector-roberta was trained on HC3, so its results are not comparable.

## Cache
Results are stored on the device only, in a HashMap-style bucket cache in IndexedDB (`cachestore.js`), for 30 days (at most 50,000 entries).
The same text, image or video is not classified again:

| Key | Content |
|---|---|
| `t:<detector>:<fp128>` | Text result. First 128 bits of SHA-256 of the whitespace-normalised text |
| `i:<detector>:<fp128>` | Image result. First 128 bits of SHA-256 of the image bytes |
| `u:<sha256 of URL>` | Image address → image fingerprint, so revisits skip the download |
| `v:<sha256 of URL>` | Video file metadata result |
| `f:<detector>:<sha256 of video id>` | Video frame result. Video id = file address, or for streamed (`blob:`) videos the page address plus the video's length in seconds |

The detector tag (model version, remote detector settings) is part of the key, so a changed detector never reuses old results.
Failed checks and results that depend on the moment (tab hidden, budget used up, fallback after a failed remote call) are not cached.
Nothing is shared: syncing with a server was removed in v0.11 and lives on the branch `feature/sync-server`.

## Known limits
- **Video:** only the visible frame is screenshotted (via `tabs.captureVisibleTab`), once at load and once after playback starts. One frame plus JPEG recompression makes this weak. Video files with a plain http(s) source (MP4/MOV) are checked for Content Credentials where the C2PA specification (2.2, A.5) puts them: the top-level C2PA `uuid` box after `ftyp`, an update box at the end of the file (found by jumping from box to box with range requests, not by downloading the video), an XMP box, or a manifest the server links with `Link: rel=c2pa-manifest`. Signatures are not verified. WebM and Ogg have no C2PA embedding. Streamed videos (`blob:`, e.g. YouTube) have no file to check.
- **Not scanned:** CSS background images, `<canvas>`, images inside iframes, and text shorter than the minimum length (default 400 characters).
- **Privacy:** with a remote detector switched on, the analysed content of that type is sent to its server. Header values (tokens) are stored unencrypted in the browser profile, like all settings. Image downloads use your cookies, just like the page does.
- **Load:** results are cached on disk and remote calls are capped per page load (default 25).

## Build
Package the extension (everything except `tools/` and `tests/`) as an `.xpi`:
```
zip -r ai-content-badges.xpi manifest.json *.js *.html *.css icons ort lib README.md PRIVACY.md LICENSE NOTICE
```
or `npx web-ext build --ignore-files "tools/**" "tests/**" "web-ext-artifacts/**" "CLAUDE.md"`.

## Tests
```
cd tests && npm install && npm test
```
Node 20+. Covers `remote.js` (against a local HTTP server), `background.js` in a `vm` context with `fake-indexeddb`
(migration, remote routing, on-device fallback, cache, per-page limit) and the options page in jsdom.
The on-device models are stubbed; nothing is downloaded.

`tools/german-model/` holds the conversion script and model card for the German ONNX model. The model file itself is too large for git; it lives on Hugging Face.

## Source code for reviewers (AMO)
Everything in the add-on is plain, unminified source except two folders:
- `ort/`: ONNX Runtime Web **1.31.1**, unmodified. The three files are byte-identical to `dist/` of the npm package `onnxruntime-web@1.31.1`
  (`ort.wasm.min.js`, `ort-wasm-simd-threaded.mjs`, `ort-wasm-simd-threaded.wasm`).
- `lib/tokenizers.min.js`: esbuild bundle of `@huggingface/tokenizers@0.2.0`. Rebuild and compare byte for byte with
  `cd tools/build-tokenizers && npm ci && npm run verify` (instructions in `tools/build-tokenizers/README.md`).

Models are downloaded at run time from Hugging Face as data (ONNX weights, tokenizer JSON), pinned to one commit and checked against the
SHA-256 / git hash the Hub reports (`models.js`). No code is downloaded.

## Licence
Copyright (C) 2026 Dirk Peters. Licensed under the [GNU General Public License v3.0 or later](LICENSE) (SPDX `GPL-3.0-or-later`).
Anyone, companies included, may use the add-on for any purpose. Whoever distributes it, changed or not, must pass on the
complete source code under the same licence. See `NOTICE`.

## Third-party code
These keep their own licences (see `NOTICE`):
- `ort/`: ONNX Runtime Web (MIT, see `ort/LICENSE`)
- `lib/tokenizers.min.js`: `@huggingface/tokenizers` (Apache-2.0), bundled with esbuild (licence in `lib/tokenizers.LICENSE`)
- Models downloaded at run time: the licence in each model's Hugging Face repository (defaults: MIT for the image model, Apache-2.0 for the English text model; the German model's licence is on its model card)
