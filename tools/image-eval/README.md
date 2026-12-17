# Image detector benchmark

Compares on-device AI-image detectors on images from Wikimedia Commons, in the same runtime the add-on uses
(ONNX Runtime Web, WASM, one thread). Not part of the add-on; nothing here is packaged.

## Run

```bash
cd tools/image-eval
npm ci
npm run models                 # downloads the ONNX files in models.json at pinned revisions, checks SHA-256
node --no-warnings build-set.mjs --download   # same images as set.json (or: npm run set, to pick a new set)
node --no-warnings score.mjs fev-v13          # one process per model; they can run in parallel
node --no-warnings score.mjs thermo-frontier
node --no-warnings score.mjs thermo-lowq
npm run report                 # -> results/report.md, results/summary.json
```

Behind a proxy that Node's `fetch` does not pick up by itself, set `NODE_USE_ENV_PROXY=1` (Node ≥ 22.21).
Scoring is resumable: results are appended to `cache/scores/<model>.jsonl`.

## What is measured

- **Models** (`models.json`): the add-on's current image model (fev v13) and the two Thermostatic 2026-08 models
  (frontier, low-quality). Each score is the calibrated probability from the model card.
- **Test set** (`set.json`, titles and licences of Commons files; the images are not in git):
  - real: uploaded before 2022, by kind (photo, digital art, painting, illustration, drawing, screenshot, CGI),
    and in no AI-related category;
  - `ai-current`: in "AI-generated images by software", uploaded 2025 or later, at most 30 per generator;
  - `ai-older`: same, uploaded 2022–2024, at most 15 per generator.
- **Variants** (`lib.mjs`): `web` = the Commons thumbnail (≤ 1280 px); `frame` = 640 px + JPEG 92, like a captured
  video frame; `thumb` = 320 px + JPEG 75.
- **Output**: real images flagged and AI images caught at several thresholds, per kind and per generator,
  ROC AUC, and AI caught at 5 % / 10 % real flagged.

## Limits

- Labels are Commons categories, not verified one by one.
- Preprocessing uses sharp (bicubic, as the model cards' PIL), not Firefox's canvas.
- fev v13 used 816 Commons images as hard negatives in training; Commons real images may favour it.
- Real images are pre-2022 uploads; today's web photos (newer phones, heavier processing) may score differently.

## Wikimedia rate limits

Commons limits API calls and image downloads per IP. The scripts wait as told (`Retry-After`), pace requests and cache
API answers in `cache/api/`. From shared cloud IPs the image host may refuse downloads for long periods; run the
download from a normal connection then. The API answers are cached, so `build-set.mjs` itself is cheap to re-run.

## Preprocessing check

`node parity.mjs [n]` runs the add-on's own `localmodel.js` preprocessing in Chromium (Playwright) and compares
the fev v13 score with this tool's sharp preprocessing on n downloaded images. Chromium's canvas is not Firefox's.

## Choosing a threshold

`node threshold.mjs [targetFpr] [splits] [variant]` picks, on a random half of the images, the threshold at which
`targetFpr` of the real images are flagged (on all variants, or only on `variant`), and measures real flagged and
ai-current caught on the other half. Needs the scores in `cache/scores/`.
