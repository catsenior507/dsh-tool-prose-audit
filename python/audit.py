#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""prose-audit worker — Chinese academic prose auditor.

Two jobs, deliberately separated because they fail differently:

1. **Regex rules** catch constructions that are wrong regardless of context:
   the banned connectives, the imbalanced "不是…而是", an unescaped `%` that
   silently truncates a LaTeX sentence. These are decidable by looking.

2. **Word frequency** catches what rules cannot: a word that is not wrong on
   its own but appears four times more often here than in the rest of the
   corpus. That is a tic, and tics are invisible to whoever has the tic.

The second job is why this takes more than one file. A single document has no
baseline, so every frequency is unremarkable in isolation; the signal only
appears when a document is compared with its siblings.

Output is JSON on stdout. Exit code is 0 even when findings exist — findings are
data, not failure. A non-zero exit means the auditor itself could not run.
"""

import argparse
import collections
import json
import os
import re
import sys

# Windows pipes Python's stdout through the console codepage (cp936 on a
# Chinese install), which turns every Chinese character into mojibake for a
# UTF-8 consumer. The caller also sets PYTHONIOENCODING; doing it here as well
# means the script prints correctly when run by hand, which is where this was
# first noticed.
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

# --------------------------------------------------------------------------
# LaTeX stripping
# --------------------------------------------------------------------------

KEEP_CMDS = (
    "emph", "textbf", "textit", "textsc", "lead", "xiaozhishi", "caption",
    "section", "subsection", "subsubsection", "chapter", "paragraph",
)


def strip_latex(s):
    """Reduce LaTeX source to runnable Chinese prose.

    Everything that is markup rather than words is removed: comments, math,
    tabular/figure/table bodies, command names, braces. Text *inside* the
    commands in KEEP_CMDS survives, because that is prose the reader sees.
    """
    s = re.sub(r"(?<!\\)%.*", "", s)
    s = re.sub(r"\$[^$]*\$", "", s)
    for env in ("tabular", "table", "figure", "equation", "verbatim"):
        s = re.sub(
            r"\\begin\{" + env + r"\}.*?\\end\{" + env + r"\}",
            "", s, flags=re.S,
        )
    for c in KEEP_CMDS:
        s = re.sub(r"\\" + c + r"\{", " ", s)
    s = re.sub(r"\\[a-zA-Z@]+\*?(\[[^\]]*\])?", " ", s)
    s = s.replace("{", " ").replace("}", " ").replace("~", " ")
    s = re.sub(r"[A-Za-z0-9_\-.,:;()\[\]/%‰°]+", " ", s)
    s = re.sub(r"[^\u4e00-\u9fff]+", " ", s)
    return s


# --------------------------------------------------------------------------
# Rule table
# --------------------------------------------------------------------------

# (id, severity, regex, message)
RULES = [
    # --- imbalanced contrast -------------------------------------------
    ("contrast-not-but", "high",
     r"不是[^。！？：；，]{1,30}[，,]\s*而是",
     "「不是…而是」：先立靶再打掉。直接陈述后半句。"),
    ("contrast-instead-of", "high",
     r"而不是",
     "「而不是」：改成正面陈述，或「并不」「并非」。"),
    ("contrast-rather-than", "high",
     r"而非",
     "「而非」：书面但过用，同样是先立靶再打掉。"),
    ("contrast-on-the-contrary", "high",
     r"恰恰相反",
     "「恰恰相反」：读者并不需要被提醒，直接说事实。"),
    # --- filler connectives --------------------------------------------
    ("fill-note", "high",
     r"值得注意的?是|需要注意的是|需要说明的是",
     "「值得/需要…」：纯过渡，删掉后句子通常更好。"),
    ("fill-rephrase", "high",
     r"换句话说|也就是说|换言之|一言以蔽之",
     "换一种说法：如果前一句说清楚了，这句就是冗余。"),
    ("fill-summary", "high",
     r"总而言之|综上所述|由此可见|综上",
     "总结式过渡：学术写作里通常是废话。"),
    ("fill-in-fact", "medium",
     r"事实上|实际上",
     "「事实上/实际上」：多半可删。"),
    ("fill-sense", "high",
     r"从?某种意义上(说|讲)?|某种程度上",
     "模糊限定：要么给条件，要么删。"),
    ("fill-essence", "medium",
     r"本质上是|归根结底|说到底|究其本质",
     "「本质上是」：论断性套话，除非真有还原论证。"),
    ("fill-one-sentence", "high",
     r"用一句话(概括|说)|一句话[，,]",
     "「一句话」：口语化，且暗示内容可压缩。"),
    # --- person ---------------------------------------------------------
    ("person-we", "high",
     r"我们",
     "第一人称复数：学术著作用「本书」「本文」或不写主语。"),
    # --- emphasis inflation --------------------------------------------
    ("emph-not-only", "medium",
     r"不仅仅?是[^。！？]{1,20}[，,]\s*更是",
     "「不仅是…更是」：递进式强调，过用显得空。"),
    ("emph-core", "medium",
     r"关键在于|核心在于|重点在于",
     "「关键在于」：如果真关键，删掉这三个字结论不变。"),
    ("emph-more-important", "medium",
     r"更重要的是|更为重要的是",
     "递进强调：连续出现两次以上就该换句式。"),
    # --- vague attribution ---------------------------------------------
    ("cite-vague", "high",
     r"有文献(指出|认为|表明)|有研究(指出|认为|表明)|有报道(称|指出)|某些研究",
     "模糊引证：给出具体作者与年份，或删。"),
    ("cite-generic", "medium",
     r"一般认为|普遍认为|通常认为|众所周知",
     "无主论断：要么给引文，要么改成条件句。"),
    # --- empty verbs ----------------------------------------------------
    ("verb-role", "medium",
     r"起到了[^。！？]{1,12}的作用|具有重要的?(意义|价值|作用)",
     "空心动词短语：改成具体做了什么。"),
    # --- LaTeX hazards --------------------------------------------------
    ("tex-percent", "high",
     r"(?<=.)(?<!\\)%(?!%)",
     "行内未转义的 %：LaTeX 会把它之后整行当注释，句子被截断。"),
    ("tex-circled", "high",
     r"[\u2460-\u2473]",
     "圈码数字（①②③）：多数中文字体缺字形，编译报缺字形。"),
    ("tex-ascii-quote", "medium",
     r'"',
     "ASCII 双引号：中文正文应使用全角引号。"),
]

# Word-frequency watch list: words that are not wrong but are tics when dense.
WATCH = {
    "套话式连接": [
        "值得注意", "需要说明", "也就是说", "换句话说", "总而言之", "综上所述",
        "由此可见", "事实上", "实际上", "某种程度上", "一方面", "另一方面",
    ],
    "失衡断言": [
        "不等于", "而是", "而非", "恰恰相反", "关键在于", "更重要的是",
        "本质上", "归根结底",
    ],
    "模糊限定": [
        "可能", "也许", "大约", "大概", "似乎", "一般认为", "普遍认为",
        "有研究", "某些",
    ],
    "高频动词": ["给出", "进行", "具有", "存在", "形成", "体现", "反映"],
}

MAX_EXAMPLES = 8

STOP = set("""
的 了 是 在 和 与 也 就 都 而 及 或 其 之 这 那 有 无 不 为 以 于 从 到 对
上 下 中 内 外 前 后 一 二 三 四 五 六 七 八 九 十 两 个 些 种 类 者 时 处
可 能 会 要 应 该 被 把 让 使 由 因 但 却 则 即 若 如 此 各 每 该 本 书 章
节 页 图 表 年 代 纪 世 期 时间 认为 指出 表明 显示 说明 表示 提出
可能 需要 可以 因此 所以 但是 因为 如果 虽然 由于 并且 而且 以及 对于
关于 通过 根据 按照 进行 具有 存在 出现 发生 形成 成为 属于 包括 例如
比如 主要 重要 明显 显著 相对 更加 非常 十分 特别 尤其 一般 通常 往往
一些 许多 大量 少量 部分 整个 全部 其他 另外 此外 同时 目前 现在 当时
之后 之前 以后 以前 以上 以下 之间 其中 这些 那些 这个 那个 这样 那样
什么 怎么 为什么 是否 不是 没有 就是 还是 只是 而是 不会 不能 可以
第一 第二 第三 第四 第五 一层 二层 三层 一方面 另一方面 它们 我们
""".split())


def check_regex(text):
    """Apply the rule table to one document's raw source."""
    findings = []
    for rid, severity, pattern, message in RULES:
        rx = re.compile(pattern)
        seen = 0
        for m in rx.finditer(text):
            seen += 1
            # A rule that fires on every quotation mark would bury the two
            # real problems in a wall of examples. Keep the first few with
            # full context and report the rest as a count: the number is what
            # tells the author the habit is systemic, the examples are what
            # tell them where.
            if seen > MAX_EXAMPLES:
                continue
            line = text.count("\n", 0, m.start()) + 1
            excerpt = text[max(0, m.start() - 30):m.end() + 30]
            excerpt = excerpt.replace("\n", " ")
            findings.append({
                "rule": rid,
                "severity": severity,
                "line": line,
                "match": m.group(0)[:60],
                "excerpt": excerpt,
                "message": message,
            })
        if seen > MAX_EXAMPLES:
            findings.append({
                "rule": rid,
                "severity": severity,
                "line": 0,
                "match": "…共 %d 处" % seen,
                "excerpt": "（仅列出前 %d 处）" % MAX_EXAMPLES,
                "message": message,
                "count": seen,
                "truncated": True,
            })
    findings.sort(key=lambda f: (f["line"], f["rule"]))
    return findings


