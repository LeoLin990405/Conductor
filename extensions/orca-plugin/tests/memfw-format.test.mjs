import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CANONICAL_MEMFW_FORMAT_VERSION,
  addMemfwMemory,
  buildMemoryProposalBundle,
  commitMemoryProposal,
  formatCanonicalMemfwBody,
  formatCanonicalMemfwTitle,
  inferMemfwEpistemic,
  normalizeMemfwCliType,
  normalizeMemfwPrivacy,
  normalizeMemfwWritePayload
} from '../worker/knowledge/index.mjs'

test('memfw-format: normalizes legacy privacy & type aliases cleanly without silent drops', () => {
  assert.equal(normalizeMemfwPrivacy('personal'), 'local-private')
  assert.equal(normalizeMemfwPrivacy('private'), 'local-private')
  assert.equal(normalizeMemfwPrivacy('local_private'), 'local-private')
  assert.equal(normalizeMemfwPrivacy('local-private'), 'local-private')
  assert.equal(normalizeMemfwPrivacy('shared'), 'shared')
  assert.equal(normalizeMemfwPrivacy('public'), 'public')
  assert.equal(normalizeMemfwPrivacy(''), '')
  assert.equal(normalizeMemfwPrivacy('unknown-level'), '')

  assert.equal(normalizeMemfwCliType('pitfall'), 'feedback')
  assert.equal(normalizeMemfwCliType('lesson'), 'feedback')
  assert.equal(normalizeMemfwCliType('preference'), 'preference')
  assert.equal(normalizeMemfwCliType('fact'), 'reference')
  assert.equal(normalizeMemfwCliType('project-digest'), 'project')
  assert.equal(normalizeMemfwCliType('topic-digest'), 'reference')
  assert.equal(normalizeMemfwCliType('open-question'), 'open-question')

  assert.equal(inferMemfwEpistemic('feedback'), 'experience')
  assert.equal(inferMemfwEpistemic('preference'), 'judgment')
  assert.equal(inferMemfwEpistemic('reference'), 'fact')
  assert.equal(inferMemfwEpistemic('open-question', 'fact'), null)
})

