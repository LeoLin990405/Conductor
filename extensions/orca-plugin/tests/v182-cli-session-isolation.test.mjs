import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_ISOLATED_DSH_HOME,
  buildHeadlessCommandSpec,
  ensureIsolatedDshHome,
  readDshRuntimeModel,
  shouldKeepCliSessions
} from '../worker/runtime/cli-command-builders.mjs'

test('v18.2: codex, claude, and dsh isolate sessions by default and honor SA_KEEP_CLI_SESSIONS=1', () => {
  const cwd = os.tmpdir()
  assert.equal(shouldKeepCliSessions({}), false)
  assert.equal(shouldKeepCliSessions({ SA_KEEP_CLI_SESSIONS: '1' }), true)
  assert.equal(shouldKeepCliSessions({ SA_KEEP_CLI_SESSIONS: 'true' }), true)

  const codexDefault = buildHeadlessCommandSpec({ orcaAgent: 'codex' }, { prompt: 'hi', cwd, env: {} })
  assert.ok(codexDefault.args.includes('--ephemeral'))
  const codexKeep = buildHeadlessCommandSpec({ orcaAgent: 'codex' }, { prompt: 'hi', cwd, env: { SA_KEEP_CLI_SESSIONS: '1' } })
  assert.equal(codexKeep.args.includes('--ephemeral'), false)

  const claudeDefault = buildHeadlessCommandSpec({ orcaAgent: 'claude' }, { prompt: 'hi', cwd, env: {} })
  assert.ok(claudeDefault.args.includes('--no-session-persistence'))
  const claudeKeep = buildHeadlessCommandSpec({ orcaAgent: 'claude' }, { prompt: 'hi', cwd, env: { SA_KEEP_CLI_SESSIONS: '1' } })
  assert.equal(claudeKeep.args.includes('--no-session-persistence'), false)

  const dshDefault = buildHeadlessCommandSpec({ orcaAgent: 'dsh' }, { prompt: 'hi', cwd, env: {} })
  assert.equal(dshDefault.envPatch.DSH_HOME, DEFAULT_ISOLATED_DSH_HOME)
  assert.equal(dshDefault.isolateDshHome, DEFAULT_ISOLATED_DSH_HOME)
  const dshKeep = buildHeadlessCommandSpec({ orcaAgent: 'dsh' }, { prompt: 'hi', cwd, env: { SA_KEEP_CLI_SESSIONS: '1' } })
  assert.equal(dshKeep.envPatch.DSH_HOME, undefined)
  assert.equal(dshKeep.isolateDshHome, undefined)

  // Already-isolated CLIs stay isolated
  assert.ok(buildHeadlessCommandSpec({ orcaAgent: 'pi' }, { prompt: 'hi', cwd, env: {} }).args.includes('--no-session'))
  assert.ok(buildHeadlessCommandSpec({ orcaAgent: 'omp' }, { prompt: 'hi', cwd, env: {} }).args.includes('--no-session'))
})

test('v18.2: ensureIsolatedDshHome links config/auth only, isolates sessions/storages, is idempotent, and rejects symlinks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v182-dsh-'))
  try {
    const src = path.join(tmp, 'src-dsh')
    const dst = path.join(tmp, 'iso-dsh')
    fs.mkdirSync(path.join(src, 'profiles'), { recursive: true })
    fs.mkdirSync(path.join(src, 'sessions'), { recursive: true })
    fs.mkdirSync(path.join(src, 'storages'), { recursive: true })
    fs.writeFileSync(path.join(src, '.credentials.yaml'), 'fake: true\n')
    fs.writeFileSync(path.join(src, 'cordis.patch.yml'), '[]\n')
    fs.writeFileSync(path.join(src, 'sessions', 'desktop.jsonl'), 'should-not-link\n')
    fs.writeFileSync(path.join(src, 'storages', 'workspace.json'), '{}\n')

    const r1 = ensureIsolatedDshHome({ sourceHome: src, isolatedHome: dst })
    assert.equal(r1.ok, true)
    assert.equal(fs.lstatSync(path.join(dst, '.credentials.yaml')).isSymbolicLink(), true)
    assert.equal(fs.lstatSync(path.join(dst, 'cordis.patch.yml')).isSymbolicLink(), true)
    assert.equal(fs.lstatSync(path.join(dst, 'profiles')).isSymbolicLink(), true)

    // sessions & storages must be REAL isolated directories, NOT symlinks
    assert.equal(fs.lstatSync(path.join(dst, 'sessions')).isSymbolicLink(), false)
    assert.equal(fs.lstatSync(path.join(dst, 'storages')).isSymbolicLink(), false)
    assert.equal(fs.existsSync(path.join(dst, 'sessions', 'desktop.jsonl')), false)
    assert.equal(fs.existsSync(path.join(dst, 'storages', 'workspace.json')), false)

    // Idempotent 2nd run
    const r2 = ensureIsolatedDshHome({ sourceHome: src, isolatedHome: dst })
    assert.equal(r2.ok, true)

    // Reject symlinked root
    const linkRoot = path.join(tmp, 'evil-link')
    fs.symlinkSync(src, linkRoot)
    const r3 = ensureIsolatedDshHome({ sourceHome: src, isolatedHome: linkRoot })
    assert.equal(r3.ok, false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v18.2: readDshRuntimeModel probes isolated dshHome sessions cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v182-probe-'))
  try {
    const cwd = path.join(tmp, 'repo')
    fs.mkdirSync(cwd, { recursive: true })
    const sessDir = path.join(tmp, 'iso-dsh', 'sessions', '--test-project--', 'session-abc123')
    fs.mkdirSync(sessDir, { recursive: true })
    fs.writeFileSync(
      path.join(sessDir, 'session.v4.jsonl'),
      `${JSON.stringify({ type: 'request/context', data: { provider: 'deepseek', model: 'deepseek-chat' } })}\n`
    )
    const res = readDshRuntimeModel({ sessionId: 'session-abc123', dshHome: path.join(tmp, 'iso-dsh') })
    assert.ok(res)
    assert.equal(res.model, 'deepseek-chat')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
