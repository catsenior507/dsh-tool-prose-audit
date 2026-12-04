/**
 * Interpreter discovery and bounded execution for the prose auditor.
 *
 * The auditor is a Python program because the word-frequency half needs jieba,
 * and there is no honest JavaScript substitute for Chinese segmentation. That
 * makes this module the plugin's single point of environmental failure, so it
 * reports rather than assumes:
 *
 * - A missing interpreter is a *reported status*, never a silent pass. The tool
 *   returns `unavailable` with the probe attached.
 * - A missing jieba does not disable the auditor; it downgrades it. The Python
 *   worker falls back to bigram splitting and says so, because "coarse" and
 *   "broken" must not look the same.
 * - A hung interpreter cannot hang the agent: the timeout escalates to kill and
 *   the partial output is still returned.
 *
 * @module @dsh-external/dsh-tool-prose-audit/python
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Windows needs the extension spelled out; spawn will not add it. */
export const WINDOWS = process.platform === 'win32'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Default worker script, resolved relative to this module. */
export const DEFAULT_SCRIPT = resolve(HERE, '..', 'python', 'audit.py')

/** Default configuration, overridden by the profile row's `config:` block. */
export const DEFAULTS = {
  pythonPath: '',
  scriptPath: DEFAULT_SCRIPT,
  timeoutMs: 120000,
  maxOutputChars: 200000,
  exposeTool: true,
}

/** Merge a profile row's config over the defaults, rejecting nonsense loudly. */
export function resolveConfig(raw) {
  const cfg = { ...DEFAULTS }
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      if (raw[key] !== undefined && raw[key] !== null) cfg[key] = raw[key]
    }
  }
  if (typeof cfg.timeoutMs !== 'number' || !Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0) {
    throw new Error('prose-audit: timeoutMs must be a positive number')
  }
  return cfg
}

/**
 * Run one child process and capture stdout.
 *
 * @param {string} command - executable to run.
 * @param {string[]} args - arguments.
 * @param {{timeoutMs:number, maxOutputChars:number}} limits - bounds.
 * @returns {Promise<{ok:boolean, code:number|null, stdout:string, stderr:string, timedOut:boolean}>}
 */
export function runProcess(command, args, limits) {
  return new Promise((done) => {
    let child
    try {
      child = spawn(command, args, {
        windowsHide: true,
        // Python on Windows encodes stdout with the console codepage (cp936
        // here) when piped, so a UTF-8 reader sees mojibake for every Chinese
        // character. Force UTF-8 on the child side rather than guessing on
        // this side: re-decoding GBK would break the moment the page changes.
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
    } catch (error) {
      done({ ok: false, code: null, stdout: '', stderr: String(error), timedOut: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const cap = limits.maxOutputChars
    child.stdout.on('data', (buf) => {
      if (stdout.length < cap) stdout += buf.toString('utf8')
    })
    child.stderr.on('data', (buf) => {
      if (stderr.length < cap) stderr += buf.toString('utf8')
    })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }, limits.timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ ok: false, code: null, stdout, stderr: String(error), timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ ok: code === 0, code, stdout, stderr, timedOut })
    })
  })
}

const CANDIDATES = WINDOWS ? ['python.exe', 'python3.exe', 'py.exe'] : ['python3', 'python']

/**
 * Find a working Python interpreter.
 *
 * Each candidate has to answer `--version` before it counts: on Windows a
 * `python.exe` shim that opens the Microsoft Store exists, exits 0, and prints
 * nothing useful, which would otherwise be accepted as a pass.
 *
 * @param {{pythonPath:string}} config - resolved plugin config.
 * @returns {Promise<{path:string|null, version:string, tried:string[]}>}
 */
export async function findPython(config) {
  const tried = []
  const candidates = config.pythonPath ? [config.pythonPath] : CANDIDATES
  for (const candidate of candidates) {
    tried.push(candidate)
    if (config.pythonPath && !existsSync(candidate)) continue
    const r = await runProcess(candidate, ['--version'], { timeoutMs: 15000, maxOutputChars: 4000 })
    const text = (r.stdout + ' ' + r.stderr).trim()
    const m = /Python\s+(\d+\.\d+\.\d+)/.exec(text)
    if (r.ok && m) return { path: candidate, version: m[1], tried }
  }
  return { path: null, version: '', tried }
}

/**
 * Probe the whole environment: interpreter, worker script, jieba, LaTeX.
 *
 * @param {object} config - resolved plugin config.
 * @returns {Promise<{python:object, script:string, jieba:object, latex:object, warnings:string[]}>}
 */
export async function probeEnvironment(config) {
  const warnings = []
  const py = await findPython(config)
  const probe = { python: py, script: config.scriptPath, jieba: {}, latex: {}, warnings }
  if (py.path === null) {
    warnings.push(
      '未找到可用的 Python 解释器：prose_audit 会返回 unavailable。安装 Python 3 或在配置里设置 pythonPath。',
    )
    return probe
  }
  if (!existsSync(config.scriptPath)) {
    warnings.push('找不到分析脚本 ' + config.scriptPath + '：prose_audit 会返回 unavailable。')
    return probe
  }
  const r = await runProcess(py.path, [config.scriptPath, 'doctor'], config)
  if (!r.ok) {
    warnings.push('分析脚本自检失败：' + (r.stderr || '未知错误').slice(0, 400))
    return probe
  }
  try {
    const parsed = JSON.parse(r.stdout)
    probe.jieba = parsed.report?.python?.jieba ?? { found: false }
    probe.latex = parsed.report?.latex ?? {}
    for (const note of parsed.report?.notes ?? []) warnings.push(note)
  } catch (error) {
    warnings.push('分析脚本的 doctor 输出无法解析：' + String(error))
  }
  return probe
}

/** Render a probe as boot-log lines. */
export function formatProbe(probe) {
  const lines = []
  if (probe.python.path === null) {
    lines.push('[prose-audit] Python 未找到')
    return lines
  }
  lines.push('[prose-audit] Python ' + probe.python.version + ' (' + probe.python.path + ')')
  const jieba = probe.jieba ?? {}
  lines.push(
    '[prose-audit] jieba ' + (jieba.found ? 'v' + (jieba.version ?? '?') + ' 就绪' : '未安装（词频将退化为二元组切分）'),
  )
  const xelatex = probe.latex?.xelatex
  lines.push(
    '[prose-audit] xelatex ' + (xelatex?.found ? '就绪' : '未找到（LaTeX 规则仍可用，但无法验证能否编译）'),
  )
  return lines
}

/** Locate the analysis script from a possibly relative configured path. */
export function resolveScript(path) {
  if (!path) return DEFAULT_SCRIPT
  return existsSync(path) ? resolve(path) : join(DEFAULT_SCRIPT)
}