def check_latex_env(raw):
    """Caption hazards the line-based rules cannot see."""
    out = []
    for m in re.finditer(r"\\caption\{", raw):
        start = m.end()
        depth, k = 1, start
        while k < len(raw) and depth > 0:
            if raw[k] == "{":
                depth += 1
            elif raw[k] == "}":
                depth -= 1
            k += 1
        body = raw[start:k - 1]
        line = raw.count("\n", 0, m.start()) + 1
        if "\\par" in body:
            out.append({
                "rule": "tex-par-in-caption", "severity": "high", "line": line,
                "match": "\\par",
                "excerpt": body[:60].replace("\n", " "),
                "message": "caption 里的 \\par 会报 caption@prepareanchor 错误。",
            })
        if "\n\n" in body or re.search(r"\n\s*\n", body):
            out.append({
                "rule": "tex-blank-in-caption", "severity": "high",
                "line": line, "match": "blank line",
                "excerpt": body[:60].replace("\n", " "),
                "message": "caption 里的空行会截断参数，编译报错。",
            })
    return out


# --------------------------------------------------------------------------
# Word frequency
# --------------------------------------------------------------------------

def tokenize(text, use_jieba=True):
    if use_jieba:
        try:
            import jieba
            jieba.setLogLevel(60)
            tokens = jieba.cut(text)
        except Exception:
            tokens = None
    else:
        tokens = None
    if tokens is None:
        # Bigram fallback so the auditor still reports something without jieba.
        tokens = [text[i:i + 2] for i in range(len(text) - 1)]
    return [w for w in tokens
            if len(w) >= 2 and w not in STOP
            and re.fullmatch(r"[\u4e00-\u9fff]+", w)]


