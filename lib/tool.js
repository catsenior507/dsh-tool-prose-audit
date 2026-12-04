/**
 * The model-facing half: `prose_audit`.
 *
 * The premise, stated once because it is what separates this from re-reading
 * the draft: **a style check that cannot name a line is not a check.** Every
 * finding here carries a rule id, a severity, and the sentence it fired on, so
 * the author can accept or reject it in place rather than re-reading a chapter
 * hoping to notice a habit.
 *
 * Actions, cheapest first:
 *
 * - `doctor` — what can be checked here, with versions. Call it when a report
 *   looks suspiciously clean; "nothing found" and "nothing ran" must not look
 *   the same.
 * - `regex` — the rule table over one file or a directory.
 * - `freq` — word frequency, plus the corpus comparison that finds tics.
 * - `full` — both.
 *
 * @module @dsh-external/dsh-tool-prose-audit/tool
 */

import { existsSync } from 'node:fs'
import { findPython, resolveScript, runProcess } from './python.js'

/** The model-facing tool name. */
export const TOOL_NAME = 'prose_audit'

const DESCRIPTION = [
  'Audit Chinese academic prose for machine-sounding constructions and for word-frequency tics.',
  'Two detectors: a regex rule table for constructions that are wrong wherever they appear (不是…而是, 而不是, 而非, 值得注意, 换句话说, 我们, 事实上, 模糊引证, 未转义的 %, caption 里的 \\par, 圈码数字, ASCII 引号), and a word-frequency comparison that flags words over-represented in one document relative to its siblings — the only way a tic like 「本身」九十次 becomes visible, since no single use is wrong.',
  'Pass a DIRECTORY, not a single file, for the frequency comparison to have a baseline. A lone document reports no over-representation and says so instead of inventing one.',
  'Run doctor first when a report comes back clean: it distinguishes "nothing found" from "nothing ran".',
].join(' ')

/** Parameter schema, written directly as JSON Schema. */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['doctor', 'regex', 'freq', 'full'],
      description:
        'doctor reports which checked dependencies exist and their versions. regex applies the rule table. freq runs word frequency and the corpus comparison. full runs both.',
    },
    path: {
      type: 'string',
      description:
        'One file or one directory (.tex/.md/.txt are collected from a directory). A directory is required for the frequency comparison to have a baseline.',
    },
    top: {
      type: 'integer',
      description: 'How many top words to list per document (default 25).',
    },
  },
  required: ['action'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    verdict: { type: 'string' },
    summary: { type: 'object' },
    note: { type: 'string' },
    raw: { type: 'object' },
  },
}

