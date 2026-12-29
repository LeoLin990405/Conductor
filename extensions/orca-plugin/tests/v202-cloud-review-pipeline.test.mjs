import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  canAutoPromoteAfterReview,
  resolveModelPipeline,
  runCloudReview,
  shouldTriggerCloudReview
} from '../worker/decision/index.mjs'
import {
  distillThreadExperience,
  selectVerifiedMemfwEntries
} from '../worker/orchestrator/index.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v202-review-'))
}

function makeSampleThread(extra = '') {
  const token = ['sk', 'v202', 'secretleak', '99999999'].join('-')
  return {
    id: 't_v202',
    title: 'SQLite WAL 并发修复',
    worktreeName: 'memfw · main',
    messages: [
      { role: 'user', content: `修复 SQLITE_BUSY 并发锁冲突 token=${token}` },
      { role: 'assistant', content: `已开启 WAL 与 busy_timeout=5000，修改 src/memfw/store.py，通过 \`pytest tests/test_db.py\`。${extra}` }
    ],
    __secret: token
  }
}

test('v20.2 shouldTriggerCloudReview honors local_only, fallback, and Mode C escalation rules', () => {
  const pipeline = resolveModelPipeline({ configPath: '/nonexistent/model-pipeline.json', env: {} })
  assert.deepEqual(shouldTriggerCloudReview({ mode: 'local_only', highImpact: true, anomalies: 2, pipeline }), {
    trigger: false,
    reason: 'local_only'
  })
  assert.deepEqual(shouldTriggerCloudReview({ mode: 'local_with_cloud_fallback', highImpact: true, anomalies: 2, pipeline }), {
    trigger: false,
    reason: 'fallback_mode'
  })
  assert.deepEqual(shouldTriggerCloudReview({ mode: 'local_then_cloud_review', highImpact: false, localConfidence: 0.94, anomalies: 0, pipeline }), {
    trigger: false,
    reason: 'high_confidence_low_impact'
  })
  assert.deepEqual(shouldTriggerCloudReview({ mode: 'local_then_cloud_review', highImpact: false, localConfidence: 0.68, anomalies: 0, pipeline }), {
    trigger: true,
    reason: 'uncertain_confidence'
  })
  assert.deepEqual(shouldTriggerCloudReview({ mode: 'local_then_cloud_review', highImpact: true, localConfidence: 0.99, anomalies: 0, pipeline }), {
    trigger: true,
    reason: 'high_impact'
  })
  assert.deepEqual(shouldTriggerCloudReview({ mode: 'local_then_cloud_review', highImpact: false, localConfidence: 0.99, anomalies: 1, pipeline }), {
    trigger: true,
    reason: 'grounding_anomaly'
  })
})