def freq_profile(paths, use_jieba=True):
    per_file = {}
    for p in paths:
        raw = open(p, encoding="utf-8").read()
        text = strip_latex(raw)
        toks = tokenize(text, use_jieba)
        per_file[p] = {
            "chars": len(text.replace(" ", "")),
            "tokens": len(toks),
            "counts": collections.Counter(toks),
        }
    return per_file


def compare(per_file):
    """Flag words over-represented in one file relative to the others.

    The baseline is the pooled count of every *other* file, so a word is judged
    against the corpus it belongs to rather than against an outside list. A
    document set of one has no baseline and reports nothing — which is the
    honest answer, not a pass.
    """
    flagged = []
    paths = list(per_file)
    if len(paths) < 2:
        return flagged
    total = collections.Counter()
    for d in per_file.values():
        total.update(d["counts"])
    for p in paths:
        own = per_file[p]
        others_n = sum(per_file[q]["tokens"] for q in paths if q != p)
        if own["tokens"] < 300 or others_n < 300:
            continue
        for w, c in own["counts"].items():
            if c < 3:
                continue
            other_c = total[w] - c
            # A word seen twice in the whole corpus yields an enormous ratio
            # and no information. Require real presence on both sides before
            # calling a difference a difference.
            if total[w] < 10 or other_c < 5:
                continue
            rate_own = c / own["tokens"]
            rate_other = other_c / others_n
            ratio = rate_own / rate_other
            if ratio >= 4.0 and c >= 8:
                flagged.append({
                    "file": p,
                    "word": w,
                    "count": c,
                    "per_10k": round(rate_own * 10000, 1),
                    "corpus_per_10k": round(rate_other * 10000, 1),
                    "ratio": round(ratio, 2),
                })
    flagged.sort(key=lambda x: -x["ratio"])
    return flagged


