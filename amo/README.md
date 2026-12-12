# Submitting to addons.mozilla.org (AMO)

Everything reviewers need is generated from one commit by `tools/amo/package.sh`.

| File | Use |
|---|---|
| `listing.json` | Name, summary, description, category, homepage for the AMO listing |
| `REVIEWER_NOTES.md` | Text for the "Notes to reviewer" field (also put into the metadata as `approval_notes`) |
| `../PRIVACY.md` | Privacy policy. Link it on the listing: `https://github.com/3Fish/ai-content-alert/blob/main/PRIVACY.md` |
| `../tools/amo/package.sh` | Builds the `.xpi`, the source zip and `amo-metadata.json` into `web-ext-artifacts/` |

## Before the first submission (only you can do these)
1. AMO developer account at https://addons.mozilla.org/developers/ and accept the distribution agreement.
2. API credentials (JWT issuer and secret): https://addons.mozilla.org/developers/addon/api/key/
3. Test the exact `.xpi` in a normal Firefox ≥ 142 and take screenshots (badges on an article, the options page, the popup).
   Screenshots are uploaded on the listing page after submission.
4. Read `PRIVACY.md`; it is a draft and you are responsible for it.

## Steps
```
tools/amo/package.sh
```
Then either upload in the web interface (Developer Hub → Submit a New Add-on → "On this site"):
the `.xpi`, then "Yes, my add-on uses minified/bundled code" → the `-source.zip`, the licence
"GNU General Public License v3.0 or later" as a custom licence (paste `NOTICE` + `LICENSE`), and the text of
`REVIEWER_NOTES.md` into "Notes to reviewer";
or use the `web-ext sign` command the script prints, which sends the same data through the AMO API.

## Licence on AMO
AMO's predefined licences include `GPL-3.0-only` but not "or later". The project is GPL-3.0-or-later, so the metadata uses a
custom licence with the same text. Choosing `GPL-3.0-only` instead would also be legally fine for users (it grants a subset),
but the listing would then state a narrower licence than the repository.

## Updates
Bump `manifest.json`, commit, run `tools/amo/package.sh`, and submit with the same command without `--amo-metadata`
(listing and licence carry over). Each version needs the source zip again, because `lib/tokenizers.min.js` is bundled.

## Not verified
- The `web-ext sign` path with `--amo-metadata` containing `custom_license` and `approval_notes` was built from the
  addons-server API documentation, not tested against AMO.
- Whether reviewers accept the German model being loaded from an open pull request (`refs/pr/1`).
