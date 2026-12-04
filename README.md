# dsh-tool-prose-audit

A DeepSeek Harness plugin that reads a Chinese manuscript and reports two
different kinds of wrongness:

- **constructions that are wrong wherever they appear** — a regex rule table
  for 「不是…而是」, 「而不是」, 「而非」, 「值得注意」, 「换句话说」, 「我们」,
  vague citations, and the LaTeX hazards that silently truncate a sentence;
- **habits that are only wrong in excess** — a word-frequency comparison that
  flags a word over-represented in one document relative to its siblings.

The second one is the reason this exists. No rule can say how many times
「本身」 is too many; a corpus can. A single document has no baseline, so the
tool asks for a directory and says so when it gets a file instead of inventing
a baseline.

## Install

```bash
dsh plugin --profile web add D:/deepseek_harness/dsh-tool-prose-audit
```

Or add the link dependency and the patch row yourself — see
`cordis.patch.yml`.

## Dependencies

The plugin checks these at mount, and again whenever the tool is called with
`action=doctor`. A missing dependency is reported, never silently skipped.

| Dependency | Needed for | If missing |
|---|---|---|
| Python 3 | the whole worker | tool returns `unavailable` with the probe attached |
| `jieba` (`python -m pip install jieba`) | real Chinese segmentation | word frequency degrades to bigram splitting and the report says so |
| `xelatex`, `biber` | confirming that LaTeX findings would fail a build | regex rules still run; the doctor notes the gap |

## The tool

### `prose_audit`

| Argument | Meaning |
|---|---|
| `action` | `doctor` \| `regex` \| `freq` \| `full` |
| `path` | a file, or a directory (`.tex`/`.md`/`.txt` collected) |
| `top` | how many top words to list per document (default 25) |

Verdicts are `clean`, `notes`, `issues`, or `unavailable`. `clean` and
`unavailable` never look the same: the first means the rules ran and found
nothing, the second means nothing ran.

## Rule table

Severity `high` means the construction is wrong on its own; `medium` means it
is a tic when dense.

| Rule | Severity | Fires on |
|---|---|---|
| `contrast-not-but` | high | 不是…而是 |
| `contrast-instead-of` | high | 而不是 |
| `contrast-rather-than` | high | 而非 |
| `contrast-on-the-contrary` | high | 恰恰相反 |
| `fill-note` | high | 值得注意 / 需要注意 / 需要说明 |
| `fill-rephrase` | high | 换句话说 / 也就是说 / 换言之 |
| `fill-summary` | high | 总而言之 / 综上所述 / 由此可见 |
| `fill-in-fact` | medium | 事实上 / 实际上 |
| `fill-sense` | high | 某种意义上 / 某种程度上 |
| `fill-essence` | medium | 本质上是 / 归根结底 / 说到底 |
| `fill-one-sentence` | high | 用一句话概括 |
| `person-we` | high | 我们 |
| `emph-not-only` | medium | 不仅…更是 |
| `emph-core` | medium | 关键在于 / 核心在于 |
| `emph-more-important` | medium | 更重要的是 |
| `cite-vague` | high | 有文献指出 / 有研究表明 / 某些研究 |
| `cite-generic` | medium | 一般认为 / 普遍认为 / 众所周知 |
| `verb-role` | medium | 起到了…的作用 / 具有重要的意义 |
| `tex-percent` | high | 行内未转义的 `%` |
| `tex-circled` | high | ①②③ |
| `tex-ascii-quote` | medium | `"` 用在中文正文里 |
| `tex-par-in-caption` | high | `\caption` 里的 `\par` |
| `tex-blank-in-caption` | high | `\caption` 里的空行 |

## The frequency comparison

For each document *d* and word *w*:

```
ratio = (count in d / tokens in d) / (count in all other documents / their tokens)
```

A word is flagged when `ratio >= 2.5`, both sides have real presence
(`total >= 8` and `other >= 4`), and it appears at least 5 times in *d*. The
presence floors matter: a word seen twice corpus-wide produces an enormous
ratio and no information.

The output is a list of **candidates**, not verdicts. A chapter about the Moon
over-representing 「月球」 is correct, not suspicious. The author decides.

## Design notes

- **No default export.** cordis resolves a module plugin as
  `module.default ?? module`, so a default export would hide the named
  `inject` and every `ctx.tools` read would fail.
- **The probe runs at mount.** An operator reading the boot log should learn
  that jieba is missing before trusting a clean report.
- **Findings carry line numbers.** A style complaint that cannot name a line is
  not actionable.
- **Examples are capped at 8 per rule per file.** A rule that fires on every
  quotation mark would bury the two real problems in a wall of examples; the
  true count is still reported.

## License

MIT.