test('memfw-format: canonical title & Markdown body formatting are idempotent', () => {
  assert.equal(formatCanonicalMemfwTitle('  架构  结论 ', { scope: 'Conductor-dev' }), '[Conductor-dev] 架构 结论')
  assert.equal(formatCanonicalMemfwTitle('[Conductor-dev] 已有前缀', { scope: 'Conductor-dev' }), '[Conductor-dev] 已有前缀')

  const once = formatCanonicalMemfwBody({
    body: '禁止在无头 worker 启动时挂载全局空闲 MCP。',
    cue: '当 Claude 子进程出现 10+ 空闲进程时',
    evidence: 'v12.3 --strict-mcp-config 单测通过',
    scope: 'Conductor-dev',
    type: 'pitfall',
    source: 'agent_propose'
  })
  assert.match(once, /^## 结论与事实\n/)
  assert.match(once, /## 适用场景 \(Cue\)/)
  assert.match(once, /## 验证依据 \(Evidence\)/)
  assert.match(once, new RegExp(`- format: ${CANONICAL_MEMFW_FORMAT_VERSION}`))
  assert.match(once, /- type: feedback/)
  assert.match(once, /- scope: Conductor-dev/)
  assert.match(once, /- source: agent_propose/)

  const twice = formatCanonicalMemfwBody({
    body: once,
    cue: 'ignored on second pass',
    type: 'decision'
  })
  assert.equal(twice, once, 'formatCanonicalMemfwBody must be idempotent')

  const norm = normalizeMemfwWritePayload({
    title: '测试标题',
    body: '具体事实内容',
    type: 'pitfall',
    privacy: 'personal',
    evidence: 'npm test pass',
    domain: 'conductor'
  })
  assert.equal(norm.type, 'feedback')
  assert.equal(norm.epistemic, 'experience')
  assert.equal(norm.privacy, 'local-private')
  assert.equal(norm.evidence, 'npm test pass')
})

test('addMemfwMemory passes canonical --privacy local-private, --type, --epistemic, --evidence, and omits --epistemic on open-question', async () => {
  const captured = []
  const res1 = await addMemfwMemory({
    title: '避免 personal 隐私静默丢失',
    body: '旧版 memory-proposal 传入 personal 会被 memfw-briefs 过滤，现统一映射为 local-private。',
    type: 'pitfall',
    privacy: 'personal',
    cue: '在对话确认卡选择仅本机隐私时',
    evidence: 'memfw add --help 实测仅接受 public|shared|local-private',
    scope: 'Conductor-dev',
    source: 'memory_proposal',
    vaultRoot: '/tmp/fake-vault',
    execRunner: async (_bin, args) => {
      captured.push(args)
      return { stdout: 'added abcdef123456' }
    }
  })
  assert.equal(res1.ok, true)
  assert.equal(res1.type, 'feedback')
  assert.equal(res1.privacy, 'local-private')
  const a1 = captured[0]
  assert.equal(a1[a1.indexOf('--type') + 1], 'feedback')
  assert.equal(a1[a1.indexOf('--epistemic') + 1], 'experience')
  assert.equal(a1[a1.indexOf('--privacy') + 1], 'local-private')
  assert.ok(a1.includes('--evidence'))
  assert.match(a1[a1.indexOf('--body') + 1], /format: conductor-memfw-v1/)

  const res2 = await addMemfwMemory({
    title: '待确认的多机并发上限',
    body: '需要验证 8 路并行下 HA500 内存占用是否超过 70%。',
    type: 'open-question',
    epistemic: 'fact',
    vaultRoot: '/tmp/fake-vault',
    execRunner: async (_bin, args) => {
      captured.push(args)
      return { stdout: 'added 112233445566' }
    }
  })
  assert.equal(res2.ok, true)
  const a2 = captured[1]
  assert.equal(a2[a2.indexOf('--type') + 1], 'open-question')
  assert.equal(a2.includes('--epistemic'), false, 'open-question must not pass --epistemic to memfw CLI')
  assert.ok(a2.includes('--question'))
})

test('commitMemoryProposal emits canonical privacy, type, and conductor-memfw-v1 body into bridge.add', async () => {
  const addPayloads = []
  const fakeBridge = {
    recall: async () => ({ ok: true, memories: [] }),
    add: async (payload) => {
      addPayloads.push(payload)
      return { ok: true, id: 'deadbeef1122', title: payload.title, type: payload.type, privacy: payload.privacy }
    }
  }
  const bundle = await buildMemoryProposalBundle({
    rawItems: [
      {
        title: '统一记忆格式约束',
        body: '所有 memfw 写入通道必须共用 conductor-memfw-v1 结构化正文与规范隐私枚举。',
        type: 'pitfall',
        privacy: 'personal',
        cue: '新增任何 memfw 写入入口时',
        evidence: 'memfw-format.test.mjs'
      }
    ],
    source: 'agent_propose',
    vaultRoot: '/tmp/fake-vault',
    bridge: fakeBridge
  })
  assert.equal(bundle.items[0].privacy, 'local-private')

  const commitRes = await commitMemoryProposal({
    proposal: bundle,
    submittedItems: [{ ...bundle.items[0], selected: true }],
    vaultRoot: '/tmp/fake-vault',
    bridge: fakeBridge,
    defaultDomain: 'conductor'
  })
  assert.equal(commitRes.ok, true)
  assert.equal(addPayloads.length, 1)
  assert.equal(addPayloads[0].type, 'feedback')
  assert.equal(addPayloads[0].privacy, 'local-private')
  assert.equal(addPayloads[0].epistemic, 'experience')
  assert.match(addPayloads[0].body, /## 结论与事实/)
  assert.match(addPayloads[0].body, /- format: conductor-memfw-v1/)
  assert.match(addPayloads[0].body, /- scope: conductor/)
})