/** Render a finished call as the message the model reads. */
function render(_args, value) {
  const lines = []
  lines.push('prose_audit ' + value.action + ' → ' + value.verdict)
  if (value.note) lines.push(value.note)
  if (value.summary) {
    const s = value.summary
    lines.push(
      '文件 ' + s.files + ' 个，问题 ' + s.total + ' 处（high ' + s.high + ', medium ' + s.medium + '）',
    )
  }
  for (const f of value.findings ?? []) {
    const where = f.file ? f.file.split(/[\\/]/).pop() + ':' + f.line + ' ' : ''
    lines.push('  [' + f.severity + '] ' + where + f.rule + ' — ' + f.match + '  「' + f.excerpt + '」')
    lines.push('      ' + f.message)
  }
  // Cap what the model reads. The full list stays in the structured result,
  // but 300 over-represented words is not a report, it is a wall: the reader
  // needs the top few to recognise a habit, not an exhaustive inventory of
  // every topical word the chapter legitimately uses.
  const shown = (value.overrepresented ?? []).slice(0, 12)
  for (const o of shown) {
    lines.push(
      '  [freq] ' +
        o.file.split(/[\\/]/).pop() +
        ' 「' + o.word + '」 ' + o.count + ' 次，' +
        o.per_10k + '/万字（其余 ' + o.corpus_per_10k + '/万字，' + o.ratio + ' 倍）',
    )
  }
  const hidden = (value.overrepresented ?? []).length - shown.length
  if (hidden > 0) lines.push('  …另有 ' + hidden + ' 条词频候选未列出（见结构化结果）')
  for (const [file, cats] of Object.entries(value.watch ?? {})) {
    for (const [cat, items] of Object.entries(cats)) {
      lines.push(
        '  [watch:' + cat + '] ' + file.split(/[\\/]/).pop() + ' ' +
          items.map((i) => i.word + '×' + i.count).join(' '),
      )
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Register `prose_audit`.
 * @param tools - the tools service from the plugin context.
 * @param config - resolved plugin config.
 * @returns whatever `register` returns, so the caller can dispose it.
 */
export function registerTool(tools, config) {
  const definition = {
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      return run(config, args ?? {})
    },
  }
  return tools.register(definition)
}

/** One execution. */
async function run(config, args) {
  const action = typeof args.action === 'string' ? args.action : 'doctor'
  const scriptPath = resolveScript(config.scriptPath)

  if (action !== 'doctor') {
    if (typeof args.path !== 'string' || args.path.length === 0) {
      return {
        ok: false,
        action,
        verdict: 'unavailable',
        note: 'action=' + action + ' 需要 path。',
      }
    }
    if (!existsSync(args.path)) {
      return {
        ok: false,
        action,
        verdict: 'unavailable',
        note: '路径不存在：' + args.path,
      }
    }
  }

  const py = await findPython(config)
  if (py.path === null) {
    return {
      ok: false,
      action,
      verdict: 'unavailable',
      note: '未找到 Python 解释器（试过 ' + py.tried.join(', ') + '）。装 Python 3 或在插件配置里设 pythonPath。',
    }
  }
  if (!existsSync(scriptPath)) {
    return { ok: false, action, verdict: 'unavailable', note: '找不到分析脚本：' + scriptPath }
  }

  const argv = [scriptPath, action]
  if (action !== 'doctor') {
    argv.push(args.path)
    if (Number.isInteger(args.top) && args.top > 0) argv.push('--top', String(args.top))
  }

  const r = await runProcess(py.path, argv, config)
  if (r.timedOut) {
    return {
      ok: false,
      action,
      verdict: 'unavailable',
      note: '分析超时（' + config.timeoutMs + 'ms）。文件过大时可用 top 减少输出，或提高配置里的 timeoutMs。',
    }
  }
  if (!r.ok && r.stdout.length === 0) {
    return {
      ok: false,
      action,
      verdict: 'unavailable',
      note: '分析脚本失败：' + (r.stderr || '无输出').slice(0, 600),
    }
  }

  let parsed
  try {
    parsed = JSON.parse(r.stdout)
  } catch (error) {
    return {
      ok: false,
      action,
      verdict: 'unavailable',
      note: '分析脚本输出无法解析为 JSON：' + String(error),
    }
  }

  if (action === 'doctor') {
    const notes = parsed.report?.notes ?? []
    return {
      ok: true,
      action,
      verdict: notes.length === 0 ? 'ready' : 'degraded',
      note: notes.join(' '),
      raw: parsed.report,
    }
  }

  const summary = parsed.summary
  const findings = parsed.findings ?? []
  const over = parsed.overrepresented ?? []
  const high = summary?.high ?? 0
  let verdict = 'clean'
  if (high > 0) verdict = 'issues'
  else if ((summary?.total ?? 0) > 0 || over.length > 0) verdict = 'notes'

  let note = ''
  if (action === 'freq' && over.length === 0) {
    note =
      '没有发现显著的词频异常。注意这只在给出多个文件时才有意义——单个文件没有基线，' +
      '这个结果不代表没有问题，只代表没有可比较的对象。'
  }

  // Build the result key by key instead of declaring every field up front:
  // a declared-but-undefined key survives into the object and then vanishes
  // from JSON, which the harness rejects as "not lossless JSON". Only fields
  // this action actually produced belong here.
  const out = { ok: true, action, verdict }
  if (summary) out.summary = summary
  if (findings.length > 0 || action !== 'freq') out.findings = findings
  if (over.length > 0) out.overrepresented = over
  if (Object.keys(parsed.watch ?? {}).length > 0) out.watch = parsed.watch
  if (parsed.corpus) out.corpus = parsed.corpus
  if (parsed.top) out.top = parsed.top
  if (note) out.note = note
  return out
}
