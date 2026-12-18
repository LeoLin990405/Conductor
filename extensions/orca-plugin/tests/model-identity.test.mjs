import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'

import { parseSaWorkerMetadata, rewriteSaWorkerCommand } from '../worker/freehand-runtime.mjs'
import { resolveEffectiveModelLabel, resolveWorkerExecutionProfile } from '../worker/headless-runner.mjs'
import {
  parseAcpConfigOptionsRuntimeModel,
  parseDshRuntimeModelEvent,
  parseDshSessionRuntimeModel,
  parseModelIdentity,
  readDshRuntimeModel
} from '../worker/model-identity.mjs'

test('model identity parsing preserves Orca tuple boundaries and opaque CLI IDs', () => {
  assert.deepEqual(parseModelIdentity('["deepseek-account","deepseek-flash"]'), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    id: '["deepseek-account","deepseek-flash"]'
  })
  assert.deepEqual(parseModelIdentity('zai/glm-5.3'), {
    provider: '',
    model: 'zai/glm-5.3',
    id: 'zai/glm-5.3'
  })
  assert.equal(parseModelIdentity('gpt-6.3-astra·默认')?.model, 'gpt-6.3-astra')
  assert.deepEqual(parseModelIdentity({ id: '["deepseek-official","deepseek-v4-pro"]', label: 'DeepSeek-V4-Pro' }), {
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    id: '["deepseek-official","deepseek-v4-pro"]'
  })
  assert.equal(parseModelIdentity('["broken"'), null)
})

test('worker profiles accept Orca composite model IDs without leaking tuple syntax into labels', () => {
  const model = '["deepseek-account","deepseek-flash"]'
  const profile = resolveWorkerExecutionProfile({ agent: { id: 'dsh', orcaAgent: 'dsh' }, model })
  assert.equal(profile.model, model)
  assert.deepEqual(resolveEffectiveModelLabel({ id: 'dsh', orcaAgent: 'dsh' }, profile), {
    model: 'deepseek-flash',
    provider: 'deepseek-account',
    isDefault: false
  })
  assert.equal(
    rewriteSaWorkerCommand(`sa-worker --model ${model} 'check model flags -m x'`, { model }),
    `sa-worker --model '["deepseek-account","deepseek-flash"]' 'check model flags -m x'`
  )
})

test('ACP config_option_update uses currentValue, never catalog/default entries', () => {
  const runtime = parseAcpConfigOptionsRuntimeModel({
    sessionUpdate: 'config_option_update',
    configOptions: [{
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: '["deepseek-official","deepseek-v4-pro"]',
      options: [{ group: 'deepseek-account', options: [{ value: '["deepseek-account","deepseek-flash"]', name: 'default' }] }]
    }]
  })
  assert.deepEqual(runtime, {
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    source: 'acp-config-option'
  })
  assert.equal(parseAcpConfigOptionsRuntimeModel({ configOptions: [{ id: 'model', category: 'model', options: [] }] }), null)
})

test('DSH durable session parser selects the latest complete request/context record', () => {
  const older = { type: 'request/context', time: 1, data: { provider: 'deepseek-account', model: 'deepseek-flash' } }
  const newer = { type: 'request/context', time: 2, data: { provider: 'deepseek-official', model: 'deepseek-v4-pro', contextWindow: 1000 } }
  const raw = [
    JSON.stringify(older),
    JSON.stringify({ type: 'text', text: 'working' }),
    JSON.stringify(newer),
    '{"type":"request/context","data":{"provider":"truncated"'
  ].join('\n')
  assert.deepEqual(parseDshSessionRuntimeModel(raw), {
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    source: 'dsh-session',
    observedAt: 2
  })
  assert.equal(parseDshSessionRuntimeModel('{"type":"text","text":"no model yet"}'), null)
  assert.equal(parseDshRuntimeModelEvent({ type: 'request/context', data: { provider: 'deepseek-official' } }), null)
})

test('sa-worker runtime metadata overrides defaults and is cleared across failover', () => {
  const dsh = parseSaWorkerMetadata([
    '[sa-worker] agent=dsh (DeepSeek Harness, vendor=deepseek, mode=build, effort=high, idle=420s, max=3600s)',
    '[sa-worker] runtime: provider=deepseek-official, model=deepseek-v4-pro, source=dsh-session'
  ].join('\n'))
  assert.equal(dsh.modelUsed, 'deepseek-v4-pro')
  assert.equal(dsh.modelProvider, 'deepseek-official')
  assert.equal(dsh.modelSource, 'dsh-session')

  const failed = parseSaWorkerMetadata([
    '[sa-worker] agent=dsh (DeepSeek Harness, vendor=deepseek, mode=build, effort=high, model=deepseek-flash·默认, idle=420s, max=3600s)',
    '[sa-worker] runtime: provider=deepseek-account, model=deepseek-flash, source=dsh-session',
    '[sa-worker] failover: dsh failed (timeout) -> claude (Claude)'
  ].join('\n'))
  assert.equal(failed.agentId, 'claude')
  assert.equal(failed.modelUsed, null)
  assert.equal(failed.modelProvider, undefined)
  assert.equal(failed.modelSource, undefined)

  const backup = parseSaWorkerMetadata([
    '[sa-worker] agent=dsh (DeepSeek Harness, vendor=deepseek, mode=build, effort=high, model=deepseek-flash·默认, idle=420s, max=3600s)',
    '[sa-worker] runtime: provider=deepseek-account, model=deepseek-flash, source=dsh-session',
    '[sa-worker] failover: dsh failed (timeout) -> claude (Claude)',
    '[sa-worker] runtime: model=claude-opus-5-5, source=cli-init'
  ].join('\n'))
  assert.equal(backup.agentId, 'claude')
  assert.equal(backup.modelUsed, 'claude-opus-5-5')
  assert.equal(backup.modelProvider, undefined)
  assert.equal(backup.modelSource, 'cli-init')
})

test('readDshRuntimeModel reads zstd DSH session logs and leaves unknown models unknown', () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-dsh-model-'))
  try {
    const sessionDir = path.join(dshHome, 'sessions', '--test--', 'session-runtime-model')
    fs.mkdirSync(sessionDir, { recursive: true })
    const record = { type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } }
    fs.writeFileSync(
      path.join(sessionDir, 'session.v4.jsonl.zstd'),
      zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(record)}\n`))
    )
    assert.deepEqual(readDshRuntimeModel({ sessionId: 'session-runtime-model', dshHome }), {
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      source: 'dsh-session',
      sessionId: 'session-runtime-model'
    })
    assert.equal(readDshRuntimeModel({ sessionId: 'session-missing', dshHome }), null)
  } finally {
    fs.rmSync(dshHome, { recursive: true, force: true })
  }
})
