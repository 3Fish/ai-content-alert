// Shared default settings (loaded by background, options and popup pages).
var AISCAN_DEFAULTS = {
  enabled: true,
  disabledHosts: [],
  findingsOnly: false,   // show badges only for AI findings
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
      calibrationFile: "", humanClass: 0, flagAt: 80, maxTokens: 512, enabled: true },
    { id: "de-mmbert", name: "mmBERT-small (German)", languages: ["de"],
      // The ONNX file is in pull request #1 until the author merges it; then drop "@refs/pr/1".
      repo: "aliissa824/german-academic-ai-text-mmbert-small@refs/pr/1",
      modelFile: "onnx/model_quantized.onnx", tokenizerFile: "tokenizer.json", tokenizerConfigFile: "tokenizer_config.json",
      calibrationFile: "calibration.json", humanClass: 0, flagAt: 80, maxTokens: 512, enabled: true }
  ],
  autoUpdateModels: true,
  textProvider: "pangram", // "pangram" | "gptzero" | "none"
  pangramKey: "",
  gptzeroKey: "",
  imageProvider: "local", // "local" | "sightengine" | "none"
  localImageModel: true,
  sightengineUser: "",
  sightengineSecret: "",
  maxApiCallsPerPage: 25,
  syncEnabled: false,
  syncUrl: "",
  syncToken: "",
  syncIntervalMin: 15,
  syncHeuristic: false,
  syncShareUrls: false
};
