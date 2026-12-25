/**
 * tests/v122-multi-agent-subagent.test.mjs — Lane 5: 2-Level Fan-Out (Multi-L1 × Multi-L2 Subagents)
 *
 * Covers:
 *   1. `computeSubagentBudget` across m=1,2,3,4,6,8, effort=low/medium/high/max,
 *      requestedSubagents='auto'|'max'|0|3|4|6, isolated worktree guidance & legacy defaults.
 *   2. `parseFreehandActions`, `buildFreehandSystemPrompt`, `extractPartialReplyStream`,
 *      and `parseSaWorkerMetadata` for `dispatch_batch`, multi-line `dispatch_worker`,
 *      DSML `dispatch_batch`/`subagents`, and batch cap (max 8).
 *   3. `compileStructuredDispatchToBash`, `parseSaWorkerCommandSpec`, and `rewriteSaWorkerCommand`
 *      for safe `--subagents` & `--parallel-count` forwarding with zero shell injection.
 *   4. `bin/sa-worker` `--help`, `--dry-run`, env `SA_MAX_SUBAGENTS` + `SA_PARALLEL_L1_COUNT`,
 *      `[Parallel Subagent Budget: ...]` prompt injection, and subagent-capable routing preference.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { computeSubagentBudget } from '../worker/runtime/index.mjs'
import {
  buildFreehandSystemPrompt,
  compileStructuredDispatchToBash,
  extractPartialReplyStream,
  parseFreehandActions,
  parseSaWorkerCommandSpec,
  parseSaWorkerMetadata,
  rewriteSaWorkerCommand,
  validateDispatcherCommand
} from '../worker/orchestrator/freehand-runtime.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_WORKER_BIN = path.resolve(__dirname, '..', 'bin', 'sa-worker')

function makeTmpDir(prefix = 'sa-v122-fanout-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 })
  fs.chmodSync(filePath, 0o755)
}

test('computeSubagentBudget preserves legacy defaults and unlocks true 2-level L1×L2 fan-out', () => {
  // Legacy assertions (must stay 100% compatible with tests/async-jobs-worktree.test.mjs)
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'high' }).maxSubagents, 3)
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'medium' }).maxSubagents, 2)
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'low' }).maxSubagents, 0)
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'low' }).note, '')
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'high', scopeSize: 'small' }).maxSubagents, 0)

  // Effort='max' boosts auto budget for m=1 and m=2
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'max' }).maxSubagents, 4)
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'max' }).maxSubagents, 3)

  // m=3, 4, 6 under 'auto' no longer starve to 1 — each L1 still gets >= 2 sub-agents
  for (const m of [3, 4, 6]) {
    const b = computeSubagentBudget({ parallelL1Count: m, effort: 'high', isolated: true })
    assert.ok(b.maxSubagents >= 2, `m=${m} should grant >= 2 subagents, got ${b.maxSubagents}`)
    assert.equal(b.parallelL1Count, m)
    assert.equal(b.effectiveTotalCeiling, m * b.maxSubagents)
    assert.equal(b.isolated, true)
    assert.match(b.note, /^\[Parallel Subagent Budget:/)
    assert.match(b.note, /isolated git worktree/i)
    assert.match(b.note, /disjoint/i)
  }

  // m > 6 falls back gracefully to 1 under auto
  assert.equal(computeSubagentBudget({ parallelL1Count: 8, effort: 'high' }).maxSubagents, 1)

  // requestedSubagents = 'max'
  assert.equal(computeSubagentBudget({ parallelL1Count: 3, effort: 'high', requestedSubagents: 'max' }).maxSubagents, 6)
  assert.equal(computeSubagentBudget({ parallelL1Count: 4, effort: 'medium', requestedSubagents: 'max' }).maxSubagents, 4)
  assert.equal(computeSubagentBudget({ parallelL1Count: 6, effort: 'high', requestedSubagents: 'max' }).maxSubagents, 3)
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'low', requestedSubagents: 'max' }).maxSubagents, 0)

  // Explicit numeric requestedSubagents (0, 3, 4, 6)
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'high', requestedSubagents: 0 }).maxSubagents, 0)
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'high', requestedSubagents: 0 }).note, '')
  const b3x3 = computeSubagentBudget({ parallelL1Count: 3, effort: 'medium', requestedSubagents: 3 })
  assert.equal(b3x3.maxSubagents, 3)
  assert.equal(b3x3.effectiveTotalCeiling, 9)
  const b4x4 = computeSubagentBudget({ parallelL1Count: 4, effort: 'high', requestedSubagents: 4 })
  assert.equal(b4x4.maxSubagents, 4)
  assert.equal(b4x4.effectiveTotalCeiling, 16)
  // Capped by maxTotalFanOut / m when requesting 6 across 4 L1s (floor(18/4) = 4)
  assert.equal(computeSubagentBudget({ parallelL1Count: 4, effort: 'high', requestedSubagents: 6 }).maxSubagents, 4)
  // Explicit numeric works even when effort='low'
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'low', requestedSubagents: 2 }).maxSubagents, 2)
})

test('parseFreehandActions expands dispatch_batch, multi-line dispatch_worker, DSML, and enforces 8-worker cap', () => {
  // 1. First-class dispatch_batch with per-worker & inherited fields
  const batchPayload = JSON.stringify({
    action: 'dispatch_batch',
    effort: 'high',
    mode: 'build',
    workers: [
      { role: 'implement', label: '重构后端', brief: '实现 runtime 预算模块', subagents: 3, outputFile: 'backend.md' },
      { role: 'implement', label: '更新协议', brief: '扩展 dispatch_batch 解析', subagents: 'max', outputFile: 'protocol.md' },
      { role: 'research', label: '核查测试', brief: '只读梳理现有测试', mode: 'plan', subagents: 'auto' }
    ]
  })
  const expanded = parseFreehandActions(batchPayload)
  assert.equal(expanded.length, 3)
  assert.equal(expanded[0].action, 'dispatch_worker')
  assert.equal(expanded[0].role, 'implement')
  assert.equal(expanded[0].effort, 'high')
  assert.equal(expanded[0].mode, 'build')
  assert.equal(expanded[0].subagents, 3)
  assert.equal(expanded[0]._batchSize, 3)
  assert.equal(expanded[0]._batchIndex, 0)

  assert.equal(expanded[1].subagents, 'max')
  assert.equal(expanded[1]._batchSize, 3)
  assert.equal(expanded[1]._batchIndex, 1)

  assert.equal(expanded[2].mode, 'plan')
  assert.equal(expanded[2].subagents, 'auto')
  assert.equal(expanded[2]._batchSize, 3)
  assert.equal(expanded[2]._batchIndex, 2)

  // 2. Oversized batch (9 or 10 workers) is strictly rejected instead of silently truncated to 8
  const oversized = JSON.stringify({
    action: 'dispatch_worker',
    workers: Array.from({ length: 10 }, (_, i) => ({
      role: 'research',
      label: `切片 ${i + 1}`,
      brief: `分析模块 ${i + 1}`,
      subagents: i % 3
    }))
  })
  const rejectedOversized = parseFreehandActions(oversized)
  assert.equal(rejectedOversized.length, 0, 'oversized nested workers batch must emit 0 actions')
  assert.ok(rejectedOversized.batchErrors.length > 0, 'oversized batch must report batchErrors')
  assert.match(rejectedOversized.batchErrors.join('\n'), /10.*exceeds maximum of 8/i)

  // 3. Multi-line NDJSON dispatch_worker gets _batchSize & _batchIndex automatically
  const ndjson = [
    JSON.stringify({ action: 'dispatch_worker', role: 'research', label: 'A', brief: 'slice A', subagents: 2 }),
    JSON.stringify({ action: 'dispatch_worker', role: 'research', label: 'B', brief: 'slice B', subagents: 3 })
  ].join('\n')
  const multi = parseFreehandActions(ndjson)
  assert.equal(multi.length, 2)
  assert.equal(multi[0]._batchSize, 2)
  assert.equal(multi[0]._batchIndex, 0)
  assert.equal(multi[0].subagents, 2)
  assert.equal(multi[1]._batchSize, 2)
  assert.equal(multi[1]._batchIndex, 1)
  assert.equal(multi[1].subagents, 3)

  // 4. DSML dispatch_worker with subagents & DSML dispatch_batch
  const dsmlBatch = `<｜DSML｜invoke name="dispatch_batch">
<｜DSML｜parameter name="workers">[{"role":"research","label":"扫描 A","brief":"检查目录 A","subagents":2},{"role":"research","label":"扫描 B","brief":"检查目录 B","subagents":"max"}]</｜DSML｜parameter>
</｜DSML｜invoke>`
  const dsmlParsed = parseFreehandActions(dsmlBatch)
  assert.equal(dsmlParsed.length, 2)
  assert.equal(dsmlParsed[0].subagents, 2)
  assert.equal(dsmlParsed[0]._batchSize, 2)
  assert.equal(dsmlParsed[1].subagents, 'max')
  assert.equal(dsmlParsed[1]._batchIndex, 1)

  // 5. extractPartialReplyStream handles dispatch_batch cleanly as planning_bash
  const partialBatch = extractPartialReplyStream('{"action":"dispatch_batch","workers":[{"role":"implement","label":"并行切片1","brief":"正在生成')
  assert.equal(partialBatch.phase, 'planning_bash')
  assert.equal(partialBatch.content, '并行切片1')

  // 6. buildFreehandSystemPrompt documents dispatch_batch + subagents while staying concise & keeping single JSON object
  const sysPrompt = buildFreehandSystemPrompt({
    worktreeName: 'Conductor',
    worktreePath: '/tmp/conductor',
    memoryFile: '/tmp/t1/memory.md',
    scratchDir: '/tmp/t1/scratch'
  })
  assert.match(sysPrompt, /single JSON object/)
  assert.match(sysPrompt, /"action":"dispatch_batch"/)
  assert.match(sysPrompt, /"subagents":"auto"/)
  assert.ok(sysPrompt.split(/\s+/).filter(Boolean).length <= 260)

  // 7. parseSaWorkerMetadata parses subagents=<N> when present in [sa-worker] header
  const metaWithSub = parseSaWorkerMetadata(
    '[sa-worker] agent=claude (Claude, vendor=anthropic, mode=build, effort=high, subagents=3, idle=300s, max=1800s)'
  )
  assert.equal(metaWithSub.agentId, 'claude')
  assert.equal(metaWithSub.maxSubagents, 3)
})

test('compileStructuredDispatchToBash forwards --subagents and --parallel-count safely with zero injection', () => {
  const scratchDir = makeTmpDir('sa-v122-compile-')
  try {
    const compiled = compileStructuredDispatchToBash(
      {
        action: 'dispatch_worker',
        role: 'implement',
        label: '并行开发 A',
        brief: '实现模块 A',
        mode: 'build',
        effort: 'high',
        agent: 'auto',
        subagents: 3,
        _batchSize: 4,
        outputFile: 'lane-a.md'
      },
      { scratchDir }
    )
    assert.equal(compiled.ok, true)
    assert.match(compiled.command, /--subagents 3\b/)
    assert.match(compiled.command, /--parallel-count 4\b/)
    assert.equal(compiled.structuredSpec.subagents, '3')
    assert.equal(compiled.structuredSpec.parallelCount, 4)

    // Policy check + parseSaWorkerCommandSpec + rewriteSaWorkerCommand all stay clean
    assert.equal(validateDispatcherCommand(compiled.command, { scratchDir }).ok, true)
    const spec = parseSaWorkerCommandSpec(compiled.command)
    assert.equal(spec.subagents, '3')
    assert.equal(spec.parallelCount, 4)
    assert.equal(spec.briefPreview, '实现模块 A')
    const rewritten = rewriteSaWorkerCommand(compiled.command, { agentId: 'claude' })
    assert.match(rewritten, /--subagents 3\b/)
    assert.match(rewritten, /--parallel-count 4\b/)
    assert.match(rewritten, /--agent claude\b/)

    // Single worker (_batchSize absent or 1) omits --parallel-count
    const single = compileStructuredDispatchToBash(
      {
        action: 'dispatch_worker',
        role: 'research',
        brief: '单任务调研',
        subagents: 'max'
      },
      { scratchDir }
    )
    assert.equal(single.ok, true)
    assert.match(single.command, /--subagents max\b/)
    assert.doesNotMatch(single.command, /--parallel-count/)

    // Injection attempt in subagents is rejected
    const hostile = compileStructuredDispatchToBash(
      {
        action: 'dispatch_worker',
        role: 'research',
        brief: 'hello',
        subagents: '2; touch /tmp/pwn'
      },
      { scratchDir }
    )
    assert.equal(hostile.ok, false)
    assert.match(hostile.error, /Invalid dispatch_worker subagents/i)
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
})

test('bin/sa-worker --help, --dry-run, and E2E stub inject subagent budget, export SA_MAX_SUBAGENTS, and prefer subagent-capable CLIs', async () => {
  const tmpDir = makeTmpDir('sa-v122-saworker-')
  const fakeHome = path.join(tmpDir, 'home')
  const fakeBin = path.join(tmpDir, 'bin')
  const repoDir = path.join(tmpDir, 'repo')
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'policy.json')
  const cooldownFile = path.join(tmpDir, 'cooldowns.json')
  const promptDump = path.join(tmpDir, 'captured-prompt.txt')
  const envDump = path.join(tmpDir, 'captured-env.json')

  try {
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(fakeBin, { recursive: true })
    fs.mkdirSync(repoDir, { recursive: true })

    // 1. --help documents --subagents and --parallel-count
    const helpRes = await execFileAsync(process.execPath, [SA_WORKER_BIN, '--help'], {
      env: { ...process.env, HOME: fakeHome }
    })
    assert.match(helpRes.stdout, /--subagents/)
    assert.match(helpRes.stdout, /--parallel-count/)

    // Roster has higher-scored non-subagent GLM mock (95, supportsSubagents: false) and slightly lower-scored subagent-capable Claude (88)
    const roster = [
      { id: 'glm-53', label: 'GLM-5.3', vendor: 'zhipu', kind: 'native', orcaAgent: 'zcode', model: null, available: true, depleted: false, remainingPct: 95, supportsSubagents: false, roles: ['implement', 'review', 'research'], score: 95 },
      { id: 'claude', label: 'Claude', vendor: 'anthropic', kind: 'native', orcaAgent: 'claude', model: null, available: true, depleted: false, remainingPct: 88, roles: ['implement', 'review', 'research'], score: 88 }
    ]
    fs.writeFileSync(rosterFile, JSON.stringify(roster, null, 2), 'utf8')
    fs.writeFileSync(
      policyFile,
      JSON.stringify({ quotaHardStopPct: 95, disabledVendors: [], rolePreferences: { implement: ['glm-53', 'claude'] } }, null, 2),
      'utf8'
    )

    // Stub claude CLI: captures prompt from stdin + SA_MAX_SUBAGENTS env var
    writeExecutable(
      path.join(fakeBin, 'claude'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const stdinPrompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(promptDump)}, stdinPrompt, 'utf8');
fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({ SA_MAX_SUBAGENTS: process.env.SA_MAX_SUBAGENTS || null }), 'utf8');
console.log(JSON.stringify({ type: 'result', result: 'Done with parallel subagents.\\nVERDICT: APPROVE' }));
`
    )

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      SA_ROSTER_JSON: rosterFile,
      SA_ROUTING_POLICY: policyFile,
      SA_VENDOR_COOLDOWN_PATH: cooldownFile,
      SA_ISOLATED_WORKTREE: '1'
    }

    // 2. --dry-run with --agent auto, --parallel-count 4, --effort high -> budget >= 2, prefers subagent-capable claude
    const dryRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--dry-run',
        '--agent', 'auto',
        '--role', 'implement',
        '--effort', 'high',
        '--parallel-count', '4',
        '--subagents', 'auto',
        '--cwd', repoDir,
        'refactor multi-file modules'
      ],
      { env: baseEnv, cwd: repoDir }
    )
    const dryJson = JSON.parse(dryRes.stdout)
    assert.equal(dryJson.dryRun, true)
    assert.equal(dryJson.agent, 'claude', 'should prefer subagent-capable CLI when budget >= 2 and --agent auto')
    assert.equal(dryJson.parallelL1Count, 4)
    assert.equal(dryJson.subagentBudget.maxSubagents, 3)
    assert.equal(dryJson.subagentBudget.effectiveTotalCeiling, 12)
    assert.equal(dryJson.env.SA_MAX_SUBAGENTS, '3')
    assert.match(dryJson.prompt, /\[Parallel Subagent Budget: up to 3 parallel internal subagent\(s\)/)
    assert.match(dryJson.prompt, /isolated git worktree/i)
    assert.match(dryRes.stderr, /\[sa-worker\] agent=claude \(.*subagents=3/)

    // 3. Respects --exclude-vendor anthropic cleanly (falls back to glm-53 without breaking)
    const excludedRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--dry-run',
        '--agent', 'auto',
        '--role', 'implement',
        '--effort', 'high',
        '--exclude-vendor', 'anthropic',
        '--subagents', '3',
        '--cwd', repoDir,
        'work without anthropic'
      ],
      { env: baseEnv, cwd: repoDir }
    )
    const excludedJson = JSON.parse(excludedRes.stdout)
    assert.equal(excludedJson.agent, 'glm-53')
    assert.equal(excludedJson.subagentBudget.maxSubagents, 3)

    // 4. --subagents 0 disables budget injection & SA_MAX_SUBAGENTS
    const zeroRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--dry-run',
        '--agent', 'auto',
        '--role', 'implement',
        '--effort', 'high',
        '--subagents', '0',
        '--cwd', repoDir,
        'single-threaded fix'
      ],
      { env: baseEnv, cwd: repoDir }
    )
    const zeroJson = JSON.parse(zeroRes.stdout)
    assert.equal(zeroJson.agent, 'glm-53', 'when subagents=0, normal score ranking picks glm-53')
    assert.equal(zeroJson.subagentBudget.maxSubagents, 0)
    assert.equal(zeroJson.env.SA_MAX_SUBAGENTS, undefined)
    assert.doesNotMatch(zeroJson.prompt, /\[Parallel Subagent Budget:/)
    assert.doesNotMatch(zeroRes.stderr, /subagents=/)

    // 5. Full E2E run via stub claude verifying SA_MAX_SUBAGENTS env export, SA_PARALLEL_L1_COUNT fallback, and review verdict preservation
    const e2eRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--agent', 'auto',
        '--role', 'review',
        '--effort', 'high',
        '--subagents', '4',
        '--cwd', repoDir,
        'audit all slices in parallel'
      ],
      {
        env: { ...baseEnv, SA_PARALLEL_L1_COUNT: '3' },
        cwd: repoDir
      }
    )
    assert.match(e2eRes.stdout, /VERDICT: APPROVE/)
    assert.match(e2eRes.stderr, /\[sa-worker\] agent=claude \(.*subagents=4/)
    const capturedPrompt = fs.readFileSync(promptDump, 'utf8')
    const capturedEnv = JSON.parse(fs.readFileSync(envDump, 'utf8'))
    assert.equal(capturedEnv.SA_MAX_SUBAGENTS, '4')
    assert.match(capturedPrompt, /\[Parallel Subagent Budget: up to 4 parallel internal subagent\(s\)/)
    assert.match(capturedPrompt, /3 L1 × 4 L2 = 12/)
    assert.match(capturedPrompt, /VERDICT: APPROVE/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P2-2: computeSubagentBudget strictly enforces M * maxSubagents <= maxTotalFanOut and explicit-zero caps across all modes & efforts', () => {
  // Explicit zero caps MUST NOT fall back to defaults (6 / 18)
  for (const mode of ['auto', 'max', 3, 6]) {
    const zPer = computeSubagentBudget({ parallelL1Count: 1, effort: 'high', requestedSubagents: mode, maxPerAgent: 0 })
    assert.equal(zPer.maxSubagents, 0, `maxPerAgent=0 must yield 0 for mode=${mode}`)
    assert.equal(zPer.effectiveTotalCeiling, 0)
    assert.equal(zPer.note, '')

    const zTot = computeSubagentBudget({ parallelL1Count: 1, effort: 'high', requestedSubagents: mode, maxTotalFanOut: 0 })
    assert.equal(zTot.maxSubagents, 0, `maxTotalFanOut=0 must yield 0 for mode=${mode}`)
    assert.equal(zTot.effectiveTotalCeiling, 0)
    assert.equal(zTot.note, '')
  }

  // Tight cap maxTotalFanOut=1
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'high', requestedSubagents: 'auto', maxTotalFanOut: 1 }).maxSubagents, 1)
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'high', requestedSubagents: 'max', maxTotalFanOut: 1 }).maxSubagents, 1)
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'high', requestedSubagents: 'max', maxTotalFanOut: 1 }).maxSubagents, 0)

  // Key spot checks from spec
  const m16Max = computeSubagentBudget({ parallelL1Count: 16, effort: 'high', requestedSubagents: 'max' })
  assert.equal(m16Max.maxSubagents, 1)
  assert.equal(m16Max.effectiveTotalCeiling, 16)
  assert.ok(m16Max.effectiveTotalCeiling <= 18)

  const m4AutoHigh = computeSubagentBudget({ parallelL1Count: 4, effort: 'high', requestedSubagents: 'auto' })
  assert.equal(m4AutoHigh.maxSubagents, 3)
  assert.equal(m4AutoHigh.effectiveTotalCeiling, 12)

  const m3Max = computeSubagentBudget({ parallelL1Count: 3, effort: 'high', requestedSubagents: 'max' })
  assert.equal(m3Max.maxSubagents, 6)
  assert.equal(m3Max.effectiveTotalCeiling, 18)

  // Exhaustive mathematical invariant sweep across M=1..16, all efforts, modes & caps
  const efforts = ['low', 'medium', 'high', 'max']
  const modes = ['auto', 'max', 0, 1, 2, 4, 6, 12]
  const capPairs = [
    [6, 18],
    [0, 18],
    [6, 0],
    [6, 1],
    [3, 10],
    [4, 7]
  ]
  for (const [perCap, totalCap] of capPairs) {
    for (let m = 1; m <= 16; m += 1) {
      for (const effort of efforts) {
        for (const requestedSubagents of modes) {
          const res = computeSubagentBudget({
            parallelL1Count: m,
            effort,
            requestedSubagents,
            maxPerAgent: perCap,
            maxTotalFanOut: totalCap
          })
          assert.ok(res.maxSubagents >= 0, `negative budget for m=${m}`)
          assert.ok(res.maxSubagents <= perCap, `exceeded maxPerAgent=${perCap} for m=${m}, effort=${effort}, mode=${requestedSubagents}`)
          assert.equal(res.effectiveTotalCeiling, m * res.maxSubagents)
          assert.ok(
            m * res.maxSubagents <= totalCap,
            `invariant M*N <= totalCap violated: ${m}*${res.maxSubagents} > ${totalCap} (effort=${effort}, mode=${requestedSubagents})`
          )
        }
      }
    }
  }
})

test('P2-3: multi-batch response computes authoritative total worker count (4) and bin/sa-worker takes max(CLI, SA_PARALLEL_L1_COUNT)', async () => {
  // 1. Two dispatch_batch objects (2 workers each) -> all 4 stamped with _batchSize=4 and compiled with --parallel-count 4
  const twoBatches = [
    JSON.stringify({
      action: 'dispatch_batch',
      effort: 'high',
      workers: [
        { role: 'research', label: 'A1', brief: 'inspect slice A1', subagents: 'auto' },
        { role: 'research', label: 'A2', brief: 'inspect slice A2', subagents: 'auto' }
      ]
    }),
    JSON.stringify({
      action: 'dispatch_batch',
      effort: 'high',
      workers: [
        { role: 'research', label: 'B1', brief: 'inspect slice B1', subagents: 'auto' },
        { role: 'research', label: 'B2', brief: 'inspect slice B2', subagents: 'auto' }
      ]
    })
  ].join('\n')

  const parsed = parseFreehandActions(twoBatches)
  assert.equal(parsed.length, 4)
  assert.equal(parsed.structuredErrors.length, 0)
  for (let i = 0; i < 4; i += 1) {
    assert.equal(parsed[i]._batchSize, 4, `worker[${i}] must have _batchSize=4 across both batches`)
    assert.equal(parsed[i]._batchIndex, i, `worker[${i}] must have global _batchIndex=${i}`)
    const compiled = compileStructuredDispatchToBash(parsed[i])
    assert.equal(compiled.ok, true)
    assert.match(compiled.command, /--parallel-count 4\b/)
    assert.equal(compiled.structuredSpec.parallelCount, 4)
  }

  // 2. bin/sa-worker --parallel-count 2 with SA_PARALLEL_L1_COUNT=4 enforces parallelL1Count=4
  const tmpDir = makeTmpDir('sa-v122-p23-')
  const fakeHome = path.join(tmpDir, 'home')
  const repoDir = path.join(tmpDir, 'repo')
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'policy.json')
  const cooldownFile = path.join(tmpDir, 'cooldowns.json')
  try {
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(repoDir, { recursive: true })
    fs.writeFileSync(
      rosterFile,
      JSON.stringify([
        { id: 'claude', label: 'Claude', vendor: 'anthropic', kind: 'native', orcaAgent: 'claude', model: null, available: true, depleted: false, remainingPct: 90, roles: ['implement', 'research'], score: 90 }
      ]),
      'utf8'
    )
    fs.writeFileSync(policyFile, JSON.stringify({ quotaHardStopPct: 95, disabledVendors: [] }), 'utf8')

    const dryRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--dry-run',
        '--agent', 'auto',
        '--role', 'research',
        '--effort', 'high',
        '--parallel-count', '2',
        '--subagents', 'max',
        '--cwd', repoDir,
        'verify max(cli, env) parallel count'
      ],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          SA_ROSTER_JSON: rosterFile,
          SA_ROUTING_POLICY: policyFile,
          SA_VENDOR_COOLDOWN_PATH: cooldownFile,
          SA_PARALLEL_L1_COUNT: '4'
        },
        cwd: repoDir
      }
    )
    const dryJson = JSON.parse(dryRes.stdout)
    assert.equal(dryJson.parallelL1Count, 4, 'SA_PARALLEL_L1_COUNT=4 must override lower --parallel-count 2')
    assert.equal(dryJson.subagentBudget.maxSubagents, 4, 'floor(18 / 4) = 4 under max mode')
    assert.equal(dryJson.subagentBudget.effectiveTotalCeiling, 16)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P2-4: strict dispatch_batch & subagents validation rejects oversized, malformed, and invalid subagents in parser, compiler, turn-executor, and bin/sa-worker CLI', async () => {
  // 1. Oversized dispatch_batch (9 workers) -> rejected with clear error, 0 actions
  const nineWorkers = JSON.stringify({
    action: 'dispatch_batch',
    workers: Array.from({ length: 9 }, (_, i) => ({
      role: 'research',
      label: `W${i + 1}`,
      brief: `task ${i + 1}`
    }))
  })
  const overParsed = parseFreehandActions(nineWorkers)
  assert.equal(overParsed.length, 0)
  assert.ok(overParsed.batchErrors.length > 0)
  assert.ok(overParsed.structuredErrors.length > 0)
  assert.match(overParsed.batchErrors.join('\n'), /9.*exceeds maximum of 8/i)

  // 2. Mixed valid + malformed dispatch_batch -> rejected with indexed diagnostics, 0 actions
  const mixedBatch = JSON.stringify({
    action: 'dispatch_batch',
    workers: [
      { role: 'research', label: 'Valid', brief: 'valid brief' },
      'not-an-object',
      { role: 'implement', label: 'No brief' }
    ]
  })
  const mixedParsed = parseFreehandActions(mixedBatch)
  assert.equal(mixedParsed.length, 0)
  assert.equal(mixedParsed.batchErrors.length, 2)
  assert.match(mixedParsed.batchErrors[0], /workers\[1\]/i)
  assert.match(mixedParsed.batchErrors[1], /workers\[2\].*brief/i)

  // 3. Invalid subagents values rejected in parser AND compiler (while omitted/null still default cleanly)
  for (const badVal of ['unlimited', '-1', '99', -1, 99, 'NaN', {}]) {
    const singleRaw = JSON.stringify({
      action: 'dispatch_worker',
      role: 'research',
      brief: 'check bad subagents',
      subagents: badVal
    })
    const singleParsed = parseFreehandActions(singleRaw)
    assert.equal(singleParsed.length, 0, `single dispatch_worker with subagents=${JSON.stringify(badVal)} must be rejected`)
    assert.ok(singleParsed.structuredErrors.length > 0)
    assert.match(singleParsed.structuredErrors[0], /invalid subagents/i)

    const batchRaw = JSON.stringify({
      action: 'dispatch_batch',
      workers: [
        { role: 'research', brief: 'good worker', subagents: 2 },
        { role: 'research', brief: 'bad worker', subagents: badVal }
      ]
    })
    const batchParsed = parseFreehandActions(batchRaw)
    assert.equal(batchParsed.length, 0, `dispatch_batch with subagents=${JSON.stringify(badVal)} must reject whole batch`)
    assert.match(batchParsed.batchErrors.join('\n'), /workers\[1\].*invalid subagents/i)

    const compiled = compileStructuredDispatchToBash({
      action: 'dispatch_worker',
      role: 'research',
      brief: 'check compiler',
      subagents: badVal
    })
    assert.equal(compiled.ok, false, `compiler must reject subagents=${JSON.stringify(badVal)}`)
    assert.match(compiled.error, /Invalid dispatch_worker subagents/i)
  }
  // Explicit NaN directly in compiler
  const nanCompiled = compileStructuredDispatchToBash({
    action: 'dispatch_worker',
    role: 'research',
    brief: 'check NaN',
    subagents: Number.NaN
  })
  assert.equal(nanCompiled.ok, false)

  // Omitted subagents remains valid (defaults to auto downstream)
  const omittedSubParsed = parseFreehandActions(
    JSON.stringify({ action: 'dispatch_worker', role: 'research', brief: 'ok' })
  )
  assert.equal(omittedSubParsed.length, 1)
  assert.equal(omittedSubParsed.structuredErrors.length, 0)
  assert.equal(omittedSubParsed[0].subagents, undefined)

  // Explicit subagents: null is REJECTED (distinguished from omitted)
  const nullSubParsed = parseFreehandActions(
    JSON.stringify({ action: 'dispatch_worker', role: 'research', brief: 'ok', subagents: null })
  )
  assert.equal(nullSubParsed.length, 0)
  assert.ok(nullSubParsed.structuredErrors.length > 0)
  assert.match(nullSubParsed.structuredErrors[0], /invalid subagents/i)
  const nullSubCompiled = compileStructuredDispatchToBash({
    action: 'dispatch_worker',
    role: 'research',
    brief: 'ok',
    subagents: null
  })
  assert.equal(nullSubCompiled.ok, false)
  assert.match(nullSubCompiled.error, /Invalid dispatch_worker subagents/i)

  // 4. bin/sa-worker CLI rejects invalid --subagents with exit code 2 + stderr diagnostic
  const tmpDir = makeTmpDir('sa-v122-p24-')
  const fakeHome = path.join(tmpDir, 'home')
  const repoDir = path.join(tmpDir, 'repo')
  try {
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(repoDir, { recursive: true })

    for (const badCliArg of ['unlimited', '-1', '99', 'NaN', '']) {
      await assert.rejects(
        () =>
          execFileAsync(
            process.execPath,
            [SA_WORKER_BIN, '--dry-run', '--subagents', badCliArg, '--cwd', repoDir, 'test prompt'],
            { env: { ...process.env, HOME: fakeHome }, cwd: repoDir }
          ),
        (err) => {
          assert.equal(err.code, 2, `expected exit code 2 for --subagents ${JSON.stringify(badCliArg)}, got ${err.code}`)
          assert.match(String(err.stderr || ''), /invalid --subagents/i)
          return true
        }
      )
    }

    // 5. turn-executor E2E: oversized & malformed batches enter [DISPATCH_ERROR] recovery with 0 partial dispatches,
    //    and two 2-worker batches in the corrected step compile ALL 4 workers with --parallel-count 4!
    const dispatchedCommands = []
    const seenBrainMessages = []
    let brainTurn = 0
    const mgr = createSupervisorChatManager({
      storePath: path.join(tmpDir, 'threads.json'),
      threadsBaseDir: path.join(tmpDir, 'threads'),
      experiencePath: path.join(tmpDir, 'exp.jsonl'),
      playbookPath: path.join(tmpDir, 'playbook.json'),
      datasetPath: path.join(tmpDir, 'dataset.jsonl'),
      memfwRecaller: null,
      asyncWorkers: false,
      getFocusedWorkspace: () => ({ workspaceId: 'wt-1', path: repoDir, project: 'Demo', displayName: 'Demo · main' }),
      superAgent: {
        getSnapshot: () => ({
          roster: [
            { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 90, roles: ['implement', 'research'] }
          ],
          worktrees: [{ id: 'wt-1', displayName: 'Demo · main', branch: 'main', path: repoDir }],
          projects: [],
          policy: {},
          circuitBreaker: { tripped: false }
        })
      },
      diffStatReader: async () => '',
      bashRunner: async ({ command }) => {
        dispatchedCommands.push(command)
        return { ok: true, exitCode: 0, output: 'worker ok', elapsedMs: 50 }
      },
      fetchImpl: async (_url, init) => {
        brainTurn += 1
        const body = JSON.parse(init.body)
        seenBrainMessages.push(body.messages)
        if (brainTurn === 1) {
          // Step 1: oversized 9-worker batch -> must be rejected with 0 partial dispatches
          return { ok: true, json: async () => ({ choices: [{ message: { content: nineWorkers } }] }) }
        }
        if (brainTurn === 2) {
          // Step 2: mixed valid + malformed batch -> must be rejected with indexed diagnostics & 0 partial dispatches
          return { ok: true, json: async () => ({ choices: [{ message: { content: mixedBatch } }] }) }
        }
        if (brainTurn === 3) {
          // Step 3: corrected two 2-worker batches -> all 4 workers must compile with --parallel-count 4
          const twoValid = [
            JSON.stringify({
              action: 'dispatch_batch',
              workers: [
                { role: 'research', label: 'P1', brief: 'part 1' },
                { role: 'research', label: 'P2', brief: 'part 2' }
              ]
            }),
            JSON.stringify({
              action: 'dispatch_batch',
              workers: [
                { role: 'research', label: 'P3', brief: 'part 3' },
                { role: 'research', label: 'P4', brief: 'part 4' }
              ]
            })
          ].join('\n')
          return { ok: true, json: async () => ({ choices: [{ message: { content: twoValid } }] }) }
        }
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '全部 4 个切片完成。' }) } }] })
        }
      }
    })

    const sent = await mgr.sendMessage({ text: '验证批量调度防呆' })
    for (let i = 0; i < 100; i += 1) {
      if (!mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) break
      await new Promise((r) => setTimeout(r, 15))
    }
    mgr.stop()

    // Brain call 2 must have received [DISPATCH_ERROR] for the 9-worker oversized batch
    const errMsgAfterStep1 = seenBrainMessages[1].find((m) => String(m.content).includes('[DISPATCH_ERROR]'))
    assert.ok(errMsgAfterStep1, 'step 1 oversized batch must feed [DISPATCH_ERROR] back to Brain')
    assert.match(errMsgAfterStep1.content, /9.*exceeds maximum of 8/i)

    // Brain call 3 must have received [DISPATCH_ERROR] with indexed workers[1] / workers[2] diagnostics
    const errMsgAfterStep2 = [...seenBrainMessages[2]].reverse().find((m) => String(m.content).includes('[DISPATCH_ERROR]'))
    assert.ok(errMsgAfterStep2, 'step 2 mixed malformed batch must feed [DISPATCH_ERROR] back to Brain')
    assert.match(errMsgAfterStep2.content, /workers\[1\]/i)
    assert.match(errMsgAfterStep2.content, /workers\[2\]/i)

    // ONLY the 4 valid workers from step 3 should have been executed (0 partial dispatches from steps 1 & 2)
    assert.equal(dispatchedCommands.length, 4, 'only the 4 valid workers from step 3 should execute')
    for (const cmd of dispatchedCommands) {
      assert.match(cmd, /--parallel-count 4\b/, `every worker in the two 2-worker batches must get --parallel-count 4: ${cmd}`)
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P2-3 Round 2: aggregate 8+8+3=19 parallel count is preserved (no silent 16 cap) across parser, compiler, and bin/sa-worker', async () => {
  // 1. Parse 3 dispatch_batch objects with 8 + 8 + 3 = 19 workers -> _batchSize=19, compiles --parallel-count 19
  const makeWorkers = (prefix, count) =>
    Array.from({ length: count }, (_, i) => ({
      role: 'research',
      label: `${prefix}${i + 1}`,
      brief: `inspect ${prefix}${i + 1}`,
      subagents: 'max'
    }))

  const nineteenPayload = [
    JSON.stringify({ action: 'dispatch_batch', effort: 'high', workers: makeWorkers('A', 8) }),
    JSON.stringify({ action: 'dispatch_batch', effort: 'high', workers: makeWorkers('B', 8) }),
    JSON.stringify({ action: 'dispatch_batch', effort: 'high', workers: makeWorkers('C', 3) })
  ].join('\n')

  const parsed = parseFreehandActions(nineteenPayload)
  assert.equal(parsed.length, 19)
  assert.equal(parsed.structuredErrors.length, 0)
  assert.equal(parsed.batchErrors.length, 0)

  for (let i = 0; i < 19; i += 1) {
    assert.equal(parsed[i]._batchSize, 19, `worker[${i}] must preserve exact _batchSize=19`)
    assert.equal(parsed[i]._batchIndex, i, `worker[${i}] must preserve global _batchIndex=${i}`)
    const compiled = compileStructuredDispatchToBash(parsed[i])
    assert.equal(compiled.ok, true)
    assert.match(compiled.command, /--parallel-count 19\b/, `compiled command must pass --parallel-count 19: ${compiled.command}`)
    assert.equal(compiled.structuredSpec.parallelCount, 19)
    const spec = parseSaWorkerCommandSpec(compiled.command)
    assert.equal(spec.parallelCount, 19)
  }

  // 2. Direct budget check for 19 L1 workers under default 18 cap -> maxSubagents=0 (19 * 0 = 0 <= 18)
  const budget19 = computeSubagentBudget({ parallelL1Count: 19, maxTotalFanOut: 18, requestedSubagents: 'max' })
  assert.equal(budget19.parallelL1Count, 19)
  assert.equal(budget19.maxSubagents, 0)
  assert.equal(budget19.effectiveTotalCeiling, 0)
  assert.equal(budget19.note, '')

  // 3. bin/sa-worker --dry-run preserves parallelL1Count=19 from BOTH --parallel-count 19 AND SA_PARALLEL_L1_COUNT=19
  const tmpDir = makeTmpDir('sa-v122-p23-r2-')
  const fakeHome = path.join(tmpDir, 'home')
  const repoDir = path.join(tmpDir, 'repo')
  const rosterFile = path.join(tmpDir, 'roster.json')
  const policyFile = path.join(tmpDir, 'policy.json')
  const cooldownFile = path.join(tmpDir, 'cooldowns.json')
  try {
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(repoDir, { recursive: true })
    fs.writeFileSync(
      rosterFile,
      JSON.stringify([
        { id: 'claude', label: 'Claude', vendor: 'anthropic', kind: 'native', orcaAgent: 'claude', model: null, available: true, depleted: false, remainingPct: 90, roles: ['implement', 'research'], score: 90 }
      ]),
      'utf8'
    )
    fs.writeFileSync(policyFile, JSON.stringify({ quotaHardStopPct: 95, disabledVendors: [] }), 'utf8')

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      SA_ROSTER_JSON: rosterFile,
      SA_ROUTING_POLICY: policyFile,
      SA_VENDOR_COOLDOWN_PATH: cooldownFile
    }

    // 3a. Via CLI --parallel-count 19
    const cliRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--dry-run',
        '--agent', 'auto',
        '--role', 'research',
        '--effort', 'high',
        '--parallel-count', '19',
        '--subagents', 'max',
        '--cwd', repoDir,
        'verify CLI parallel-count 19'
      ],
      { env: baseEnv, cwd: repoDir }
    )
    const cliJson = JSON.parse(cliRes.stdout)
    assert.equal(cliJson.parallelL1Count, 19, 'CLI --parallel-count 19 must not clamp to 16')
    assert.equal(cliJson.subagentBudget.maxSubagents, 0, '19 L1 workers under 18 cap must yield maxSubagents=0')
    assert.equal(cliJson.subagentBudget.effectiveTotalCeiling, 0)
    assert.equal(cliJson.env.SA_MAX_SUBAGENTS, undefined)

    // 3b. Via env SA_PARALLEL_L1_COUNT=19
    const envRes = await execFileAsync(
      process.execPath,
      [
        SA_WORKER_BIN,
        '--dry-run',
        '--agent', 'auto',
        '--role', 'research',
        '--effort', 'high',
        '--subagents', 'max',
        '--cwd', repoDir,
        'verify env SA_PARALLEL_L1_COUNT=19'
      ],
      { env: { ...baseEnv, SA_PARALLEL_L1_COUNT: '19' }, cwd: repoDir }
    )
    const envJson = JSON.parse(envRes.stdout)
    assert.equal(envJson.parallelL1Count, 19, 'SA_PARALLEL_L1_COUNT=19 must not clamp to 16')
    assert.equal(envJson.subagentBudget.maxSubagents, 0, '19 L1 workers via env under 18 cap must yield maxSubagents=0')
    assert.equal(envJson.subagentBudget.effectiveTotalCeiling, 0)
    assert.equal(envJson.env.SA_MAX_SUBAGENTS, undefined)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P2-4 Round 2: strict raw type & closed-enum validation rejects non-string briefs, explicit null subagents, and invalid enums before coercion', () => {
  // 1. Standalone dispatch_worker rejections (0 actions + structuredErrors)
  const invalidSinglePayloads = [
    { payload: { action: 'dispatch_worker', brief: {} }, expectRe: /invalid "brief"/i },
    { payload: { action: 'dispatch_worker', brief: 123 }, expectRe: /invalid "brief"/i },
    { payload: { action: 'dispatch_worker', brief: [] }, expectRe: /invalid "brief"/i },
    { payload: { action: 'dispatch_worker', brief: null }, expectRe: /invalid "brief"/i },
    { payload: { action: 'dispatch_worker', brief: '' }, expectRe: /invalid "brief"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', subagents: null }, expectRe: /invalid subagents/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', mode: 'typo', role: 'typo' }, expectRe: /invalid "role".*invalid "mode"|invalid "mode".*invalid "role"/is },
    { payload: { action: 'dispatch_worker', brief: 'ok', mode: null }, expectRe: /invalid "mode"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', mode: {} }, expectRe: /invalid "mode"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', role: null }, expectRe: /invalid "role"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', effort: 'turbo' }, expectRe: /invalid "effort"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', effort: null }, expectRe: /invalid "effort"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', tier: 'ultra' }, expectRe: /invalid "tier"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', tier: {} }, expectRe: /invalid "tier"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', agent: {} }, expectRe: /invalid "agent"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', agent: [] }, expectRe: /invalid "agent"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', agent: 123 }, expectRe: /invalid "agent"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', agent: null }, expectRe: /invalid "agent"/i },
    { payload: { action: 'dispatch_worker', brief: 'ok', agent: '' }, expectRe: /invalid "agent"/i }
  ]

  for (const { payload, expectRe } of invalidSinglePayloads) {
    const parsed = parseFreehandActions(JSON.stringify(payload))
    assert.equal(parsed.length, 0, `standalone payload must emit 0 actions: ${JSON.stringify(payload)}`)
    assert.ok(parsed.structuredErrors.length > 0, `standalone payload must attach structuredErrors: ${JSON.stringify(payload)}`)
    assert.match(parsed.structuredErrors.join(' | '), expectRe, `diagnostic mismatch for ${JSON.stringify(payload)}`)

    // Compiler also rejects invalid raw types/enums directly
    const compiled = compileStructuredDispatchToBash(payload)
    assert.equal(compiled.ok, false, `compiler must reject invalid payload: ${JSON.stringify(payload)}`)
  }

  // 2. Whole-batch rejection inside dispatch_batch (valid worker + invalid worker -> 0 actions, non-enumerable structuredErrors & batchErrors)
  const invalidBatchEntries = [
    { entry: { brief: {} }, expectRe: /workers\[1\]:.*invalid "brief"/i },
    { entry: { brief: 'ok', subagents: null }, expectRe: /workers\[1\]:.*invalid subagents/i },
    { entry: { brief: 'ok', mode: 'typo', role: 'typo' }, expectRe: /workers\[1\]:.*invalid "role"[\s\S]*workers\[1\]:.*invalid "mode"/i },
    { entry: { brief: 'ok', effort: 'bogus', tier: 'bogus', agent: null }, expectRe: /workers\[1\]:.*invalid "effort"[\s\S]*workers\[1\]:.*invalid "tier"[\s\S]*workers\[1\]:.*invalid "agent"/i }
  ]

  for (const { entry, expectRe } of invalidBatchEntries) {
    const batchRaw = JSON.stringify({
      action: 'dispatch_batch',
      workers: [
        { role: 'research', brief: 'valid worker 0' },
        entry
      ]
    })
    const parsed = parseFreehandActions(batchRaw)
    assert.equal(parsed.length, 0, `whole batch must be rejected for workers[1]=${JSON.stringify(entry)}`)
    assert.ok(parsed.structuredErrors.length > 0)
    assert.ok(parsed.batchErrors.length > 0)
    assert.equal(Object.prototype.propertyIsEnumerable.call(parsed, 'structuredErrors'), false)
    assert.equal(Object.prototype.propertyIsEnumerable.call(parsed, 'batchErrors'), false)
    assert.match(parsed.batchErrors.join('\n'), expectRe)
  }

  // 3. Invalid batch-level inherited enum/type also rejects whole batch
  const badInherited = parseFreehandActions(
    JSON.stringify({
      action: 'dispatch_batch',
      mode: 'typo',
      workers: [{ role: 'research', brief: 'valid brief' }]
    })
  )
  assert.equal(badInherited.length, 0)
  assert.match(badInherited.batchErrors.join('\n'), /invalid "mode"/i)

  // 4. Valid minimal dispatch_worker with omitted optional fields still parses & compiles cleanly
  const validMinimal = parseFreehandActions(JSON.stringify({ action: 'dispatch_worker', brief: 'ok', tier: 'fast' }))
  assert.equal(validMinimal.length, 1)
  assert.equal(validMinimal.structuredErrors.length, 0)
  assert.equal(validMinimal[0].role, 'implement')
  assert.equal(validMinimal[0].agent, 'auto')
  assert.equal(validMinimal[0].tier, 'fast')
  assert.equal(validMinimal[0].subagents, undefined)
  const validCompiled = compileStructuredDispatchToBash(validMinimal[0])
  assert.equal(validCompiled.ok, true)
  assert.match(validCompiled.command, /--tier fast\b/)
})
