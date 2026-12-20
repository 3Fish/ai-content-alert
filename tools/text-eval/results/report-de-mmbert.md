# German text model: joinLines on vs. off

Model: aliissa824/german-academic-ai-text-mmbert-small @8bf73b3f, onnx/model_quantized.onnx, temperature 3.4476.
Scored with the add-on's textmodel.js and ONNX Runtime Web WASM in Node. Flagged = raw score ≥ 80.
Kinds: whole = the full text; single = one paragraph of ≥ 400 characters (no line breaks either way);
joined = a short paragraph scored with its neighbours, joined by blank lines, as content.js does.

| Group | Kind | Flagged, joinLines on | Flagged, joinLines off | Median score on / off | Verdict changed |
|---|---|---|---|---|---|
| ai-claude | joined | 2/34 (6 %, 2–19) | 34/34 (100 %, 90–100) | 9 / 97 | 32 |
| ai-claude | single | 1/2 (50 %, 9–91) | 1/2 (50 %, 9–91) | 100 / 100 | 0 |
| ai-claude | whole | 1/14 (7 %, 1–31) | 14/14 (100 %, 78–100) | 8 / 98 | 13 |
| ai-gpt5-deepseek | whole | 3/100 (3 %, 1–8) | 3/100 (3 %, 1–8) | 8 / 8 | 0 |
| human-news | whole | 1/100 (1 %, 0–5) | 1/100 (1 %, 0–5) | 7 / 7 | 0 |
| human-wiki | joined | 7/150 (5 %, 2–9) | 150/150 (100 %, 98–100) | 8 / 98 | 143 |
| human-wiki | single | 11/100 (11 %, 6–19) | 11/100 (11 %, 6–19) | 10 / 10 | 0 |
