# Rebuilding `lib/tokenizers.min.js`

`lib/tokenizers.min.js` is the only generated file in the add-on. It is an esbuild bundle of
[`@huggingface/tokenizers`](https://www.npmjs.com/package/@huggingface/tokenizers) that exposes one global, `HFTokenizers.Tokenizer`.
Both versions are pinned exactly in `package.json` and `package-lock.json`.

Requirements: Node.js 20 or newer, npm. Tested with Node 22 on Linux.

```
cd tools/build-tokenizers
npm ci
npm run verify   # rebuilds in memory and compares with lib/; exits 1 on any difference
npm run build    # writes lib/tokenizers.min.js and lib/tokenizers.LICENSE
```

Expected output of `npm run verify`:
```
@huggingface/tokenizers 0.2.0, esbuild 0.28.2
tokenizers.min.js   35767 bytes  sha256 92e8cf774a7ed3e68750cdd9e7796e7e877aef8c10b6a0bf791a8ba3e1739e7b
identical: ../../lib/tokenizers.min.js
identical: ../../lib/tokenizers.LICENSE
```

esbuild settings (see `build.js`): `bundle`, `minify`, `format: "iife"`, `globalName: "HFTokenizers"`, entry `entry.js`.

To update the tokenizer library: change both versions in `package.json`, run `npm install`, `npm run build`,
run the tests in `tests/`, and update the expected output above.
