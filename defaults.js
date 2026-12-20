// Shared default settings (loaded by background, options and popup pages).
var AISCAN_DEFAULTS = {
  enabled: true,
  disabledHosts: [],
  findingsOnly: true,    // show badges only for AI findings (default since v0.13.0: a page full of "AI ?" teaches people to ignore badges)
  findingsMinScore: 70,  // what counts as a finding
  scanText: true,
  scanImages: true,
  scanVideos: true,
  minTextChars: 400,   // text needed for a score; shorter blocks borrow neighbours
  minBlockChars: 150,  // shortest block that gets its own badge
  minImageSize: 120,
  textHeuristic: false, // measured at chance level — off by default
  localTextModel: true,
  modelRepoImage: "",   // empty = built-in default repo (see models.js)
  // On-device text models, picked by the language of the text. Editable in the options.
  textModels: [
    { id: "en-fakespot", name: "Fakespot RoBERTa", languages: ["en"], repo: "hbhanushali/fakespot-ai-detector-onnx",
      modelFile: "onnx/model_quantized.onnx", tokenizerFile: "tokenizer.json", tokenizerConfigFile: "tokenizer_config.json",
      calibrationFile: "", humanClass: 0, flagAt: 80, maxTokens: 512, joinLines: false, enabled: true },
    { id: "de-mmbert", name: "mmBERT-small (German)", languages: ["de"],
      repo: "aliissa824/german-academic-ai-text-mmbert-small",
      modelFile: "onnx/model_quantized.onnx", tokenizerFile: "tokenizer.json", tokenizerConfigFile: "tokenizer_config.json",
      // joinLines: none of its human training texts had line breaks, so it learned them as an AI signal
      // (model author: 85 % of human texts split into paragraphs were flagged). Score it on one line.
      calibrationFile: "calibration.json", humanClass: 0, flagAt: 80, maxTokens: 512, joinLines: true, enabled: true }
  ],
  autoUpdateModels: true,
  localImageModel: true,
  // Remote detectors you add yourself (see remote.js). Empty: nothing leaves the device except model downloads.
  remoteDetectors: [],
  maxApiCallsPerPage: 25
};
