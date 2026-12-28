import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  clampUsedPercent,
  maxUsedWindow,
  resolveCodexBarPaths,
  startCodexBarStatusBar
} from '../worker/orchestrator/codexbar-statusbar.mjs'
import {
  checkLocalAgentClis,
  registerToolkitUtilityCommands
} from '../worker/orchestrator/toolkit-commands.mjs'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('v19.1: orca-plugin manifest absorbs CodexBar font, 8 quota items, and utility commands', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.contributes.fonts[0].family, 'CodexBar Logos')
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, manifest.contributes.fonts[0].faces[0].path)))
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, 'scripts', 'codexbar_snapshot.py')))

  const sbIds = manifest.contributes.statusBarItems.map((i) => i.id)
  assert.equal(sbIds.length, 8, 'Orca manifest allows at most 8 statusBarItems per plugin')
  for (const id of ['cb-step', 'cb-kimi', 'cb-cursor', 'cb-manus', 'cb-mimo', 'cb-doubao', 'cb-qwen', 'cond-status']) {
    assert.ok(sbIds.includes(id), `missing statusBarItem ${id}`)
  }

  const cmdIds = manifest.contributes.commands.map((c) => c.id)
  for (const id of ['codexbar.refresh', 'codexbar.summary', 'conductor.cli.check', 'conductor.blurt.record']) {
    assert.ok(cmdIds.includes(id), `missing command ${id}`)
  }
})

test('v19.1: codexbar-statusbar clamps expired windows, renders cached snapshot, and stops cleanly', async () => {
  const now = Date.parse('2026-12-28T12:00:00Z')
  assert.equal(clampUsedPercent(82.4, '2026-12-29T00:00:00Z', now), 82)
  assert.equal(clampUsedPercent(82.4, '2026-12-27T00:00:00Z', now), 0)
  assert.equal(clampUsedPercent(140, null, now), 100)
  assert.equal(maxUsedWindow({ windows: [{ used_percent: 45 }, { role: 'extra', used_percent: 99 }] }, now).used, 45)

  const paths = resolveCodexBarPaths()
  assert.ok(paths.snapshotScript.endsWith(path.join('orca-plugin', 'scripts', 'codexbar_snapshot.py')))

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v191-cb-'))
  const snapPath = path.join(tmp, 'codexbar-snapshot.json')
  fs.writeFileSync(snapPath, JSON.stringify({
    updatedAt: new Date(now).toISOString(),
    providers: [{ provider: 'stepfun', windows: [{ used_percent: 23 }] }]
  }))

  const updates = []
  const cmds = new Map()
  const orca = {
    commands: { register: (id, fn) => { cmds.set(id, fn); return { dispose() {} } } },
    host: { call: async (m, p) => { if (m === 'statusBar.update') updates.push(p) } }
  }
  const bar = startCodexBarStatusBar(orca, { disablePoller: true, snapshotPath: snapPath })
  try {
    await bar.updateBar(false, { skipSlow: true })
    const step = updates.find((u) => u.id === 'cb-step')
    assert.ok(step && step.text.includes('23%'))
    assert.ok(cmds.has('codexbar.refresh') && cmds.has('codexbar.summary'))
  } finally {
    bar.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v19.1: toolkit-commands checks CLIs and registers cli.check & blurt.record cleanly', async () => {
  const res = await checkLocalAgentClis({
    clis: [
      { id: 'codex', bin: 'codex', args: ['--version'] },
      { id: 'missing', bin: 'missing', args: ['--version'] }
    ],
    execFn: async (bin) => {
      if (bin === 'codex') return { stdout: 'codex 0.50.0\n', stderr: '' }
      throw new Error('ENOENT')
    }
  })
  assert.equal(res.installedCount, 1)
  assert.equal(res.total, 2)
  assert.equal(res.clis[0].version, 'codex 0.50.0')

  const cmds = new Map()
  const orca = {
    commands: { register: (id, fn) => { cmds.set(id, fn); return { dispose() {} } } },
    host: { call: async () => {} }
  }
  registerToolkitUtilityCommands(orca, {
    execFn: async () => ({ stdout: 'ok\n', stderr: '' })
  })
  assert.ok(cmds.has('conductor.cli.check'))
  assert.ok(cmds.has('conductor.blurt.record'))
})
