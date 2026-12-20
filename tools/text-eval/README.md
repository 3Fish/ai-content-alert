# text-eval: measuring the on-device text models

Not part of the add-on. Scores public texts with the add-on's own code (`textmodel.js`, `models.js` `textFeeds`,
`lib/tokenizers.min.js`) and ONNX Runtime Web's WASM kernels in Node (the kernels Firefox runs), with the model
option `joinLines` on and off. Models and data are pinned by revision and checked by SHA-256 (`checksums.sha256`).

```
sh fetch.sh                      # data + models into cache/ (about 1 GB, mostly one German Wikipedia shard)
python -I build_set.py           # needs pyarrow; writes set.json (German) and set-en.json (English); texts are not committed
npm install
ORT_THREADS=4 node score.mjs                      # German model  -> results/scores-de-mmbert.json (resumable)
MODEL=en-fakespot ORT_THREADS=4 node score.mjs    # English model -> results/scores-en-fakespot.json
node report.mjs; MODEL=en-fakespot node report.mjs   # results/report-*.md (FLAG_AT=… for another threshold)
```

## Data
German (`set.json`, seed 20261220):
- `human-news`: 100 articles from the 10kGNAD test split (Austrian newspaper, 2015–16, CC-BY-NC-SA 4.0). No line breaks.
- `human-wiki`: German Wikipedia, dump 2023-11-01, shard 0 (CC-BY-SA). Cut as `content.js` cuts a page: `single` =
  one paragraph of ≥ 400 characters; `joined` = a paragraph of 150–399 characters scored with its neighbours (and headings),
  joined by blank lines. A 2023 dump can contain a little AI-assisted text; not filtered.
- `ai-gpt5-deepseek`: 100 answers ≥ 400 characters from `Atomic-Ai/GPT-Deepseek-German` (MIT), said to come from
  ChatGPT-5 and DeepSeek. **Provenance not verifiable**; the file has no line breaks, and the answers are chat-style.
- `ai-claude`: 14 German texts in everyday genres written by Claude for this test (`claude-texts.json`), with paragraphs:
  `whole` text and the units `content.js` would cut from it.

English (`set-en.json`): TextSight's control set `textsightai/ai-text-detection-benchmark-2026` @423b1768 (CC-BY-SA;
built by a company that sells detection software). Human: Wikipedia revisions before 2022 (155), PubMed Central papers by
authors in non-English-speaking countries 2015–21 (183), public-domain literature (306). AI: 56 encyclopedic/academic
texts generated 2026-09-29 by Claude Opus 5, Claude Haiku 4.5, GPT-4.1, gpt-oss-120b, Qwen 3.8. The set has no line
breaks, so every text is scored as it is (`whole`) and split into paragraphs of 2–3 sentences (`broken`).

## Results (2026-12-20, threshold 80, Wilson 95 % intervals)
German, mmBERT-small (`results/report-de-mmbert.md`):

| Group | Kind | Flagged, joinLines on (add-on default) | Flagged, joinLines off |
|---|---|---|---|
| human news | whole | 1/100 (1 %, 0–5) | 1/100 |
| human Wikipedia | single paragraph | 11/100 (11 %, 6–19) | 11/100 |
| human Wikipedia | joined paragraphs | 7/150 (5 %, 2–9) | **150/150 (100 %)** |
| ChatGPT-5/DeepSeek (unverified) | whole | 3/100 (3 %, 1–8) | 3/100 |
| Claude | whole | 1/14 (7 %, 1–31) | 14/14 |
| Claude | units as content.js cuts them | 3/36 | 35/36 |

- `joinLines` is essential: without it the model flags every text that has a line break, human or not.
- With it, the model flags human encyclopedic text (5–11 %) **at least as often** as the AI texts here (3–7 %).
  On these sets a German `L` flag is no evidence of AI. Raising the threshold does not separate them either
  (at 98: Wikipedia single 7 %, joined 1 %; ChatGPT-5/DeepSeek 2 %; Claude 0–1 of 14).

English, Fakespot RoBERTa (`results/report-en-fakespot.md`; the add-on uses `joinLines` off = `broken` column for texts with breaks):

| Group | Flagged, no breaks | Flagged, with paragraph breaks |
|---|---|---|
| human Wikipedia (pre-2022) | 49/155 (32 %, 25–39) | 29/155 (19 %, 13–26) |
| human papers, non-native authors | 38/183 (21 %, 16–27) | 30/183 (16 %, 12–22) |
| human literature | 19/306 (6 %, 4–9) | 10/306 (3 %, 2–6) |
| Claude Haiku 4.5 / GPT-4.1 / gpt-oss-120b | 36/36 | 36/36 |
| Claude Opus 5 | 6/12 | 5/12 |
| Qwen 3.8 | 7/8 | 3/8 |

- No line-break bias like the German model's: breaks *lower* the English scores a little, for human and AI texts alike.
  `joinLines` stays off for English.
- The earlier claim "1 of 65 human texts flagged" (HC3 answers and chat messages) does not hold for encyclopedic and
  academic writing: a fifth to a third of pre-2022 Wikipedia paragraphs and non-native academic writing are flagged.
  The AI texts here are genre-matched (encyclopedic/academic), which is why most are caught.

## Limits
Small AI sets (14 Claude, 56 English AI texts); unverifiable provenance for the German ChatGPT-5/DeepSeek answers;
synthetic paragraph breaks in the English set; no human texts from social media, forums or blogs; Node WASM, not Firefox.