def watch_hits(paths):
    hits = {}
    for p in paths:
        text = strip_latex(open(p, encoding="utf-8").read())
        row = {}
        for cat, words in WATCH.items():
            for w in words:
                c = text.count(w)
                if c:
                    row.setdefault(cat, []).append({"word": w, "count": c})
        hits[p] = row
    return hits


# --------------------------------------------------------------------------
# Environment doctor
# --------------------------------------------------------------------------

def doctor():
    import shutil
    report = {"latex": {}, "python": {}, "notes": []}
    for exe in ("xelatex", "biber", "pdflatex"):
        path = shutil.which(exe)
        report["latex"][exe] = {"found": path is not None, "path": path or ""}
    report["python"] = {
        "executable": sys.executable,
        "version": "%d.%d.%d" % sys.version_info[:3],
    }
    try:
        import jieba
        report["python"]["jieba"] = {"found": True, "version": getattr(jieba, "__version__", "?")}
    except Exception as e:
        report["python"]["jieba"] = {"found": False, "error": str(e)}
        report["notes"].append(
            "jieba 未安装：词频分析会退化为二元组切分，精度下降。安装：python -m pip install jieba"
        )
    if not report["latex"]["xelatex"]["found"]:
        report["notes"].append(
            "xelatex 未找到：正则规则仍可用，但无法验证 LaTeX 相关项是否真的能编译。"
        )
    return report


# --------------------------------------------------------------------------
# Entry
# --------------------------------------------------------------------------

def collect(paths):
    out = []
    for p in paths:
        if os.path.isdir(p):
            for name in sorted(os.listdir(p)):
                if name.endswith((".tex", ".md", ".txt")):
                    out.append(os.path.join(p, name))
        elif os.path.isfile(p):
            out.append(p)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["doctor", "regex", "freq", "full"])
    ap.add_argument("paths", nargs="*")
    ap.add_argument("--no-jieba", action="store_true")
    ap.add_argument("--top", type=int, default=25)
    args = ap.parse_args()

    result = {"action": args.action}
    use_jieba = not args.no_jieba

    if args.action == "doctor":
        result["report"] = doctor()
        print(json.dumps(result, ensure_ascii=False))
        return 0

    paths = collect(args.paths)
    if not paths:
        result["error"] = "no readable .tex/.md/.txt paths given"
        print(json.dumps(result, ensure_ascii=False))
        return 0

    if args.action in ("regex", "full"):
        findings = []
        for p in paths:
            raw = open(p, encoding="utf-8").read()
            for f in check_regex(raw):
                f["file"] = p
                findings.append(f)
            for f in check_latex_env(raw):
                f["file"] = p
                findings.append(f)
        findings.sort(key=lambda f: (f["file"], f["line"]))
        result["findings"] = findings
        by_sev = collections.Counter()
        total = 0
        for f in findings:
            n = f.get("count", 1)
            total += n
            by_sev[f["severity"]] += n
        result["summary"] = {
            "files": len(paths),
            "total": total,
            "high": by_sev.get("high", 0),
            "medium": by_sev.get("medium", 0),
        }

    if args.action in ("freq", "full"):
        prof = freq_profile(paths, use_jieba)
        result["corpus"] = {
            p: {"chars": d["chars"], "tokens": d["tokens"]}
            for p, d in prof.items()
        }
        result["top"] = {
            p: [{"word": w, "count": c}
                for w, c in d["counts"].most_common(args.top)]
            for p, d in prof.items()
        }
        result["overrepresented"] = compare(prof)
        result["watch"] = watch_hits(paths)

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
