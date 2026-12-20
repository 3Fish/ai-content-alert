# German text model: joinLines on vs. off

Model: aliissa824/german-academic-ai-text-mmbert-small @8bf73b3f, onnx/model_quantized.onnx, temperature 3.4476.
Scored with the add-on's textmodel.js and ONNX Runtime Web WASM in Node. Flagged = raw score ≥ 80.
Kinds: whole = the full text; single = one paragraph of ≥ 400 characters (no line breaks either way);
joined = a short paragraph scored with its neighbours, joined by blank lines, as content.js does.

| Group | Kind | Flagged, joinLines on | Flagged, joinLines off | Median score on / off | Verdict changed |
|---|---|---|---|---|---|
| ai-claude-haiku-4-5 | broken | 12/12 (100 %, 76–100) | 12/12 (100 %, 76–100) | 100 / 100 | 0 |
| ai-claude-haiku-4-5 | whole | 12/12 (100 %, 76–100) | 12/12 (100 %, 76–100) | 100 / 100 | 0 |
| ai-claude-opus-5 | broken | 6/12 (50 %, 25–75) | 5/12 (42 %, 19–68) | 81 / 60 | 3 |
| ai-claude-opus-5 | whole | 6/12 (50 %, 25–75) | 6/12 (50 %, 25–75) | 81 / 81 | 0 |
| ai-gpt-4.1 | broken | 12/12 (100 %, 76–100) | 12/12 (100 %, 76–100) | 100 / 100 | 0 |
| ai-gpt-4.1 | whole | 12/12 (100 %, 76–100) | 12/12 (100 %, 76–100) | 100 / 100 | 0 |
| ai-gpt-oss-120b | broken | 12/12 (100 %, 76–100) | 12/12 (100 %, 76–100) | 100 / 100 | 0 |
| ai-gpt-oss-120b | whole | 12/12 (100 %, 76–100) | 12/12 (100 %, 76–100) | 100 / 100 | 0 |
| ai-qwen-3.8-27b | broken | 7/8 (88 %, 53–98) | 3/8 (38 %, 14–69) | 97 / 76 | 4 |
| ai-qwen-3.8-27b | whole | 7/8 (88 %, 53–98) | 7/8 (88 %, 53–98) | 97 / 97 | 0 |
| human-literature | broken | 19/306 (6 %, 4–9) | 10/306 (3 %, 2–6) | 7 / 5 | 13 |
| human-literature | whole | 19/306 (6 %, 4–9) | 19/306 (6 %, 4–9) | 7 / 7 | 0 |
| human-papers-esl | broken | 38/183 (21 %, 16–27) | 30/183 (16 %, 12–22) | 12 / 8 | 12 |
| human-papers-esl | whole | 38/183 (21 %, 16–27) | 38/183 (21 %, 16–27) | 12 / 12 | 0 |
| human-wiki | broken | 49/155 (32 %, 25–39) | 29/155 (19 %, 13–26) | 32 / 17 | 22 |
| human-wiki | whole | 49/155 (32 %, 25–39) | 49/155 (32 %, 25–39) | 32 / 32 | 0 |