test('v20.2 Mode C APPROVE promotes to memfw; REVISE, REJECT, and cloud-unavailable fail-closed block promotion', async () => {
  const tmp = makeTmpDir()
  const envFile = path.join(tmp, 'deepseek.env')
  const fakeKey = ['sk', 'v202', 'apikey', '1234567890'].join('-')
  fs.writeFileSync(envFile, `DEEPSEEK_API_KEY=${fakeKey}\n`, 'utf8')
  const pipeline = resolveModelPipeline({
    configPath: '/nonexistent/model-pipeline.json',
    env: {},
    overrides: { cloud: { keyFilePath: envFile } }
  })
  const thread = makeSampleThread()
  const localDigestJson = JSON.stringify({
    oneLiner: '开启 WAL 修复 SQLITE_BUSY',
    decisions: [{ choice: '开启 WAL', why: '避免并发写锁', evidence: 'WAL' }],
    pitfalls: [{ symptom: 'SQLITE_BUSY', rootCause: '写锁冲突', fix: 'busy_timeout=5000', evidence: 'SQLITE_BUSY' }],
    openRisks: [],
    keyFiles: ['src/memfw/store.py'],
    verifyCmds: [{ cmd: 'pytest tests/test_db.py', result: 'ok' }]
  })

  try {
    const makeFetch = (cloudResponder) => {
      let seenCloudBody = ''
      const fn = async (url, init) => {
        if (String(url).includes('127.0.0.1:11434')) {
          return { ok: true, json: async () => ({ message: { content: localDigestJson } }) }
        }
        seenCloudBody = String(init?.body || '')
        return cloudResponder(url, init)
      }
      fn.getCloudBody = () => seenCloudBody
      return fn
    }

    // 1. APPROVE -> promoted, redacted draft + evidence sent
    const fApprove = makeFetch(() => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              verdict: 'APPROVE',
              confidence: 0.96,
              summary: '草稿与证据一致',
              issues: [],
              suggestedFixes: []
            })
          }
        }]
      })
    }))
    const approved = await distillThreadExperience(thread, { pipeline, fetchImpl: fApprove })
    assert.equal(approved.distiller, 'ollama:gemma4:26b')
    assert.equal(approved.cloudReview.verdict, 'APPROVE')
    assert.equal(approved.cloudReview.status, 'approved')
    assert.equal(approved.cloudReview.reviewedBy, 'deepseek:deepseek-chat')
    assert.equal(approved.canPromoteToMemfw, true)
    assert.equal(fApprove.getCloudBody().includes(thread.__secret), false, 'secret must be redacted before cloud review')
    assert.equal(fApprove.getCloudBody().includes('evidence'), true, 'cloud reviewer must receive grounded evidence')
    assert.ok(selectVerifiedMemfwEntries(approved, 'memfw').length >= 1)

    // 2. REJECT -> blocked from memfw promotion
    const fReject = makeFetch(() => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              verdict: 'REJECT',
              confidence: 0.92,
              summary: '含虚构路径',
              issues: ['引用了不存在的模块'],
              suggestedFixes: ['删除虚构路径']
            })
          }
        }]
      })
    }))
    const rejected = await distillThreadExperience(thread, { pipeline, fetchImpl: fReject })
    assert.equal(rejected.cloudReview.verdict, 'REJECT')
    assert.equal(rejected.cloudReview.status, 'rejected')
    assert.equal(rejected.canPromoteToMemfw, false)
    assert.deepEqual(selectVerifiedMemfwEntries(rejected, 'memfw'), [])

    // 3. REVISE -> blocked until revised
    const fRevise = makeFetch(() => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              verdict: 'REVISE',
              confidence: 0.8,
              summary: '补充验证结果',
              issues: ['缺少具体测试数量'],
              suggestedFixes: ['补充 pytest 输出']
            })
          }
        }]
      })
    }))
    const revised = await distillThreadExperience(thread, { pipeline, fetchImpl: fRevise })
    assert.equal(revised.cloudReview.status, 'revise_required')
    assert.equal(revised.canPromoteToMemfw, false)
    assert.deepEqual(selectVerifiedMemfwEntries(revised, 'memfw'), [])

    // 4. Cloud unavailable (503) -> fail-closed pending_review
    const fDown = makeFetch(() => ({ ok: false, status: 503, json: async () => ({}) }))
    const pending = await distillThreadExperience(thread, { pipeline, fetchImpl: fDown })
    assert.equal(pending.cloudReview.status, 'pending_review')
    assert.equal(pending.canPromoteToMemfw, false)
    assert.deepEqual(selectVerifiedMemfwEntries(pending, 'memfw'), [])

    // 5. Missing redactFn directly on runCloudReview fails closed
    const noRedact = await runCloudReview({
      taskKind: 'test',
      draft: { x: 1 },
      evidence: 'raw',
      pipeline,
      fetchImpl: fApprove
    })
    assert.equal(noRedact.ok, false)
    assert.equal(noRedact.status, 'pending_review')
    assert.equal(noRedact.reason, 'redaction_required')
    assert.equal(canAutoPromoteAfterReview(noRedact), false)

    // 6. localOnly never hits cloud
    let cloudHit = false
    const localOnly = await distillThreadExperience(thread, {
      pipeline,
      localOnly: true,
      fetchImpl: async (url) => {
        if (String(url).includes('deepseek.com')) cloudHit = true
        return { ok: true, json: async () => ({ message: { content: localDigestJson } }) }
      }
    })
    assert.equal(cloudHit, false)
    assert.equal(localOnly.cloudReview.status, 'not_required')
    assert.equal(localOnly.cloudReview.reason, 'local_only')
    assert.equal(localOnly.canPromoteToMemfw, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
