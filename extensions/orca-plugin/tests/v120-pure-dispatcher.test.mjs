import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import * as runtimeFacade from '../worker/orchestrator/freehand-runtime.mjs'
import * as protocolMod from '../worker/orchestrator/freehand-protocol.mjs'
import * as opsMod from '../worker/orchestrator/dispatcher-ops.mjs'
import * as watchdogMod from '../worker/orchestrator/process-watchdog.mjs'
import {
  buildSkillHubDispatchContext,
  createLocalSkill,
  ingestSkillPackFromDir
} from '../worker/knowledge/index.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ORCH_DIR = path.resolve(__dirname, '..', 'worker', 'orchestrator')

function makeTmpDir(prefix = 'sa-v120-pd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('freehand-runtime.mjs is <= 400 lines and preserves 100% legacy + v2 exports with referential identity', () => {
  const facadePath = path.join(ORCH_DIR, 'freehand-runtime.mjs')
  const lineCount = fs.readFileSync(facadePath, 'utf8').split(/\r?\n/).length
  assert.ok(lineCount <= 400, `freehand-runtime.mjs must be <= 400 lines, got ${lineCount}`)

  for (const modName of ['freehand-protocol.mjs', 'dispatcher-ops.mjs', 'process-watchdog.mjs']) {
    assert.equal(fs.existsSync(path.join(ORCH_DIR, modName)), true, `missing ${modName}`)
  }

  const requiredExports = [
    'PLUGIN_BIN_DIR',
    'DEFAULT_THREADS_DIR',
    'DEFAULT_FREEHAND_MAX_STEPS',
    'MAX_ADAPTIVE_TIMEOUT_SEC',
    'resolveAdaptiveTimeoutPolicy',
    'probeProcessGroupActivity',
    'buildFreehandSystemPrompt',
    'ensureThreadWorkspace',
    'statThreadMemoryFile',
    'readThreadMemoryFile',
    'writeThreadMemoryFile',
    'clearThreadMemoryFile',
    'compactFreehandLoopMessages',
    'formatMeter',
    'formatActiveBackgroundJobsBlock',
    'looksLikeMalformedProtocolOutput',
    'extractTopLevelJsonObjects',
    'parseFreehandActions',
    'parseFreehandAction',
    'parseSaWorkerMetadata',
    'extractReviewVerdict',
    'extractStructuredTraceEvents',
    'isSaWorkerMetaCommand',
    'parseSaWorkerCommandSpec',
    'rewriteSaWorkerCommand',
    'computeTicketStage',
    'extractPartialReplyStream',
    'validateDispatcherCommand',
    'extractSaWorkerSemanticTitle',
    'classifyBashStep',
    'protectSaWorkerShellPrompt',
    'sanitizeFreehandShellCommand',
    'runFreehandBash',
    // New Pure Dispatcher v2 helpers
    'compileStructuredDispatchToBash',
    'executeInProcessDispatcherOp',
    'isBlockedRawShellFallback'
  ]
  for (const name of requiredExports) {
    assert.ok(name in runtimeFacade, `missing export ${name} on freehand-runtime.mjs`)
  }
  assert.equal(runtimeFacade.parseFreehandActions, protocolMod.parseFreehandActions)
  assert.equal(runtimeFacade.compileStructuredDispatchToBash, opsMod.compileStructuredDispatchToBash)
  assert.equal(runtimeFacade.executeInProcessDispatcherOp, opsMod.executeInProcessDispatcherOp)
  assert.equal(runtimeFacade.isBlockedRawShellFallback, opsMod.isBlockedRawShellFallback)
  assert.equal(runtimeFacade.runFreehandBash, watchdogMod.runFreehandBash)
})

