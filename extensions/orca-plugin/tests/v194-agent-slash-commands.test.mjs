import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BLOCKED_HEADLESS_SLASH_COMMANDS,
  getSlashToolHint,
  resolveHeadlessSlashForVendor,
  resolveProfile
} from '../worker/runtime/vendor-capability-matrix.mjs'
import { parseFreehandActions } from '../worker/orchestrator/freehand-action-parser.mjs'
import { compileStructuredDispatchToBash } from '../worker/orchestrator/sa-worker-command-parser.mjs'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SA_WORKER = path.join(PLUGIN_ROOT, 'bin', 'sa-worker')

test('v19.4: verified nativeSlashCommands reflect real headless CLI capabilities', () => {
  assert.ok(resolveProfile('claude').nativeSlashCommands.includes('/review'))
  assert.ok(resolveProfile('claude').nativeSlashCommands.includes('/compact'))
  assert.ok(resolveProfile('antigravity').nativeSlashCommands.includes('/plan'))
  assert.ok(resolveProfile('antigravity').nativeSlashCommands.includes('/review'))
  assert.ok(resolveProfile('qwen-code').nativeSlashCommands.includes('/review'))
  assert.deepEqual(resolveProfile('codex').nativeSlashCommands, [])
})

test('v19.4: resolveHeadlessSlashForVendor enforces native vs prompt_emulated and blocks interactive cmds', () => {
  for (const blocked of ['/login', '/clear', '/model', '/logout', '/exit']) {
    assert.ok(BLOCKED_HEADLESS_SLASH_COMMANDS.has(blocked))
    const res = resolveHeadlessSlashForVendor({ orcaAgent: 'claude', slashCommand: blocked, prompt: 'hi' })
    assert.equal(res.ok, false)
    assert.equal(res.blocked, true)
  }

  const agy = resolveHeadlessSlashForVendor({ orcaAgent: 'antigravity', slashCommand: '/plan', prompt: 'Design cache layer' })
  assert.equal(agy.ok, true)
  assert.equal(agy.mode, 'native_slash')
  assert.equal(agy.prompt, '/plan Design cache layer')

  const qwen = resolveHeadlessSlashForVendor({ orcaAgent: 'qwen-code', slashCommand: '/review', prompt: 'Check diff' })
  assert.equal(qwen.ok, true)
  assert.equal(qwen.mode, 'native_slash')
  assert.equal(qwen.prompt, '/review Check diff')

  const codex = resolveHeadlessSlashForVendor({ orcaAgent: 'codex', slashCommand: '/review', prompt: 'Check diff' })
  assert.equal(codex.ok, true)
  assert.equal(codex.mode, 'prompt_emulated')
  assert.match(codex.prompt, /^\[\/review\]/)
})

test('v19.4: getSlashToolHint emits vendor-tailored native slash/skill hints', () => {
  assert.match(getSlashToolHint('claude'), /\/review/)
  assert.match(getSlashToolHint('antigravity'), /print mode/)
  assert.match(getSlashToolHint('qwen-code'), /qwen review/)
  assert.match(getSlashToolHint('zcode'), /zcode commands list/)
  assert.match(getSlashToolHint('codex'), /mounted skills/)
  assert.equal(getSlashToolHint('unknown-vendor'), '')
})

test('v19.4: parser & compiler forward slash_command safely and reject blocked/injected values', () => {
  const parsed = parseFreehandActions(JSON.stringify({
    action: 'dispatch_worker',
    role: 'review',
    brief: 'Inspect PR diff',
    slash_command: '/review'
  }))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].slashCommand, '/review')

  const compiled = compileStructuredDispatchToBash(parsed[0])
  assert.equal(compiled.ok, true)
  assert.ok(compiled.command.includes("--slash-cmd '/review'"))

  const blocked = compileStructuredDispatchToBash({
    action: 'dispatch_worker',
    role: 'review',
    brief: 'bad',
    slash_command: '/login'
  })
  assert.equal(blocked.ok, false)

  const injected = compileStructuredDispatchToBash({
    action: 'dispatch_worker',
    role: 'review',
    brief: 'bad',
    slash_command: '/review; rm -rf /'
  })
  assert.equal(injected.ok, false)
})

test('v19.4: bin/sa-worker --dry-run supports --slash-cmd and injects Native Slash Hint', () => {
  const out = execFileSync(process.execPath, [
    SA_WORKER, '--dry-run', '--agent', 'claude', '--role', 'review', '--slash-cmd', '/review', 'Audit auth changes'
  ], { encoding: 'utf8' })
  const jsonStart = out.indexOf('{')
  const payload = JSON.parse(out.slice(jsonStart))
  assert.equal(payload.slashCommand, '/review')
  assert.equal(payload.slashMode, 'native_slash')
  assert.ok(payload.prompt.startsWith('/review Audit auth changes'))
  assert.ok(payload.prompt.includes('[Native Slash Hint:'))
})
