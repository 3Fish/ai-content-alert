// Builds lib/tokenizers.min.js from @huggingface/tokenizers with esbuild.
// Versions are pinned exactly (package.json + package-lock.json), so the output is reproducible.
//   npm ci && npm run build    writes ../../lib/tokenizers.min.js and ../../lib/tokenizers.LICENSE
//   npm ci && npm run verify   only compares, exits 1 on any difference
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const esbuild = require("esbuild");

const LIB = path.join(__dirname, "..", "..", "lib");
const OUT = path.join(LIB, "tokenizers.min.js");
const LICENSE_OUT = path.join(LIB, "tokenizers.LICENSE");
const verify = process.argv.includes("--verify");

const sha = b => crypto.createHash("sha256").update(b).digest("hex");

const result = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "entry.js")],
  bundle: true,
  minify: true,
  format: "iife",
  globalName: "HFTokenizers",
  write: false,
  logLevel: "error"
});
const js = Buffer.from(result.outputFiles[0].contents);
// The package's "exports" hide package.json, so read it from node_modules directly.
const pkgDir = path.join(__dirname, "node_modules", "@huggingface", "tokenizers");
const license = fs.readFileSync(path.join(pkgDir, "LICENSE"));

const version = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;
console.log(`@huggingface/tokenizers ${version}, esbuild ${esbuild.version}`);
console.log(`tokenizers.min.js   ${js.length} bytes  sha256 ${sha(js)}`);

if (verify) {
  let ok = true;
  for (const [file, want] of [[OUT, js], [LICENSE_OUT, license]]) {
    const have = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    const same = Buffer.compare(have, want) === 0;
    console.log(`${same ? "identical" : "DIFFERENT"}: ${path.relative(process.cwd(), file)}`);
    ok = ok && same;
  }
  process.exit(ok ? 0 : 1);
}
fs.writeFileSync(OUT, js);
fs.writeFileSync(LICENSE_OUT, license);
console.log("written: lib/tokenizers.min.js, lib/tokenizers.LICENSE");
