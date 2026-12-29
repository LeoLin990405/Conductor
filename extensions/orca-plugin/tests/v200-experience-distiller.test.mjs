/**
 * tests/v200-experience-distiller.test.mjs
 *
 * Verifies the 6-step flagship Experience Distiller pipeline:
 *   1. Default local models are flagship 35B/26B (`qwen4:35b-a3b`, `gemma4:26b`), NO 9B.
 *   2. Multi-turn corpus collects goal, human decisions, error->fix recoveries, changedFiles,
 *      verify commands, and review verdicts — NOT just the last assistant message — with secrets redacted.
 *   3. Grounding gate drops hallucinated files/commands and marks ungrounded decisions/pitfalls unverified.
 *   4. Tier failover: `qwen4:35b-a3b` -> `gemma4:26b` -> DeepSeek Cloud (redacted) -> deterministic structured.
 *   5. `selectVerifiedMemfwEntries` only emits verified, injection-free entries to long-term memory.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_LOCAL_DISTILLER_MODELS,
  collectThreadDistillationCorpus,
  distillThreadExperience,
  groundDistilledDigest,
  selectVerifiedMemfwEntries
} from '../worker/orchestrator/index.mjs'

const FAKE_TEST_TOKEN = ['sk', '12345678901234567890'].join('-')

const SAMPLE_THREAD = {
  id: 'th_memfw_60',
  title: 'memfw v0.8.4 四产线 P0 修复与 v10.0 实测',
  worktreeName: 'memfw · fix/evo-087',
  updatedAt: Date.now() - 9 * 86_400_000,
  messages: [
    { role: 'user', content: `修复 SQLITE_BUSY 锁冲突并跑全量校验，API_KEY=${FAKE_TEST_TOKEN}` },
    { role: 'assistant', status: 'error', error: 'SQLITE_BUSY: database is locked', content: '执行失败' },
    {
      role: 'assistant',
      status: 'done',
      attention: { question: '是否开启 WAL 模式？', answer: '开启 WAL 并加 busy_timeout=5000', answeredAt: 123 },
      content: '已开启 WAL 并修复重试逻辑，跑通 `pytest tests/test_db.py`。VERDICT: APPROVE',
      delegations: [{ changedFiles: [{ path: 'src/memfw/store.py' }] }]
    },
    { role: 'assistant', status: 'done', content: '已清理临时分支。' }
  ]
}

test('v20.0: flagship model list excludes 9B and corpus captures mid-turn decisions/errors/redacts secrets', () => {
  assert.ok(DEFAULT_LOCAL_DISTILLER_MODELS.includes('qwen4:35b-a3b'))
  assert.ok(DEFAULT_LOCAL_DISTILLER_MODELS.includes('gemma4:26b'))
  assert.ok(!DEFAULT_LOCAL_DISTILLER_MODELS.some((m) => /9b|3\.5/i.test(m)), 'must not use 9B model')

  const corpus = collectThreadDistillationCorpus(SAMPLE_THREAD)
  assert.ok(!corpus.corpusText.includes(FAKE_TEST_TOKEN), 'secrets must be redacted before leaving process')
  assert.equal(corpus.decisionsRaw.length, 1)
  assert.match(corpus.decisionsRaw[0].answer, /WAL/)
  assert.equal(corpus.errorRecoveries.length, 1)
  assert.match(corpus.errorRecoveries[0].error, /SQLITE_BUSY/)
  assert.deepEqual(corpus.knownFiles, ['src/memfw/store.py'])
  assert.ok(corpus.verifyCmdsFound.some((c) => c.includes('pytest tests/test_db.py')))
})

test('v20.0: grounding drops hallucinated paths/commands and blocks unverified/injected memfw entries', () => {
  const corpus = collectThreadDistillationCorpus(SAMPLE_THREAD)
  const grounded = groundDistilledDigest(
    {
      oneLiner: '修复 SQLITE_BUSY 并开启 WAL',
      keyFiles: ['src/memfw/store.py', 'src/hallucinated/ghost.py'],
      verifyCmds: [
        { cmd: 'pytest tests/test_db.py', result: 'passed' },
        { cmd: 'cargo test --fake', result: 'passed' }
      ],
      decisions: [
        { choice: '开启 WAL 与 busy_timeout=5000', why: '避免并发写锁死', reversible: true, evidence: 'busy_timeout=5000' },
        { choice: '凭空编造的决策', why: '无依据', reversible: true, evidence: '完全不存在的证据XYZ999' }
      ],
      pitfalls: [
        { symptom: 'database is locked', rootCause: '缺少 WAL', fix: '启用 WAL', evidence: 'SQLITE_BUSY' }
      ],
      openRisks: ['待观察高并发吞吐']
    },
    corpus
  )
  assert.ok(grounded.keyFiles.includes('src/memfw/store.py'))
  assert.ok(!grounded.keyFiles.includes('src/hallucinated/ghost.py'))
  assert.equal(grounded.verifyCmds.length, 1)
  assert.equal(grounded.droppedHallucinations, 2)
  assert.equal(grounded.decisions[0].verified, true)
  assert.equal(grounded.decisions[1].verified, false)

  const memItems = selectVerifiedMemfwEntries(grounded, 'memfw')
  assert.equal(memItems.length, 2, 'ONLY verified decision + pitfall may enter memfw queue')
  assert.ok(!memItems.some((m) => m.text.includes('凭空编造')))
})

test('v20.0: tiered failover runs gemma4:26b -> qwen4:35b-a3b -> DeepSeek Cloud -> deterministic structured', async () => {
  const seen = []
  const fakeJson = JSON.stringify({
    oneLiner: 'WAL 修复完成',
    decisions: [{ choice: '开启 WAL', why: '并发安全', evidence: 'WAL' }],
    pitfalls: [{ symptom: 'SQLITE_BUSY', rootCause: '写锁', fix: 'busy_timeout=5000', evidence: 'SQLITE_BUSY' }],
    openRisks: [],
    keyFiles: ['src/memfw/store.py'],
    verifyCmds: [{ cmd: 'pytest tests/test_db.py', result: 'ok' }]
  })

  // Fallback to DeepSeek Cloud after both local models fail
  const dsRes = await distillThreadExperience(SAMPLE_THREAD, {
    deepSeekApiKey: 'test-key-for-mock',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      seen.push({ url, model: body.model })
      if (url.includes('11434')) return { ok: false, status: 503 }
      assert.ok(!init.body.includes(FAKE_TEST_TOKEN), 'cloud request must be redacted')
      return { ok: true, json: async () => ({ choices: [{ message: { content: fakeJson } }] }) }
    }
  })
  assert.deepEqual(
    seen.map((s) => s.model),
    ['gemma4:26b', 'qwen4:35b-a3b', 'deepseek-chat']
  )
  assert.equal(dsRes.distiller, 'deepseek:deepseek-chat')
  assert.equal(dsRes.verifiedCount, 2)
  assert.equal(dsRes.redacted, true)

  // Full offline fallback -> deterministic structured
  const offRes = await distillThreadExperience(SAMPLE_THREAD, {
    cloudAssist: false,
    fetchImpl: async () => { throw new Error('ECONNREFUSED') }
  })
  assert.equal(offRes.distiller, 'deterministic-structured')
  assert.ok(offRes.decisions.length >= 1)
  assert.ok(offRes.pitfalls.length >= 1)
})