test('Pure Dispatcher v2 prompt teaches all 6 structured primitives and forbids raw shell', () => {
  const prompt = runtimeFacade.buildFreehandSystemPrompt({
    worktreeName: 'Conductor',
    worktreePath: '/tmp/conductor',
    memoryFile: '/tmp/threads/t1/memory.md',
    scratchDir: '/tmp/threads/t1/scratch'
  })
  for (const action of ['dispatch_worker', 'dispatch_fleet', 'board', 'memory', 'ask', 'reply']) {
    assert.match(prompt, new RegExp(`"action":"${action}"`), `prompt must document ${action}`)
  }
  assert.match(prompt, /NEVER run raw shell commands/i)
  const words = prompt.split(/\s+/).filter(Boolean).length
  assert.ok(words <= 260, `prompt should remain concise, got ${words} words`)
})

test('parseFreehandActions & extractPartialReplyStream handle all 6 v2 primitives, DSML, and legacy bash', () => {
  const ndjson = [
    JSON.stringify({
      action: 'dispatch_worker',
      role: 'research',
      label: '盘点模块结构',
      brief: '只读分析 worker/orchestrator',
      mode: 'plan',
      effort: 'medium',
      agent: 'auto',
      excludeVendors: ['openai'],
      outputFile: 'scan.md',
      withMemory: true,
      timeoutSec: 'auto'
    }),
    JSON.stringify({
      action: 'dispatch_fleet',
      host: 'm4a',
      label: '查看远端负载',
      command: 'uptime && df -h',
      ego: false,
      timeoutSec: 60
    }),
    JSON.stringify({
      action: 'board',
      op: 'put',
      kind: 'repo_fact',
      key: 'entry',
      value: 'worker/main.mjs'
    }),
    JSON.stringify({
      action: 'memory',
      op: 'append',
      content: '- Use pure dispatcher v2\n'
    }),
    JSON.stringify({
      action: 'ask',
      question: '是否继续？',
      options: ['是', '否'],
      context: '背景'
    }),
    JSON.stringify({
      action: 'reply',
      content: '全部完成。',
      memoryProposals: [{ title: '纯调度协议', body: '已切换至 6 原语结构化协议', type: 'decision' }]
    })
  ].join('\n')

  const parsed = runtimeFacade.parseFreehandActions(ndjson)
  assert.equal(parsed.length, 6)
  assert.equal(parsed[0].action, 'dispatch_worker')
  assert.equal(parsed[0].role, 'research')
  assert.deepEqual(parsed[0].excludeVendors, ['openai'])
  assert.equal(parsed[0].withMemory, true)
  assert.equal(parsed[0].timeoutSec, null)

  assert.equal(parsed[1].action, 'dispatch_fleet')
  assert.equal(parsed[1].host, 'm4a')
  assert.equal(parsed[1].timeoutSec, 60)

  assert.equal(parsed[2].action, 'board')
  assert.equal(parsed[2].op, 'put')
  assert.equal(parsed[2].key, 'entry')

  assert.equal(parsed[3].action, 'memory')
  assert.equal(parsed[3].op, 'append')
  assert.match(parsed[3].content, /pure dispatcher v2/)

  assert.equal(parsed[4].action, 'ask')
  assert.equal(parsed[4].options.length, 2)

  assert.equal(parsed[5].action, 'reply')
  assert.equal(parsed[5].memoryProposals.length, 1)

  // DSML support for v2 structured primitives
  const dsmlWorker = `<｜DSML｜invoke name="dispatch_worker">
<｜DSML｜parameter name="role">review</｜DSML｜parameter>
<｜DSML｜parameter name="label">跨厂审阅</｜DSML｜parameter>
<｜DSML｜parameter name="brief">检查安全边界 &amp; 测试覆盖</｜DSML｜parameter>
<｜DSML｜parameter name="excludeVendors">["anthropic","openai"]</｜DSML｜parameter>
<｜DSML｜parameter name="withMemory">true</｜DSML｜parameter>
</｜DSML｜invoke>`
  const dsmlParsed = runtimeFacade.parseFreehandActions(dsmlWorker)
  assert.equal(dsmlParsed.length, 1)
  assert.equal(dsmlParsed[0].action, 'dispatch_worker')
  assert.equal(dsmlParsed[0].brief, '检查安全边界 & 测试覆盖')
  assert.deepEqual(dsmlParsed[0].excludeVendors, ['anthropic', 'openai'])
  assert.equal(dsmlParsed[0].withMemory, true)

  const dsmlBoard = `<｜DSML｜invoke name="board"><｜DSML｜parameter name="op">brief</｜DSML｜parameter></｜DSML｜invoke>`
  assert.deepEqual(runtimeFacade.parseFreehandActions(dsmlBoard)[0]?.op, 'brief')

  // Seamless legacy bash remains parseable
  const legacy = runtimeFacade.parseFreehandActions('{"action":"bash","command":"sa-worker --role research \\"hi\\"","label":"旧版"}')
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].action, 'bash')

  // Streaming extractor: dispatch_worker/dispatch_fleet show planning label, memory/board NEVER leak as reply
  const sWorker = runtimeFacade.extractPartialReplyStream('{"action":"dispatch_worker","label":"实现协议模块","brief":"正在生成')
  assert.equal(sWorker.phase, 'planning_bash')
  assert.equal(sWorker.content, '实现协议模块')

  const sFleet = runtimeFacade.extractPartialReplyStream('{"action":"dispatch_fleet","label":"巡检 m4a","command":"uptime')
  assert.equal(sFleet.phase, 'planning_bash')
  assert.equal(sFleet.content, '巡检 m4a')

  const sMem = runtimeFacade.extractPartialReplyStream('{"action":"memory","op":"append","content":"内部笔记不能泄露给用户')
  assert.equal(sMem.phase, 'thinking')
  assert.equal(sMem.content, '')

  const sBoard = runtimeFacade.extractPartialReplyStream('{"action":"board","op":"put","key":"k","value":"secret')
  assert.equal(sBoard.phase, 'thinking')
  assert.equal(sBoard.content, '')
})

