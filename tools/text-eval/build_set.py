"""Builds set.json for the German text-model measurement (not part of the add-on).

Sources (pinned revisions, downloaded by fetch.sh into cache/):
  - 10kGNAD test split (Austrian news, 2015-16; CC-BY-NC-SA 4.0): whole articles, no line breaks.
  - German Wikipedia, dump 2023-11-01, shard 0 (CC-BY-SA): text units cut the way content.js cuts them.
  - GPT-Deepseek-German (MIT): chat answers said to be from ChatGPT-5 and DeepSeek. Provenance not verifiable;
    line breaks are already flattened in the file.
  - claude-texts.json: German texts written by Claude for this measurement, with paragraphs.

How content.js builds a text unit: one unit per paragraph of at least minBlockChars (150). A paragraph shorter than
minTextChars (400) is scored together with neighbouring paragraphs and headings, right first, then left, joined with
a blank line, until the text reaches 400 characters. Each paragraph's own whitespace is collapsed. Lists are not
used here.

Run: python -I build_set.py   (needs pyarrow; texts are not committed, set.json is rebuilt from the pinned data)
"""
import json, random, re, sys
from pathlib import Path

import pyarrow.parquet as pq

HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"
MIN_BLOCK, MIN_TEXT = 150, 400
rng = random.Random(20261220)
clean = lambda t: re.sub(r"\s+", " ", t).strip()


def units_like_addon(paragraphs):
    """paragraphs: list of strings (headings included). Returns [(kind, text)] for each paragraph >= MIN_BLOCK."""
    out = []
    for i, p in enumerate(paragraphs):
        if len(p) < MIN_BLOCK:
            continue
        if len(p) >= MIN_TEXT:
            out.append(("single", p))
            continue
        txt, l, r = p, i - 1, i + 1
        while len(txt) < MIN_TEXT and (l >= 0 or r < len(paragraphs)):
            if r < len(paragraphs):
                if paragraphs[r]:
                    txt += "\n\n" + paragraphs[r]
                r += 1
            if len(txt) < MIN_TEXT and l >= 0:
                if paragraphs[l]:
                    txt = paragraphs[l] + "\n\n" + txt
                l -= 1
        out.append(("joined", txt))
    return out


def wiki_paragraphs(text):
    paras = []
    for block in text.split("\n\n"):
        if "\n" in block.strip():  # a list or a table: content.js scores lists separately
            continue
        paras.append(clean(block))
    return [p for p in paras if p]


def main():
    items = []

    gnad = pq.read_table(CACHE / "gnad10-test.parquet", columns=["text"]).column("text").to_pylist()
    gnad = [clean(t) for t in gnad if len(t) >= MIN_TEXT]
    for i, t in enumerate(rng.sample(gnad, 100)):
        items.append({"id": f"gnad-{i}", "group": "human-news", "kind": "whole", "text": t})

    wiki = pq.read_table(CACHE / "wiki-de-00000.parquet", columns=["id", "text"])
    ids, texts = wiki.column("id").to_pylist(), wiki.column("text").to_pylist()
    order = list(range(len(texts)))
    rng.shuffle(order)
    joined, single = [], []
    for k in order:
        if len(joined) >= 150 and len(single) >= 100:
            break
        us = units_like_addon(wiki_paragraphs(texts[k]))
        j = [u for u in us if u[0] == "joined" and "\n" in u[1]]
        s = [u for u in us if u[0] == "single"]
        if j and len(joined) < 150:
            joined.append((ids[k], rng.choice(j)[1]))
        elif s and len(single) < 100:
            single.append((ids[k], rng.choice(s)[1]))
    for wid, t in joined:
        items.append({"id": f"wiki-{wid}-j", "group": "human-wiki", "kind": "joined", "text": t})
    for wid, t in single:
        items.append({"id": f"wiki-{wid}-s", "group": "human-wiki", "kind": "single", "text": t})

    answers = set()
    for line in (CACHE / "gdg.txt").read_text(encoding="utf-8").split("\n"):
        m = re.search(r"<AI Assistent>(.*?)<End>", line)
        if m and len(m.group(1).strip()) >= MIN_TEXT:
            answers.add(m.group(1).strip())
    for i, t in enumerate(rng.sample(sorted(answers), 100)):
        items.append({"id": f"gdg-{i}", "group": "ai-gpt5-deepseek", "kind": "whole", "text": t})

    claude = json.loads((HERE / "claude-texts.json").read_text(encoding="utf-8"))["texts"]
    for c in claude:
        items.append({"id": c["id"], "group": "ai-claude", "kind": "whole", "text": c["text"]})
        paras = [clean(p) for p in c["text"].split("\n\n")]
        for n, (kind, t) in enumerate(units_like_addon(paras)):
            items.append({"id": f"{c['id']}-u{n}", "group": "ai-claude", "kind": kind, "text": t})

    write("set.json", items)
    write("set-en.json", english())


def with_breaks(text):
    """The same text split into paragraphs of two or three sentences, joined by blank lines (as on a web page)."""
    sents = re.split(r"(?<=[.!?])\s+(?=[A-Z\"“])", text)
    paras, i = [], 0
    while i < len(sents):
        k = 2 + (i // 2) % 2
        paras.append(" ".join(sents[i:i + k]))
        i += k
    return "\n\n".join(paras)


def english():
    """TextSight's English control set (CC-BY-SA; human texts dated before 2022, AI texts generated 2026-09-29).
    It has no line breaks, so each text is scored as it is ("whole") and with paragraph breaks added ("broken"):
    this isolates the effect of line breaks on the English model."""
    items = []
    for f, group in [("human_wikipedia_pre2022", "human-wiki"), ("human_pmc_ccby_nonanglophone", "human-papers-esl"),
                     ("human_literature_publicdomain", "human-literature"), ("ai_generated_2026-09-29", "ai")]:
        for line in (CACHE / f"en-{f}.jsonl").read_text(encoding="utf-8").splitlines():
            r = json.loads(line)
            g = f"ai-{r['source']}" if group == "ai" else group
            text = clean(r["text"])
            items.append({"id": f"{r['id']}", "group": g, "kind": "whole", "text": text})
            items.append({"id": f"{r['id']}-b", "group": g, "kind": "broken", "text": with_breaks(text)})
    return items


def write(name, items):
    (HERE / name).write_text(json.dumps(items, ensure_ascii=False, indent=0), encoding="utf-8")
    print(name)
    counts = {}
    for it in items:
        counts[(it["group"], it["kind"])] = counts.get((it["group"], it["kind"]), 0) + 1
    for k, v in sorted(counts.items()):
        print(*k, v)


if __name__ == "__main__":
    sys.exit(main())
