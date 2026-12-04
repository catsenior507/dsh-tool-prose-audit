/**
 * dsh-tool-prose-audit — host half.
 *
 * The problem this plugin answers is not "is the prose correct" — a spell
 * checker answers that. It is "does the prose read as though a particular
 * machine wrote it", which is a question about repetition, not about grammar.
 * A single sentence can be flawless and the chapter still sounds wrong,
 * because the same connective opened nine paragraphs in a row.
 *
 * Two detectors, because the failure has two shapes:
 *
 * 1. **Constructions that are wrong wherever they appear.** 「不是…而是」
 *    sets up a position to knock down. 「值得注意」announces importance instead
 *    of demonstrating it. An unescaped `%` truncates the sentence after it.
 *    These are decidable by looking, so they are regex rules.
 * 2. **Habits that are only wrong in excess.** 「本身」 is a precise word; used
 *    ninety times it is a tic. No rule can say how many is too many, but a
 *    comparison with the rest of the corpus can: the difference between a
 *    document and its siblings is measurable even when neither is wrong alone.
 *
 * The second detector is why this tool needs a directory rather than a file. A
 * lone document has no baseline, and the tool says so instead of inventing one.
 *
 * Pieces:
 *
 * - python/audit.py — the analysis itself: LaTeX stripping, rule table,
 *                     jieba word frequency, corpus comparison, doctor
 * - lib/python.js   — interpreter discovery and bounded execution
 * - lib/tool.js     — the `prose_audit` tool the agent drives
 *
 * @module @dsh-external/dsh-tool-prose-audit
 */

import { resolveConfig, probeEnvironment, formatProbe } from './python.js'
import { registerTool } from './tool.js'

/** Cordis plugin name. */
export const name = 'tool-prose-audit'

/** Registering a tool needs the tool registry and nothing else. */
export const inject = ['tools']

/** Log through whichever channel this profile actually has. */
function makeLogger(ctx) {
  const logger = ctx?.logger
  return {
    info(message) {
      if (typeof logger?.info === 'function') logger.info(message)
    },
    warn(message) {
      if (typeof logger?.warn === 'function') logger.warn(message)
    },
  }
}

/**
 * Mount the plugin.
 *
 * The environment probe runs at mount, not on first call, for the same reason
 * a compiler prints its version: an operator reading the boot log should learn
 * that the LaTeX toolchain or jieba is missing *before* trusting a clean report
 * from a tool that never actually ran.
 *
 * @param ctx - the plugin cordis context.
 * @param config - optional `config:` block from the profile row.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const log = makeLogger(ctx)

  void probeEnvironment(resolved)
    .then((probe) => {
      for (const line of formatProbe(probe)) log.info(line)
      for (const warning of probe.warnings) log.warn('[prose-audit] ' + warning)
    })
    .catch((error) => {
      log.warn('[prose-audit] 环境探测失败：' + String(error))
    })

  if (resolved.exposeTool === false) return

  let tools
  try {
    tools = ctx.tools
  } catch {
    tools = undefined
  }
  if (tools === undefined || typeof tools.register !== 'function') {
    log.warn('[prose-audit] tools 服务不可用，prose_audit 工具未注册')
    return
  }
  try {
    const dispose = registerTool(tools, resolved)
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => dispose(), 'tool-prose-audit: prose_audit tool')
    }
    log.info('[prose-audit] prose_audit 工具已注册')
  } catch (error) {
    log.warn('[prose-audit] 注册 prose_audit 工具失败：' + String(error))
  }
}

// Deliberately NO default export: cordis resolves a module plugin as
// module.default ?? module, so a default export would hide the named `inject`
// above and every `ctx.tools` read would fail with "cannot get property tools
// without inject".