test('compileStructuredDispatchToBash safely compiles worker & fleet dispatches with zero shell injection', async () => {
  const tmpDir = makeTmpDir('sa-v120-compile-')
  const scratchDir = path.join(tmpDir, 'scratch')
  const fakeBinDir = path.join(tmpDir, 'bin')
  fs.mkdirSync(scratchDir, { recursive: true })
  fs.mkdirSync(fakeBinDir, { recursive: true })

  // Fake sa-worker & sa-fleet binaries that dump process.argv as JSON
  const dumpScript = '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n'
  fs.writeFileSync(path.join(fakeBinDir, 'sa-worker'), dumpScript, { mode: 0o755 })
  fs.writeFileSync(path.join(fakeBinDir, 'sa-fleet'), dumpScript, { mode: 0o755 })

  try {
    const pwnMarker = path.join(tmpDir, 'PWNED')
    const hostileBrief = `Inspect '$(touch ${pwnMarker})' & \`touch ${pwnMarker}\`; echo "hi" && rm -rf /tmp/nonexistent\nline2`
    const compiled = runtimeFacade.compileStructuredDispatchToBash(
      {
        action: 'dispatch_worker',
        role: 'review',
        label: '安全审阅',
        brief: hostileBrief,
        mode: 'plan',
        effort: 'high',
        agent: 'codex',
        model: 'gpt-5.4',
        excludeVendors: ['anthropic', 'zhipu'],
        outputFile: 'reports/review.md',
        withMemory: true,
        timeoutSec: 900
      },
      { scratchDir }
    )
    assert.equal(compiled.ok, true)
    assert.equal(compiled.isWorker, true)
    assert.equal(compiled.isFleet, false)
    assert.equal(compiled.role, 'review')
    assert.equal(compiled.timeoutSec, 900)
    assert.equal(compiled.label, '安全审阅')
    assert.equal(compiled.structuredSpec.withMemory, true)
    assert.equal(compiled.structuredSpec.outputFile, path.join(scratchDir, 'reports/review.md'))

    // Must pass validateDispatcherCommand and parseSaWorkerCommandSpec cleanly
    const policyRes = runtimeFacade.validateDispatcherCommand(compiled.command, { scratchDir })
    assert.equal(policyRes.ok, true, `compiled command failed policy: ${policyRes.reason}`)
    const parsedSpec = runtimeFacade.parseSaWorkerCommandSpec(compiled.command)
    assert.equal(parsedSpec.role, 'review')
    assert.equal(parsedSpec.agent, 'codex')
    assert.equal(parsedSpec.model, 'gpt-5.4')
    assert.deepEqual(parsedSpec.excludeVendors, ['anthropic', 'zhipu'])

    // Actually execute via /bin/sh -c against fake sa-worker to prove ZERO shell expansion
    const { stdout } = await execFileAsync('/bin/sh', ['-c', compiled.command], {
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` }
    })
    assert.equal(fs.existsSync(pwnMarker), false, 'shell injection MUST NOT execute!')
    const argv = JSON.parse(stdout.trim())
    assert.equal(argv.at(-1), hostileBrief)
    assert.ok(argv.includes('--with-memory'))
    assert.ok(argv.includes('--exclude-vendor'))

    // Fleet compilation + execution test
    const hostileRemote = `echo "$(touch ${pwnMarker})" && ls 'a b'`
    const fleetCompiled = runtimeFacade.compileStructuredDispatchToBash({
      action: 'dispatch_fleet',
      hosts: ['m4a', 'n305'],
      label: '双机巡检',
      command: hostileRemote,
      ego: true,
      timeoutSec: 120
    })
    assert.equal(fleetCompiled.ok, true)
    assert.equal(fleetCompiled.isFleet, true)
    assert.equal(fleetCompiled.isWorker, false)
    const { stdout: fleetOut } = await execFileAsync('/bin/sh', ['-c', fleetCompiled.command], {
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` }
    })
    assert.equal(fs.existsSync(pwnMarker), false)
    const fleetArgv = JSON.parse(fleetOut.trim())
    assert.deepEqual(fleetArgv, ['--hosts', 'm4a,n305', '--ego', '--', hostileRemote])

    // Reject injection in flags & path traversal in outputFile
    assert.equal(
      runtimeFacade.compileStructuredDispatchToBash({ action: 'dispatch_worker', role: 'research; id', brief: 'hi' }).ok,
      false
    )
    assert.equal(
      runtimeFacade.compileStructuredDispatchToBash({ action: 'dispatch_worker', agent: 'codex && id', brief: 'hi' }).ok,
      false
    )
    assert.equal(
      runtimeFacade.compileStructuredDispatchToBash(
        { action: 'dispatch_worker', role: 'research', brief: 'hi', outputFile: '../escape.md' },
        { scratchDir }
      ).ok,
      false
    )
    assert.equal(
      runtimeFacade.compileStructuredDispatchToBash(
        { action: 'dispatch_worker', role: 'research', brief: 'hi', outputFile: '/etc/passwd' },
        { scratchDir }
      ).ok,
      false
    )
    assert.equal(
      runtimeFacade.compileStructuredDispatchToBash({ action: 'dispatch_fleet', host: 'm4a; rm -rf /', command: 'uptime' }).ok,
      false
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('executeInProcessDispatcherOp runs board & memory purely in-process and blocks symlink/path traversal', async () => {
  const tmpDir = makeTmpDir('sa-v120-inproc-')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  const threadId = 'th_v120'
  const ws = runtimeFacade.ensureThreadWorkspace(threadId, threadsBaseDir)

  try {
    // 1. Board brief (empty) -> put -> list -> brief (populated)
    const bEmpty = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'board', op: 'brief' },
      { threadId, threadsBaseDir, scratchDir: ws.scratchDir }
    )
    assert.equal(bEmpty.ok, true)
    assert.match(bEmpty.output, /empty/i)

    const bPut = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'board', op: 'put', kind: 'repo_fact', key: 'runtime-facade', value: 'freehand-runtime.mjs delegates to 3 modules' },
      { threadId, threadsBaseDir, scratchDir: ws.scratchDir }
    )
    assert.equal(bPut.ok, true)
    assert.equal(bPut.mutatedBoard, true)

    const bList = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'board', op: 'list', kind: 'repo_fact' },
      { threadId, threadsBaseDir, scratchDir: ws.scratchDir }
    )
    assert.equal(bList.ok, true)
    assert.match(bList.output, /runtime-facade/)

    const bBrief = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'board', op: 'brief' },
      { threadId, threadsBaseDir, scratchDir: ws.scratchDir }
    )
    assert.equal(bBrief.ok, true)
    assert.match(bBrief.output, /Session Blackboard/)
    assert.match(bBrief.output, /runtime-facade/)

    // 2. Artifacts: list_artifacts + read_artifact slicing + symlink & path-traversal rejection
    const outsideSecret = path.join(tmpDir, 'secret.txt')
    fs.writeFileSync(outsideSecret, 'TOP-SECRET-OUTSIDE', 'utf8')
    fs.writeFileSync(path.join(ws.scratchDir, 'report.md'), '0123456789ABCDEFGHIJ', 'utf8')
    fs.mkdirSync(path.join(ws.scratchDir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(ws.scratchDir, 'sub', 'notes.md'), 'nested artifact', 'utf8')
    fs.symlinkSync(outsideSecret, path.join(ws.scratchDir, 'evil-link.md'))
    fs.symlinkSync(tmpDir, path.join(ws.scratchDir, 'evil-dir'))

    const listed = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'board', op: 'list_artifacts' },
      { threadId, threadsBaseDir, scratchDir: ws.scratchDir }
    )
    assert.equal(listed.ok, true)
    assert.match(listed.output, /report\.md/)
    assert.match(listed.output, /sub\/notes\.md/)
    assert.doesNotMatch(listed.output, /evil-link/)
    assert.doesNotMatch(listed.output, /evil-dir/)

    const readSlice = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'board', op: 'read_artifact', path: '$SA_SCRATCH_DIR/report.md', offset: 4, limit: 6 },
      { threadId, threadsBaseDir, scratchDir: ws.scratchDir }
    )
    assert.equal(readSlice.ok, true)
    assert.ok(readSlice.output.startsWith('456789'))
    assert.match(readSlice.output, /nextOffset=10/)

    // Path traversal & symlink escapes MUST be rejected
    for (const badPath of ['../memory.md', '../../secret.txt', outsideSecret, '~/secret.txt', 'evil-link.md', 'evil-dir/secret.txt']) {
      const bad = await runtimeFacade.executeInProcessDispatcherOp(
        { action: 'board', op: 'read_artifact', path: badPath },
        { threadId, threadsBaseDir, scratchDir: ws.scratchDir }
      )
      assert.equal(bad.ok, false, `expected read_artifact to block ${badPath}`)
    }

    // 3. Memory: read -> append -> replace (0600 atomic) -> search_memfw
    const mRead0 = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'memory', op: 'read' },
      { threadId, threadsBaseDir, memoryFile: ws.memoryFile }
    )
    assert.equal(mRead0.ok, true)
    assert.match(mRead0.output, /empty/i)

    const mApp = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'memory', op: 'append', content: '- Rule 1: zero shell spawns\n' },
      { threadId, threadsBaseDir, memoryFile: ws.memoryFile }
    )
    assert.equal(mApp.ok, true)
    assert.equal(mApp.mutatedMemory, true)
    assert.equal(fs.statSync(ws.memoryFile).mode & 0o777, 0o600)

    const mRep = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'memory', op: 'replace', content: '# Thread Memory\n- Rule 2: pure v2\n' },
      { threadId, threadsBaseDir, memoryFile: ws.memoryFile }
    )
    assert.equal(mRep.ok, true)
    assert.equal(mRep.mutatedMemory, true)
    assert.equal(fs.statSync(ws.memoryFile).mode & 0o777, 0o600)

    const mRead1 = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'memory', op: 'read' },
      { threadId, threadsBaseDir, memoryFile: ws.memoryFile }
    )
    assert.equal(mRead1.ok, true)
    assert.match(mRead1.output, /Rule 2: pure v2/)

    const seenQueries = []
    const mSearch = await runtimeFacade.executeInProcessDispatcherOp(
      { action: 'memory', op: 'search_memfw', query: 'pure dispatcher', limit: 4 },
      {
        threadId,
        threadsBaseDir,
        memoryFile: ws.memoryFile,
        memfwVaultRoot: path.join(tmpDir, 'vault'),
        searchMemfwFn: async (opts) => {
          seenQueries.push(opts)
          return { ok: true, count: 1, items: [{ id: 'm1', title: 'PD v2', excerpt: 'Zero shell' }], block: '- **PD v2**: Zero shell' }
        }
      }
    )
    assert.equal(mSearch.ok, true)
    assert.equal(seenQueries.length, 1)
    assert.equal(seenQueries[0].query, 'pure dispatcher')
    assert.equal(seenQueries[0].limit, 4)
    assert.match(mSearch.output, /PD v2/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('isBlockedRawShellFallback enforces sanctioned dispatcher CLIs and guides to v2 primitives', () => {
  // Structured primitives are never blocked
  assert.equal(runtimeFacade.isBlockedRawShellFallback({ action: 'dispatch_worker', brief: 'hi' }).blocked, false)
  assert.equal(runtimeFacade.isBlockedRawShellFallback({ action: 'board', op: 'brief' }).blocked, false)

  // All 6 sanctioned CLIs pass
  for (const cmd of [
    'sa-worker --agent auto --role research "scan repo"',
    'sa-fleet --host m4a "uptime"',
    'sa-mem search "conductor"',
    'sa-skill-hub recall "modal"',
    'sa-verify --cwd /tmp/repo',
    'sa-harness-profile resolve'
  ]) {
    const res = runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: cmd })
    assert.equal(res.blocked, false, `expected sanctioned CLI to pass: ${cmd}`)
  }

  // Raw repo / polling shell commands are blocked with dispatch_worker guidance
  for (const cmd of ['git status', 'ls -la', 'rg foo src/', 'cat package.json', 'ps aux', 'sa-worker --role research "ok" && git diff']) {
    const res = runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: cmd })
    assert.equal(res.blocked, true, `expected raw shell to be blocked: ${cmd}`)
    assert.equal(res.suggestedPrimitive, 'dispatch_worker')
  }

  // Remote ssh command guides to dispatch_fleet
  const sshRes = runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: 'ssh m4a uptime' })
  assert.equal(sshRes.blocked, true)
  assert.equal(sshRes.suggestedPrimitive, 'dispatch_fleet')

  // Memory & scratch raw bash blocked by default, guiding to memory / board
  const memReadBlocked = runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: 'cat "$SA_MEMORY_FILE"' })
  assert.equal(memReadBlocked.blocked, true)
  assert.equal(memReadBlocked.suggestedPrimitive, 'memory')

  const scratchReadBlocked = runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: 'ls "$SA_SCRATCH_DIR"' })
  assert.equal(scratchReadBlocked.blocked, true)
  assert.equal(scratchReadBlocked.suggestedPrimitive, 'board')

  // allowOrchestratorRead permits read-only orchestrator checks while still blocking writes
  assert.equal(
    runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: 'cat "$SA_MEMORY_FILE"' }, { allowOrchestratorRead: true }).blocked,
    false
  )
  assert.equal(
    runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: 'ls "$SA_SCRATCH_DIR"' }, { allowOrchestratorRead: true }).blocked,
    false
  )
  assert.equal(
    runtimeFacade.isBlockedRawShellFallback({ action: 'bash', command: 'printf "x" > "$SA_MEMORY_FILE"' }, { allowOrchestratorRead: true }).blocked,
    true
  )
})

