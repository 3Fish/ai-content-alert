---
license: cc-by-sa-4.0
language: de
library_name: onnx
pipeline_tag: text-classification
base_model: aliissa824/german-academic-ai-text-mmbert-small
tags: [ai-text-detection, onnx, onnxruntime-web, german]
---
# German AI-text detector: mmBERT-small, int8 ONNX for the browser

An int8 ONNX conversion of
[aliissa824/german-academic-ai-text-mmbert-small](https://huggingface.co/aliissa824/german-academic-ai-text-mmbert-small).
It runs with ONNX Runtime Web (WASM), and is used by the "AI Content Badges" Firefox extension.
The weights are unchanged apart from dynamic int8 quantisation. `convert.py` reproduces the file.

- **Classes:** 0 = human, 1 = ai_generated, 2 = ai_assisted
- **Score:** AI score = 1 − softmax(logits / T)[human], with T from `calibration.json` (3.4476)
- **Input:** tokenizer output (`<bos> … <eos>`), at most 512 tokens
- **Licence:** CC BY-SA 4.0, as the original model. Original model and training data by the Hugging Face user aliissa824 ([german-academic-ai-text](https://huggingface.co/datasets/aliissa824/german-academic-ai-text), code: github.com/aliissa824/german-ai-text-detector).

## Measured
German test set: 60 Austrian news articles (10kGNAD, 2015–16, human), 13 German texts from current models
(GPT-6, Grok 4.7, Claude Fable 5.1, Gemini 3.8, Qwen 3.8, GLM 5.3; from the WasItAIGenerated benchmark, September 2026),
and 8 German texts by Claude Opus 5.5. Results at an AI score of 80 % or more:

| | original (PyTorch) | this file (int8, WASM) |
|---|---|---|
| human texts flagged | 1 / 60 | 1 / 60 |
| current-model AI texts caught | 5 / 13 | 4 / 13 |
| Claude Opus 5.5 texts caught | 0 / 8 | 0 / 8 |

The full-precision ONNX export matched PyTorch exactly. int8 quantisation changed one borderline verdict.
The model was trained on academic German. Other kinds of text (chat, marketing, forums) may raise more false alarms.
A score is a hint, not proof.
