import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import activate, { resolveFirstExisting, resolveRuntimePaths } from '../worker/main.mjs'

test('resolveRuntimePaths resolves repo-local standalone codexbar_snapshot.py and python', () => {
  const paths = resolveRuntimePaths()
  assert.ok(paths.snapshotScript.endsWith(path.join('scripts', 'codexbar_snapshot.py')))
  assert.ok(!paths.snapshotScript.includes('conductor-wt'), `unexpected legacy worktree path: ${paths.snapshotScript}`)
  assert.ok(fs.existsSync(paths.snapshotScript))
  assert.ok(paths.snapshotPython.length > 0)
  assert.equal(resolveFirstExisting(['/nonexistent/__codexbar_test__'], 'fallback-bin'), 'fallback-bin')
})

test('activate returns a deactivate hook that cleanly releases timers and watchers', async () => {
  const calls = []
  const commands = new Map()
  const mockOrca = {
    host: {
      call: async (method, payload) => {
        calls.push({ method, payload })
        return { ok: true }
      }
    },
    commands: {
      register: (id, fn) => {
        commands.set(id, fn)
      }
    }
  }
  const handle = await activate(mockOrca)
  assert.equal(typeof handle?.deactivate, 'function')
  assert.ok(commands.has('codexbar.refresh'))
  assert.ok(commands.has('codexbar.summary'))
  assert.ok(calls.some((c) => c.method === 'statusBar.update'))
  // Calling deactivate twice should be safe and idempotent
  handle.deactivate()
  handle.deactivate()
})
