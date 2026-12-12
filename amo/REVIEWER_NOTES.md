Notes for reviewers — AI Content Badges

What it does
Marks text blocks, images and videos on web pages with a badge estimating how likely they were made by AI
(e.g. "AI 90% L"; the letter names the source of the number). Everything runs on the device by default.

Generated / third-party code (everything else is plain, unminified source)
1. ort/ — ONNX Runtime Web 1.31.1, unmodified. ort.wasm.min.js, ort-wasm-simd-threaded.mjs and
   ort-wasm-simd-threaded.wasm are byte-identical to dist/ in the npm package onnxruntime-web@1.31.1:
     npm pack onnxruntime-web@1.31.1 && tar xzf onnxruntime-web-1.31.1.tgz
     cmp package/dist/ort.wasm.min.js ort/ort.wasm.min.js   (same for the other two files)
   The single web-ext lint warning (UNSAFE_VAR_ASSIGNMENT, dynamic import) is inside this vendored file.
2. lib/tokenizers.min.js — esbuild bundle of @huggingface/tokenizers 0.2.0. Reproducible byte for byte from the
   source package (versions pinned in package-lock.json):
     cd tools/build-tokenizers && npm ci && npm run verify
   Expected: "identical: ../../lib/tokenizers.min.js". Requires Node.js 20+ (tested with Node 22, Linux).

Content security policy
"script-src 'self' 'wasm-unsafe-eval'" — needed to instantiate the bundled ONNX Runtime WebAssembly. No eval, no remote scripts.

Downloaded at run time: data only, no code
Model weights (ONNX) and tokenizer JSON are downloaded from huggingface.co at a pinned commit, on first use.
Each file is verified against the hash the Hub reports (LFS: SHA-256, small files: git blob SHA-1) and a new
version must pass a self-test before it is used (models.js). These requests carry no user data.
The default German text model is loaded from an open pull request (refs/pr/1) on the model's repository that adds
an ONNX export; the PR was opened by the add-on's author and is pending the model owner's merge.

Permissions
- <all_urls>: the content script reads text/images/videos on any page; the background downloads page images
  (with the page's cookies, like the page itself) to analyse them, and reaches user-configured remote detectors.
- tabs: tabs.captureVisibleTab to screenshot the visible frame of a playing video for analysis.
- storage: settings and the model registry.
- IndexedDB / Cache API: local result cache (30 days) and downloaded model files.

Data collection (data_collection_permissions)
required: none. optional: websiteContent, browsingActivity.
By default no page data leaves the device. Users can add their own remote detection servers in the options;
before any page content is sent, the add-on calls permissions.request({ data_collection: [...] }) from the
options page's Save/Allow click handler, and the background checks permissions.contains() before every request
(background.js, runRemote). browsingActivity is requested only for detectors that send an image's address.
No commercial or author-operated service is built in. Privacy policy: PRIVACY.md in the source.

How to test quickly
1. Install, open any news article: text paragraphs and images get badges after the models download
   (image model 88 MB, English text model 129 MB, from huggingface.co).
2. Options → Remote detectors: "… or start from a template", enter any URL, press Test (sends only a built-in sample).
   Enable it and Save: Firefox shows the data collection prompt.
Tests: cd tests && npm install && npm test (Node 20+).
