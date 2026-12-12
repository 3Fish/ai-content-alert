"""Reproduces onnx/model_quantized.onnx from the original PyTorch model.

    pip install torch transformers onnx onnxruntime huggingface_hub
    python convert.py
"""
import os
from huggingface_hub import snapshot_download
import torch
from transformers import AutoTokenizer, AutoModelForSequenceClassification
from onnxruntime.quantization import quantize_dynamic, QuantType

SRC = snapshot_download("aliissa824/german-academic-ai-text-mmbert-small", local_dir="source-model")
tok = AutoTokenizer.from_pretrained(SRC)
model = AutoModelForSequenceClassification.from_pretrained(SRC, attn_implementation="eager").eval()

enc = tok("Ein kurzer Beispielsatz für den Export.", return_tensors="pt")
torch.onnx.export(
    model, (enc["input_ids"], enc["attention_mask"]), "model_fp32.onnx",
    input_names=["input_ids", "attention_mask"], output_names=["logits"],
    dynamic_axes={"input_ids": {0: "batch", 1: "seq"}, "attention_mask": {0: "batch", 1: "seq"}, "logits": {0: "batch"}},
    opset_version=17, dynamo=False,
)
os.makedirs("onnx", exist_ok=True)
quantize_dynamic("model_fp32.onnx", "onnx/model_quantized.onnx", weight_type=QuantType.QUInt8, per_channel=True)
print("done:", round(os.path.getsize("onnx/model_quantized.onnx") / 1e6), "MB")