test('off_domain_skill_recall: non-UI backend/CLI/infra turns do NOT auto-recall frontend UI/CSS/stylekit/animation skills', async () => {
  const tmpDir = makeTmpDir('sa-v120-skillhub-')
  const srcRepo = path.join(tmpDir, 'pack')
  const hubDir = path.join(tmpDir, 'hub')
  try {
    const s1 = path.join(srcRepo, 'skills', 'emil-design-eng')
    const s2 = path.join(srcRepo, 'skills', 'apple-design')
    fs.mkdirSync(s1, { recursive: true })
    fs.mkdirSync(s2, { recursive: true })
    fs.writeFileSync(
      path.join(s1, 'SKILL.md'),
      '---\nname: emil-design-eng\ndescription: Frontend UI CSS animation and component design polish.\n---\n# UI Polish\nUse ease-out.\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(s2, 'SKILL.md'),
      '---\nname: apple-design\ndescription: Apple design fluid spring motion and typography.\n---\n# Apple Design\nUse spring physics.\n',
      'utf8'
    )

    await ingestSkillPackFromDir({ sourceDir: srcRepo, repo: 'emilkowalski/skills', commit: '111111', hubDir, memfwBin: false })
    await createLocalSkill({
      name: 'sqlite-wal-guard',
      description: 'SQLite WAL checkpoint discipline for backend daemons',
      tags: ['sqlite', 'backend'],
      content: '# SQLite WAL Guard\nCheckpoint WAL before archiving.',
      hubDir,
      memfwBin: false
    })

    // Non-UI backend / CLI / infra prompts — even containing "design", "component", "AppleSMC", "linear", "Spring", or stale UI thread title!
    const offDomainCases = [
      { goal: 'design a backend CLI dispatcher protocol for Node.js worker watchdog' },
      { goal: 'refactor backend RPC component and fix pytest SQLite WAL deadlock' },
      { goal: 'check AppleSMC thermal daemon and linear backoff retry in ssh fleet' },
      { goal: 'configure Spring Boot backend service and Postgres migration script' },
      { title: '优化前端工作台弹窗动画样式', goal: '修复后台守护进程看门狗超时与单测失败' }
    ]
    for (const c of offDomainCases) {
      const res = await buildSkillHubDispatchContext({ ...c, hubDir, memfwBin: false })
      assert.equal(res.engine, 'skipped_off_domain', `expected skipped_off_domain for: ${JSON.stringify(c)}`)
      assert.equal(res.matched.length, 0)
      assert.equal(res.promptBlock, '')
    }

    // Explicit UI/CSS/layout/frontend/animation/style prompt DOES recall UI skills
    const onDomain = await buildSkillHubDispatchContext({
      goal: 'Improve frontend CSS layout and button press animation style',
      hubDir,
      memfwBin: false
    })
    assert.notEqual(onDomain.engine, 'skipped_off_domain')
    assert.ok(onDomain.matched.length >= 1)

    // Explicit `/skill` invocation bypasses domain gate even on backend turn
    const slashSkill = await buildSkillHubDispatchContext({
      goal: '/skill sqlite wal checkpoint backend daemon',
      hubDir,
      memfwBin: false
    })
    assert.notEqual(slashSkill.engine, 'skipped_off_domain')
    assert.ok(slashSkill.matched.some((m) => m.skillId === 'local/sqlite-wal-guard'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
