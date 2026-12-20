#!/bin/sh
# Downloads the pinned data and model files into cache/ and checks their SHA-256 (see checksums.sha256).
set -e
cd "$(dirname "$0")"
mkdir -p cache
HF=https://huggingface.co
get() { [ -s "cache/$1" ] || curl -sfL -o "cache/$1" "$2"; }
get gnad10-test.parquet  $HF/datasets/community-datasets/gnad10/resolve/eef942ee825aceefae658386543726b6d989354e/data/test-00000-of-00001.parquet
get wiki-de-00000.parquet $HF/datasets/wikimedia/wikipedia/resolve/b04c8d1ceb2f5cd4588862100d08de323dccfbaa/20231101.de/train-00000-of-00020.parquet
get gdg.txt              $HF/datasets/Atomic-Ai/GPT-Deepseek-German/resolve/0d53834ae9249d8bf790c09f28723772d510bae1/clean.txt
M=$HF/aliissa824/german-academic-ai-text-mmbert-small/resolve/8bf73b3f1913d2906ab5091ec0c80871b3a45eaa
get de-mmbert.onnx        $M/onnx/model_quantized.onnx
get de-tokenizer.json     $M/tokenizer.json
get de-tokenizer_config.json $M/tokenizer_config.json
get de-calibration.json   $M/calibration.json
T=$HF/datasets/textsightai/ai-text-detection-benchmark-2026/resolve/423b1768f0827675295fd6dc3cd255ad2f411183/data
for f in human_wikipedia_pre2022 human_pmc_ccby_nonanglophone human_literature_publicdomain ai_generated_2026-09-29; do
  get en-$f.jsonl $T/$f.jsonl
done
E=$HF/hbhanushali/fakespot-ai-detector-onnx/resolve/e2fddfefe101446f4626061424e156c9058092e0
get en-fakespot.onnx       $E/onnx/model_quantized.onnx
get en-tokenizer.json      $E/tokenizer.json
get en-tokenizer_config.json $E/tokenizer_config.json
cd cache && sha256sum -c ../checksums.sha256
