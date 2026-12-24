import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { pruneOrphanThreadDirs } from '../worker/orchestrator/chat-store.mjs'
import {
  buildFreehandSystemPrompt,
  classifyBashStep,
  extractSaWorkerSemanticTitle,
  validateDispatcherCommand
} from '../worker/orchestrator/freehand-runtime.mjs'
import { buildHeadlessCommandSpec, CLI_CAPABILITIES } from '../worker/runtime/index.mjs'
import { classifyFailureKind, sanitizeExperienceModel } from '../worker/decision/index.mjs'
import {
  loadRoutingPolicy,
  sanitizeMaxConsecutiveAutoWakeups,
  saveRoutingPolicy
} from '../worker/orchestrator/super-agent.mjs'
import {
  analyzeParallelBatchPlan,
  buildWakeupJobExcerpt,
  compactThreadsForDisk,
  formatCleanWakeupWorkerLabel
} from '../worker/orchestrator/supervisor-chat.mjs'

test('P0-1: zcode auto-prefixes zai/ on bare model IDs and dsh does not invent a headless model', () => {
  assert.match(CLI_CAPABILITIES.zcode.fallbackModels[0], /^zai\/glm-5\./)
  assert.ok(CLI_CAPABILITIES.zcode.fallbackModels.includes('zai/glm-5.4'))
  assert.deepEqual(CLI_CAPABILITIES.dsh.fallbackModels, [])

  const dsh = buildHeadlessCommandSpec(
    { id: 'dsh', orcaAgent: 'dsh' },
    { prompt: 'review', cwd: os.tmpdir(), mode: 'plan', model: 'deepseek-v4-pro' }
  )
  assert.ok(dsh.args.includes('--json'))
  assert.ok(!dsh.args.includes('--model'))
  assert.ok(!dsh.args.includes('deepseek-v4-pro'))

  const bareZcode = buildHeadlessCommandSpec(
    { id: 'glm-53', orcaAgent: 'zcode' },
    { prompt: 'review', cwd: os.tmpdir(), mode: 'plan', effort: 'high', model: 'glm-5.3', zcodeConfigDir: '' }
  )
  const mIdx = bareZcode.args.indexOf('--model')
  assert.ok(mIdx >= 0)
  assert.equal(bareZcode.args[mIdx + 1], 'zai/glm-5.3')

  const explicitZcode = buildHeadlessCommandSpec(
    { id: 'glm-53', orcaAgent: 'zcode' },
    { prompt: 'review', cwd: os.tmpdir(), mode: 'build', model: 'bigmodel/glm-5.3' }
  )
  assert.equal(explicitZcode.args[explicitZcode.args.indexOf('--model') + 1], 'bigmodel/glm-5.3')

  const barePi = buildHeadlessCommandSpec(
    { id: 'step-5', orcaAgent: 'pi' },
    { prompt: 'design', cwd: os.tmpdir(), model: 'step-5' }
  )
  assert.equal(barePi.args[barePi.args.indexOf('--model') + 1], 'stepfun/step-5')

  assert.equal(
    classifyFailureKind('Error: --model must be a provider/model ID.'),
    'infra_error'
  )
})

test('P0-2: analyzeParallelBatchPlan skips worktrees for scratch-only tasks and detects same-scratch-file collisions', () => {
  const scratchA = {
    meta: { isWorker: true },
    pill: { key: 'p1' },
    act: {
      command:
        'sa-worker --agent auto --role implement --mode build "只读核对代码基线，不改仓库，把结论写入 $SA_SCRATCH_DIR/step4-plan.md"'
    }
  }
  const scratchB = {
    meta: { isWorker: true },
    pill: { key: 'p2' },
    act: {
      command:
        'sa-worker --agent auto --role implement --mode build "严格只读不修改仓库，补写验收反例到 $SA_SCRATCH_DIR/step4-plan.md"'
    }
  }
  const planCollision = analyzeParallelBatchPlan([scratchA, scratchB])
  assert.equal(planCollision.repoBuildEntries.length, 0)
  assert.equal(planCollision.scratchOnlyEntries.length, 2)
  assert.equal(planCollision.conflictingFiles.has('step4-plan.md'), true)
  assert.equal(planCollision.conflictingFiles.get('step4-plan.md').length, 2)

  // Distinct scratch files do not collide and still skip git worktree cloning
  const scratchC = {
    meta: { isWorker: true },
    pill: { key: 'p3' },
    act: {
      command:
        'sa-worker --agent auto --role implement --mode build "不改仓库，只写 $SA_SCRATCH_DIR/drill-plan.md"'
    }
  }
  const planDisjoint = analyzeParallelBatchPlan([scratchA, scratchC])
  assert.equal(planDisjoint.repoBuildEntries.length, 0)
  assert.equal(planDisjoint.conflictingFiles.size, 0)

  // Real repo-modifying build workers still get isolated git worktrees
  const repoBuild1 = {
    meta: { isWorker: true },
    pill: { key: 'b1' },
    act: { command: 'sa-worker --agent codex --role implement --mode build "实现账本落库并补充单元测试"' }
  }
  const repoBuild2 = {
    meta: { isWorker: true },
    pill: { key: 'b2' },
    act: { command: 'sa-worker --agent claude --role implement --mode build "重构路由中间件并运行回归测试"' }
  }
  const planRepo = analyzeParallelBatchPlan([repoBuild1, repoBuild2])
  assert.equal(planRepo.repoBuildEntries.length, 2)
  assert.equal(planRepo.conflictingFiles.size, 0)
})

