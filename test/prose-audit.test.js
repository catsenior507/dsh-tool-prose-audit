import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig, findPython, runProcess, probeEnvironment } from '../lib/python.js'

test('resolveConfig rejects a non-positive timeout', () => {
  assert.throws(() => resolveConfig({ timeoutMs: 0 }), /timeoutMs/)
  assert.throws(() => resolveConfig({ timeoutMs: -5 }), /timeoutMs/)
})

test('resolveConfig keeps defaults and applies overrides', () => {
  const base = resolveConfig(undefined)
  assert.equal(base.exposeTool, true)
  assert.ok(base.scriptPath.endsWith('audit.py'))
  const tuned = resolveConfig({ timeoutMs: 5000, exposeTool: false })
  assert.equal(tuned.timeoutMs, 5000)
  assert.equal(tuned.exposeTool, false)
})

test('runProcess reports a missing executable instead of throwing', async () => {
  const r = await runProcess('definitely-not-a-real-binary-xyz', [], {
    timeoutMs: 5000,
    maxOutputChars: 1000,
  })
  assert.equal(r.ok, false)
})

test('findPython locates an interpreter on this machine', async () => {
  const py = await findPython({ pythonPath: '' })
  assert.ok(py.path, 'expected a Python interpreter; tried ' + py.tried.join(', '))
  assert.match(py.version, /^\d+\.\d+\.\d+$/)
})

test('probeEnvironment returns a script path and no crash without the worker', async () => {
  const probe = await probeEnvironment(
    resolveConfig({ scriptPath: join(tmpdir(), 'no-such-script.py') }),
  )
  assert.ok(probe.python.path)
  assert.ok(Array.isArray(probe.warnings))
  assert.ok(probe.warnings.length > 0, 'a missing script must be reported')
})

test('the worker reports a machine-sounding construction with a line number', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prose-audit-'))
  try {
    const f = join(dir, 'sample.tex')
    writeFileSync(
      f,
      '这不是一个问题，而是一个机会。值得注意的是，我们应当关注它。\n',
      'utf8',
    )
    const py = await findPython({ pythonPath: '' })
    const r = await runProcess(py.path, [resolveConfig(undefined).scriptPath, 'regex', f], {
      timeoutMs: 60000,
      maxOutputChars: 100000,
    })
    assert.equal(r.ok, true, r.stderr)
    const parsed = JSON.parse(r.stdout)
    const rules = new Set(parsed.findings.map((x) => x.rule))
    assert.ok(rules.has('contrast-not-but'), 'expected 不是…而是 to fire')
    assert.ok(rules.has('person-we'), 'expected 我们 to fire')
    assert.ok(parsed.findings.every((x) => typeof x.line === 'number'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
