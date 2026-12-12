#!/usr/bin/env bash
# Builds everything needed to submit the current commit to addons.mozilla.org (AMO):
#   web-ext-artifacts/ai-content-badges-<version>.xpi          the add-on (built from the commit, not the working tree)
#   web-ext-artifacts/ai-content-badges-<version>-source.zip   source code for reviewers (git archive of the same commit)
#   web-ext-artifacts/amo-metadata.json                        listing + licence + reviewer notes for `web-ext sign --amo-metadata`
# Usage: tools/amo/package.sh        (from anywhere inside the repository; needs git, zip, unzip, node)
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"
if [ -n "$(git status --porcelain)" ]; then
  echo "Uncommitted changes. Commit first: reviewers must get exactly the source of the .xpi." >&2
  exit 1
fi
VERSION="$(node -p 'require("./manifest.json").version')"
COMMIT="$(git rev-parse --short HEAD)"
OUT="$ROOT/web-ext-artifacts"
NAME="ai-content-badges-$VERSION"
mkdir -p "$OUT"
rm -f "$OUT/$NAME.xpi" "$OUT/$NAME-source.zip" "$OUT/amo-metadata.json"

# 1. Source archive of the commit.
git archive --format=zip --prefix="$NAME-source/" -o "$OUT/$NAME-source.zip" HEAD

# 2. The add-on, built from that same archive.
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
unzip -q "$OUT/$NAME-source.zip" -d "$TMP"
( cd "$TMP/$NAME-source" &&
  zip -q -r -X "$OUT/$NAME.xpi" manifest.json ./*.js ./*.html ./*.css icons ort lib README.md PRIVACY.md LICENSE NOTICE )

# 3. Metadata for the AMO API: listing, licence (GPL-3.0-or-later; AMO's predefined list only has GPL-3.0-only),
#    and the reviewer notes.
node - "$ROOT" "$OUT/amo-metadata.json" <<'JS'
const fs = require("fs"), path = require("path");
const [root, out] = process.argv.slice(2);
const read = f => fs.readFileSync(path.join(root, f), "utf8");
const meta = JSON.parse(read("amo/listing.json"));
meta.version = {
  custom_license: {
    name: { "en-US": "GNU General Public License v3.0 or later" },
    text: { "en-US": read("NOTICE") + "\n\n" + read("LICENSE") }
  },
  approval_notes: read("amo/REVIEWER_NOTES.md")
};
fs.writeFileSync(out, JSON.stringify(meta, null, 2));
JS

echo "Built from commit $COMMIT (version $VERSION):"
ls -l "$OUT/$NAME.xpi" "$OUT/$NAME-source.zip" "$OUT/amo-metadata.json"
cat <<MSG

Submit (listed) from the repository root at this commit, with your AMO API credentials:
  npx web-ext sign --channel=listed --source-dir "$ROOT" \\
    --ignore-files "tools/**" "tests/**" "amo/**" "web-ext-artifacts/**" "CLAUDE.md" \\
    --api-key "\$AMO_JWT_ISSUER" --api-secret "\$AMO_JWT_SECRET" \\
    --amo-metadata "$OUT/amo-metadata.json" --upload-source-code "$OUT/$NAME-source.zip"
Later versions: the same without --amo-metadata (or with a file holding only release notes). See amo/README.md.
MSG
