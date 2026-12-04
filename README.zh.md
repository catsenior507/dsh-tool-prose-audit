# dsh-tool-prose-audit

DeepSeek Harness 的一个插件：读一份中文稿件，报告两类不同的"不对"。

- **放在哪里都错的句式** —— 一张正则规则表，管「不是…而是」「而不是」「而非」
  「值得注意」「换句话说」「我们」、模糊引证，以及那些会让 LaTeX 悄悄截断句子的
  书写错误；
- **只在过量时才算错的习惯** —— 词频比较，把某个词在这份文档里相对于其余文档
  的异常高频挑出来。

第二个才是做这个插件的理由。没有哪条规则能说清「本身」出现多少次算多；
但一个语料库能。单份文档没有基线，所以工具要的是目录，拿到单个文件时会
明说没有基线，而不是凭空编一个。

## 安装

```bash
dsh plugin --profile web add D:/deepseek_harness/dsh-tool-prose-audit
```

也可以自己加 link 依赖和 patch 行，参见 `cordis.patch.yml`。

## 依赖

插件在挂载时检查一次，之后每次调用 `action=doctor` 再检查一次。
缺依赖会被报告出来，不会被悄悄跳过。

| 依赖 | 用途 | 缺失时 |
|---|---|---|
| Python 3 | 整个分析器 | 工具返回 `unavailable`，附上探测结果 |
| `jieba`（`python -m pip install jieba`） | 真正的中文分词 | 词频退化为二元组切分，报告里会写明 |
| `xelatex`、`biber` | 确认 LaTeX 类问题是否真会让编译失败 | 正则规则照常运行，doctor 里注明缺口 |

## 工具

### `prose_audit`

| 参数 | 含义 |
|---|---|
| `action` | `doctor` / `regex` / `freq` / `full` |
| `path` | 一个文件，或一个目录（会收集其中的 `.tex`/`.md`/`.txt`） |
| `top` | 每份文档列出多少个高频词（默认 25） |

判定结果是 `clean`、`notes`、`issues` 或 `unavailable`。
`clean` 与 `unavailable` 绝不长一个样：前者是规则跑了、什么也没找到，
后者是什么也没跑。

## 规则表

`high` 表示这个说法本身就不成立；`medium` 表示密集出现才成问题。

| 规则 | 级别 | 命中 |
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
| `tex-ascii-quote` | medium | 中文正文里的 `"` |
| `tex-par-in-caption` | high | `\caption` 里的 `\par` |
| `tex-blank-in-caption` | high | `\caption` 里的空行 |

## 词频比较

对每份文档 *d* 和每个词 *w*：

```
ratio = (d 中的次数 / d 的总词数) / (其余文档中的次数 / 其余文档的总词数)
```

满足以下全部条件才会被挑出来：`ratio >= 2.5`、两边都有真实存在
（语料总计 `>= 8` 且其余文档 `>= 4`）、在 *d* 中至少出现 5 次。
两个下限是有意的：全语料只出现两次的词能算出极大的比值，却不含任何信息。

输出的是**候选清单**，不是判决。讲月球的章节多用「月球」是对的，不是毛病。
判断权在作者。

## 设计说明

- **故意不设默认导出。** cordis 把模块插件解析为 `module.default ?? module`，
  默认导出会盖掉具名的 `inject`，此后每次读 `ctx.tools` 都会失败。
- **环境探测在挂载时跑。** 看启动日志的人应当在信任一份"干净"报告之前，
  就知道 jieba 装没装。
- **每条结果都带行号。** 说不出是哪一行的文体意见，没法处理。
- **每条规则每文件最多列 8 个例子。** 一条在每处引号上都命中的规则，
  会用例子把真正的问题埋掉；真实总数仍然报告。

## 许可

MIT。
