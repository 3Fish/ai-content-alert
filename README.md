# AI Content Badges (Firefox)

Marks text blocks, images and videos with a badge like `AI 87% A`.
The letter tells you where the number comes from:

| Badge | Source | How much to trust it |
|---|---|---|
| `M` | Embedded provenance metadata: C2PA/IPTC `trainedAlgorithmicMedia`, SD/ComfyUI parameters, generator names | Strong when present, but most platforms strip metadata |
| `A` | Detection API: Pangram or GPTZero for text, Sightengine for images and video frames | Best available, still wrong sometimes, especially on edited content |
| `L` | On-device model: images, video frames, and English text (text shows a % only at 80 % or more, otherwise `AI ?`) | Medium. Catches ~3 in 4 images from the newest generators, wrongly flags ~1 in 10 real web images |
| `H` (dashed, `~`) | Old style heuristic, **off by default** | Measured at chance level (AUC 0.52). Don't use it |
| `AI ?` | No evidence | Does **not** mean human-made |

Hover over a badge for the details.

**Findings only:** an option (also in the toolbar popup) shows badges only for scores of at least 70 % (adjustable).
Unclear and unchecked items then get no badge. No badge does not mean "made by a person": most content from current AI models is not detected.

## Install (temporary, for testing)
1. Open `about:debugging#/runtime/this-firefox`
2. Click "Load Temporary Add-on…" and pick `manifest.json` (or the `.xpi`)
3. Open the options from the toolbar popup and add API keys.

A permanent install in release Firefox needs a signed add-on:
`npx web-ext sign --channel=unlisted --api-key=… --api-secret=…` (free AMO account).
Or use Firefox Developer Edition/Nightly with `xpinstall.signatures.required = false`.

Requires Firefox 142+ because of the `data_collection_permissions` key.

## Providers
- **Text:** Pangram `POST https://text.api.pangram.com/v3` (fields `fraction_ai`, `fraction_ai_assisted`) or
  GPTZero `POST https://api.gptzero.me/v2/predict/text` (`documents[0].class_probabilities`).
- **Images and video frames:** Sightengine `check.json` with `models=genai` (`type.ai_generated`).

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
| Images & video frames | `angelhd25/ull-ai-image-detector` | 88 MB |
| Text, English | `hbhanushali/fakespot-ai-detector-onnx` | 129 MB |
| Text, German | `aliissa824/german-academic-ai-text-mmbert-small@refs/pr/1` (pull request, until merged; file in `onnx/`) | 176 MB |

### Text models for any language
Text models are a list in the options (Models → Text models). Each entry has:
- **Languages:** two-letter codes, or `*` for any language.
- **Repo:** an optional `@branch`, such as `@refs/pr/1`.
- **File names:** the ONNX model, `tokenizer.json`, `tokenizer_config.json`, and an optional calibration JSON with a `temperature`.
- **"Human" class:** the index of the model's output that means "human".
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

The default already uses pull request #1 on the original repo, which adds the ONNX file as `onnx/model_quantized.onnx`. Once it is merged, drop the `@refs/pr/1` part of the repo. Uploading to your own repo is only needed if the PR is declined.


## On-device image model
- Model: "fev" v13 fine-tune of Community Forensics ViT-Small/16@384, MIT license
  (https://huggingface.co/angelhd25/ull-ai-image-detector), run with ONNX Runtime Web (WASM, bundled in `ort/`, MIT).
- Preprocessing: shortest edge to 440, center crop 384, CLIP mean/std. Output: P(AI) = sigmoid(logit).
- Own smoke test (14 images): 9 of 10 Stable Diffusion images scored ≥99 %, including after JPEG recompression; one ControlNet image was missed (0 %).
  Four real photos scored 0–10 %. That is a small sanity check, not a benchmark.
- Speed: about 2 s per image on one CPU thread. Images are processed one at a time.

## On-device text model
- English model: Fakespot `roberta-base-ai-text-detection-v1` (Apache-2.0), int8 ONNX conversion `hbhanushali/fakespot-ai-detector-onnx`.
- Tokenizer code: `@huggingface/tokenizers` (Apache-2.0), bundled as `lib/tokenizers.min.js`. Tokenizer files are downloaded with each model. Its output matched transformers.js on 137 of 137 test texts.
- German model results: see the model card in the German model folder (1 of 60 human news texts flagged, 4 of 13 current-model texts caught).
- Our test set: 60 human and 60 ChatGPT answers from HC3, 11 answers by a current model, 6 human chat messages. Scores were computed with the WASM runtime Firefox uses:

| | flagged at ≥ 80 % |
|---|---|
| human (HC3 + chat) | 1 / 65 |
| ChatGPT (2022) | 59 / 59 |
| current model | 0 / 9 |

  It is a precise but blind detector for current models: a flag means something, no flag means nothing. The threshold was chosen on this same small set, so real-world false alarms will be somewhat higher.
- Other local models tested and rejected: tmr-ai-text-detector and e5-small-lora flagged most human texts; ModernBERT-ai-detector flagged 3 of 6 chat messages; chatgpt-detector-roberta was trained on HC3, so its results are not comparable.

## Cache & sync
Results are stored on the device in a HashMap-style bucket cache in IndexedDB. They are keyed by a 128-bit content fingerprint plus the detector, and kept for 30 days.
You can optionally sync them with a server; see `SYNC.md`, plus a reference server in `server/`.

## Known limits
- **Video:** only the visible frame is screenshotted (via `tabs.captureVisibleTab`), once at load and once after playback starts. One frame plus JPEG recompression makes this weak. Video files with a plain http(s) source are also checked for metadata in their first 2 MB.
- **Not scanned:** CSS background images, `<canvas>`, images inside iframes, and text shorter than the minimum length (default 400 characters).
- **Privacy:** with keys set, the analysed content is sent to that provider. Image downloads use your cookies, just like the page does.
- **Cost:** results are cached on disk and API calls are capped per page load (default 25).

## Build
Package the extension (everything except `server/` and `tools/`) as an `.xpi`:
```
zip -r ai-content-badges.xpi manifest.json *.js *.html *.css icons ort lib README.md SYNC.md
```
or `npx web-ext build --ignore-files "server/**" "tools/**"`.

`tools/german-model/` holds the conversion script and model card for the German ONNX model. The model file itself is too large for git; it lives on Hugging Face.

## Third-party code
- `ort/`: ONNX Runtime Web (MIT, see `ort/LICENSE`)
- `lib/tokenizers.min.js`: `@huggingface/tokenizers` (Apache-2.0), bundled with esbuild (licence in `lib/tokenizers.LICENSE`)