test('P0-3: compactThreadsForDisk slims recalledMemories and traceEvents on settled messages without touching active turns', () => {
  const hugeBody = 'X'.repeat(8000)
  const makeRecalled = (n) =>
    Array.from({ length: n }, (_, i) => ({
      id: `mem_${i}`,
      title: `Memory ${i}`,
      type: 'fact',
      scope: 'repo',
      score: 0.9,
      snippet: `Snippet ${i} `.repeat(30),
      body: hugeBody
    }))

  const threads = [
    {
      id: 'st_test',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          status: 'done',
          recalledMemories: makeRecalled(10),
          delegations: [
            {
              key: 'd1',
              status: 'done',
              logPath: '/tmp/step-1.log',
              output: 'O'.repeat(5000),
              traceEvents: Array.from({ length: 45 }, (_, i) => ({ kind: 'read', detail: `f${i}` }))
            }
          ]
        },
        {
          id: 'm2',
          role: 'assistant',
          status: 'thinking',
          recalledMemories: makeRecalled(8),
          delegations: []
        }
      ]
    }
  ]

  const compacted = compactThreadsForDisk(threads)
  const settledMsg = compacted[0].messages[0]
  assert.equal(settledMsg.recalledMemories.length, 6)
  assert.equal(settledMsg.recalledMemories[0].body, undefined)
  assert.ok(settledMsg.recalledMemories[0].snippet.length <= 140)
  assert.equal(settledMsg.delegations[0].output.length, 1200)
  assert.equal(settledMsg.delegations[0].traceEvents.length, 30)

  // Active turn stays intact
  const activeMsg = compacted[0].messages[1]
  assert.equal(activeMsg.recalledMemories.length, 8)
  assert.equal(activeMsg.recalledMemories[0].body.length, 8000)
})

test('P1-4: validateDispatcherCommand allows multiline sa-worker & scratch pipes and gives clear syntax hint on broken inner quotes', () => {
  const validMultiline = `sa-worker --agent auto --role research --mode plan '第一行任务说明\n任务：核对 scratch 目录与测试结果'`
  assert.equal(validateDispatcherCommand(validMultiline).ok, true)

  const brokenInnerQuote = `sa-worker --agent auto --role research "把 "演练方案\n任务：写入 scratch"`
  const badRes = validateDispatcherCommand(brokenInnerQuote)
  assert.equal(badRes.ok, false)
  assert.equal(badRes.blockedVerb, 'syntax')
  assert.match(badRes.reason, /引号/)

  const closedBeforeNewline = `sa-worker --agent auto --role research "把" "演练方案"\n任务：写入 scratch`
  const closedRes = validateDispatcherCommand(closedBeforeNewline)
  assert.equal(closedRes.ok, false)
  assert.equal(closedRes.blockedVerb, 'syntax')
  assert.match(closedRes.reason, /双引号|--prompt-file/)

  assert.equal(
    validateDispatcherCommand('ls -lat "$SA_SCRATCH_DIR" | head -30').ok,
    true
  )
  assert.equal(
    validateDispatcherCommand('cd /tmp/.conductor/threads/st_1/scratch && wc -l plan.md | tail -n 5').ok,
    true
  )
  assert.equal(validateDispatcherCommand('ls -la /tmp/some-repo | head -10').ok, false)
})

test('P1-5: semantic auto-title, configurable auto-wakeup policy, clean wakeup label and digest excerpt', () => {
  const cmd =
    'sa-worker --agent codex --role architect --effort high "只做一件事：核对第4步逐调用账本方案与代码基线。把结论落盘到 scratch"'
  assert.equal(extractSaWorkerSemanticTitle(cmd), '核对第4步逐调用账本方案与代码基线')
  const classified = classifyBashStep(cmd)
  assert.equal(classified.isWorker, true)
  assert.equal(classified.title, '核对第4步逐调用账本方案与代码基线')
  assert.ok(!classified.title.includes('静默派发 sa-worker'))

  assert.equal(sanitizeMaxConsecutiveAutoWakeups(0), 0)
  assert.equal(sanitizeMaxConsecutiveAutoWakeups(10), 10)
  assert.equal(sanitizeMaxConsecutiveAutoWakeups(99), 50)
  assert.equal(sanitizeMaxConsecutiveAutoWakeups(undefined, 5), 5)

  const tmpPolicy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v80-pol-')), 'policy.json')
  const saved = saveRoutingPolicy({ maxConsecutiveAutoWakeups: 10 }, tmpPolicy)
  assert.equal(saved.maxConsecutiveAutoWakeups, 10)
  assert.equal(loadRoutingPolicy(tmpPolicy).maxConsecutiveAutoWakeups, 10)
  saveRoutingPolicy({ maxConsecutiveAutoWakeups: 0 }, tmpPolicy)
  assert.equal(loadRoutingPolicy(tmpPolicy).maxConsecutiveAutoWakeups, 0)
  fs.rmSync(path.dirname(tmpPolicy), { recursive: true, force: true })

  assert.equal(
    formatCleanWakeupWorkerLabel('Codex', 'codex', 'gpt-6.3-astra·默认'),
    'Codex · gpt-6.3-astra'
  )
  assert.equal(formatCleanWakeupWorkerLabel('Codex', 'codex', 'codex'), 'Codex')

  const excerpt = buildWakeupJobExcerpt({
    output: '[sa-worker] agent=codex (Codex)\n{"type":"turn.started"}\n已完成账本方案合并。\n新增 3 条回归反例测试。\n全部校验通过。'
  })
  assert.match(excerpt, /已完成账本方案合并/)
  assert.ok(!excerpt.includes('[sa-worker]'))
  assert.ok(!excerpt.includes('{"type":'))
})

test('P1-6: sanitizeExperienceModel normalizes provider-prefixed duplicate model IDs and prompt reminds real names', () => {
  assert.equal(sanitizeExperienceModel('minimax/MiniMax-M4'), 'MiniMax-M4')
  assert.equal(sanitizeExperienceModel('MiniMax-M4'), 'MiniMax-M4')
  assert.equal(sanitizeExperienceModel('zai/glm-5.3·默认'), 'glm-5.3')
  assert.equal(sanitizeExperienceModel('stepfun/step-5'), 'step-5')
  assert.equal(sanitizeExperienceModel('doubao/doubao-seed-evolving'), 'doubao-seed-evolving')
  assert.equal(sanitizeExperienceModel('xiaomi/mimo-v2-pro'), 'mimo-v2-pro')

  const sysPrompt = buildFreehandSystemPrompt({
    worktreeName: 'demo',
    worktreePath: os.tmpdir(),
    memoryFile: '/tmp/m.md',
    scratchDir: '/tmp/s'
  })
  assert.match(sysPrompt, /MiniMax-M4/)
  assert.match(sysPrompt, /distinct `--output-file` scratch names/)
})

test('P2-8: pruneOrphanThreadDirs cleans only stale empty orphan dirs while protecting active/recent/non-empty dirs', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v80-orphan-'))
  try {
    const now = Date.now()
    const oldTime = new Date(now - 30 * 60 * 1000)

    const mk = (name, { events = 0, mem = '', scratchFiles = [], makeOld = true } = {}) => {
      const d = path.join(base, name)
      fs.mkdirSync(path.join(d, 'scratch'), { recursive: true })
      fs.writeFileSync(path.join(d, 'memory.md'), mem, 'utf8')
      if (events > 0) {
        const lines = Array.from({ length: events }, (_, i) => JSON.stringify({ seq: i + 1 })).join('\n') + '\n'
        fs.writeFileSync(path.join(d, 'events.jsonl'), lines, 'utf8')
      }
      for (const sf of scratchFiles) {
        fs.writeFileSync(path.join(d, 'scratch', sf), 'data', 'utf8')
      }
      if (makeOld) {
        for (const p of [d, path.join(d, 'memory.md'), path.join(d, 'events.jsonl')]) {
          if (fs.existsSync(p)) fs.utimesSync(p, oldTime, oldTime)
        }
      }
      return d
    }

    const dOrphanClean = mk('st_orphan_old', { events: 3, scratchFiles: ['roster.json', '.sa-meta-1.json'], makeOld: true })
    const dActive = mk('st_active', { events: 1, makeOld: true })
    const dRecent = mk('st_orphan_recent', { events: 2, makeOld: false })
    const dManyEvents = mk('st_orphan_busy', { events: 6, makeOld: true })
    const dHasDoc = mk('st_orphan_doc', { events: 2, scratchFiles: ['plan.md'], makeOld: true })
    const dHasMem = mk('st_orphan_mem', { events: 1, mem: 'Important long-term notes exceeding 32 bytes threshold!', makeOld: true })

    const res = pruneOrphanThreadDirs(new Set(['st_active']), base, { minAgeMs: 10 * 60 * 1000, now })
    assert.equal(res.ok, true)
    assert.deepEqual(res.removed, ['st_orphan_old'])
    assert.equal(fs.existsSync(dOrphanClean), false)
    assert.equal(fs.existsSync(dActive), true)
    assert.equal(fs.existsSync(dRecent), true)
    assert.equal(fs.existsSync(dManyEvents), true)
    assert.equal(fs.existsSync(dHasDoc), true)
    assert.equal(fs.existsSync(dHasMem), true)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
