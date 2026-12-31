import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  createIsolatedWorktree,
  mergeAndCleanupIsolatedWorktree,
  runHeadlessWorker
} from '../worker/runtime/index.mjs'
import { pollBlurtAutoItems } from '../worker/orchestrator/index.mjs'
import { createWorkerRuntime } from '../worker/main.mjs'
import { createSupervisorChatManager, slimSnapshotForTransport } from '../worker/orchestrator/supervisor-chat.mjs'
import {
  extractPartialReplyStream,
  parseSaWorkerMetadata,
  runFreehandBash,
  validateDispatcherCommand
} from '../worker/orchestrator/freehand-runtime.mjs'
import {
  distillRoutingPlaybookWithLocalQwen,
  recordRoutingExperience,
  runDecisionModel,
  saveRoutingPlaybook
} from '../worker/decision/index.mjs'
import { matchProjectForWorktreePath } from '../worker/knowledge/index.mjs'
import { formatCodexBarWindows, readQuotaMap } from '../worker/orchestrator/super-agent.mjs'
import { appendThreadEvent, readThreadEvents } from '../worker/orchestrator/chat-store.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BIN_DIR = path.resolve(__dirname, '..', 'bin')

function mkTmp(prefix = 'cond-audit-reg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeFakeChild({ exitCode = 0, onSpawn = null } = {}) {
  const child = new EventEmitter()
  child.pid = 999999
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { write() {}, end() {} }
  child.killedSignals = []
  child.kill = (sig) => {
    child.killedSignals.push(sig)
    child.emit('close', null)
  }
  if (typeof onSpawn === 'function') {
    queueMicrotask(() => onSpawn(child, exitCode))
  }
  return child
}

test('P0-1: non-local CLIs do not false-positive fail-fast on ECONNREFUSED prose, while local-qwen still does, and POSIX uses detached', async () => {
  let capturedOpts = null
  const healthyRes = await runHeadlessWorker({
    agent: { id: 'claude-code', orcaAgent: 'claude', label: 'Claude Code', vendor: 'anthropic' },
    prompt: 'analyze logs',
    cwd: os.tmpdir(),
    spawnImpl: (_cmd, _args, opts) => {
      capturedOpts = opts
      return makeFakeChild({
        onSpawn: (child) => {
          const line1 = JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Found ECONNREFUSED on port 8092 and another ECONNREFUSED in legacy log.' }] }
          })
          const line2 = JSON.stringify({
            type: 'result',
            result: 'Root cause: ECONNREFUSED and ECONNREFUSED in old client.'
          })
          child.stdout.emit('data', `${line1}\n${line2}\n`)
          child.stderr.emit('data', 'warn: optional mcp ECONNREFUSED ECONNREFUSED\n')
          child.emit('close', 0)
        }
      })
    }
  })
  assert.equal(healthyRes.ok, true)
  assert.match(healthyRes.output, /Root cause: ECONNREFUSED/)
  if (process.platform !== 'win32') {
    assert.equal(capturedOpts?.detached, true)
  }

  // Local-qwen (opencode) MUST still fail fast on repeated ECONNREFUSED before content
  const localFailRes = await runHeadlessWorker({
    agent: { id: 'local-qwen', orcaAgent: 'opencode', model: 'local-qwen/qwen4-35b', label: 'Local Qwen' },
    prompt: 'hello',
    cwd: os.tmpdir(),
    spawnImpl: () =>
      makeFakeChild({
        onSpawn: (child) => {
          child.stderr.emit('data', 'connect ECONNREFUSED 127.0.0.1:8091\nconnect ECONNREFUSED 127.0.0.1:8091\n')
        }
      })
  })
  assert.equal(localFailRes.ok, false)
  assert.match(localFailRes.error, /ECONNREFUSED/)
})

test('P0-2: concurrent worktree merges serialize cleanly, exclude workbench noise, and remove worktree dir on conflict', async () => {
  const base = mkTmp('wt-race-')
  const repoDir = path.join(base, 'repo')
  const wtBase = path.join(base, 'wts')
  fs.mkdirSync(repoDir, { recursive: true })
  try {
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
    await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir })
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base\n')
    await execFileAsync('git', ['add', '.'], { cwd: repoDir })
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

    // 1. Concurrent disjoint merges on the same repo must not race or corrupt main
    const w1 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't1', pillKey: 'p1', baseDir: wtBase })
    const w2 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't1', pillKey: 'p2', baseDir: wtBase })
    fs.writeFileSync(path.join(w1.worktreePath, 'f1.txt'), 'one\n')
    fs.mkdirSync(path.join(w1.worktreePath, '.orca'), { recursive: true })
    fs.writeFileSync(path.join(w1.worktreePath, '.orca', 'noise.json'), '{}')
    fs.writeFileSync(path.join(w1.worktreePath, 'temp.superagent'), '{}')
    fs.writeFileSync(path.join(w2.worktreePath, 'f2.txt'), 'two\n')

    const [m1, m2] = await Promise.all([
      mergeAndCleanupIsolatedWorktree({ ...w1, commitMessage: 'w1' }),
      mergeAndCleanupIsolatedWorktree({ ...w2, commitMessage: 'w2' })
    ])
    assert.equal(m1.ok, true, m1.error)
    assert.equal(m2.ok, true, m2.error)
    assert.equal(m1.merged, true)
    assert.equal(m2.merged, true)
    assert.equal(fs.readFileSync(path.join(repoDir, 'f1.txt'), 'utf8'), 'one\n')
    assert.equal(fs.readFileSync(path.join(repoDir, 'f2.txt'), 'utf8'), 'two\n')
    assert.equal(fs.existsSync(path.join(repoDir, '.orca', 'noise.json')), false, '.orca noise must not be committed')
    assert.equal(fs.existsSync(path.join(repoDir, 'temp.superagent')), false, '*.superagent noise must not be committed')

    const { stdout: statusAfter } = await execFileAsync('git', ['-C', repoDir, 'status', '--porcelain'])
    assert.equal(statusAfter.trim(), '', 'main repo must stay clean after concurrent merges')

    // 2. Conflicting merge must remove worktree dir while keeping branch intact
    const c1 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't2', pillKey: 'c1', baseDir: wtBase })
    const c2 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't2', pillKey: 'c2', baseDir: wtBase })
    fs.writeFileSync(path.join(c1.worktreePath, 'shared.txt'), 'from c1\n')
    fs.writeFileSync(path.join(c2.worktreePath, 'shared.txt'), 'from c2\n')
    const mc1 = await mergeAndCleanupIsolatedWorktree({ ...c1, commitMessage: 'c1' })
    assert.equal(mc1.ok, true)
    const mc2 = await mergeAndCleanupIsolatedWorktree({ ...c2, commitMessage: 'c2' })
    assert.equal(mc2.ok, false)
    assert.equal(mc2.conflict, true)
    assert.equal(fs.existsSync(c2.worktreePath), false, 'conflicting worktree dir must be cleaned up')
    const { stdout: branchCheck } = await execFileAsync('git', ['-C', repoDir, 'branch', '--list', c2.branchName])
    assert.ok(branchCheck.includes(c2.branchName), 'conflicting branch must be preserved for inspection')
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('P0-3 & P1-8: worker/main super.refreshBrief + conductor.brief.refresh call refreshBrief and drainHandoffInbox processes queued items', async () => {
  const tmp = mkTmp('worker-brief-')
  const panelHandlers = new Map()
  const commands = new Map()
  const posted = []
  const orcaMock = {
    panels: {
      handle: (name, fn) => {
        panelHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: (ev, payload) => posted.push({ ev, payload })
    },
    commands: {
      register: (id, fn) => {
        commands.set(id, fn)
        return { dispose() {} }
      }
    },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    settings: { get: async () => undefined, onDidChange: () => ({ dispose() {} }) },
    statusBar: { set: async () => {} },
    host: {
      call: async (method) => {
        if (method === 'workspace.readContext') return { workspaceId: 'ws1', path: '/tmp/demo-proj', project: 'demo-proj' }
        if (method === 'workspace.list') return { workspaces: [{ workspaceId: 'ws1', path: '/tmp/demo-proj', project: 'demo-proj', focused: true }] }
        if (method === 'agents.list') return { agents: [] }
        return {}
      }
    }
  }

  const projectStorePath = path.join(tmp, 'projects.json')
  fs.writeFileSync(
    projectStorePath,
    JSON.stringify({
      projects: [{ id: 'proj_demo', name: 'demo-proj', repoPaths: ['/tmp/demo-proj'], keywords: [] }]
    })
  )

  const rt = createWorkerRuntime(orcaMock, {
    disablePoller: true,
    superAgentStorePath: path.join(tmp, 'missions.json'),
    projectStorePath,
    briefsDir: path.join(tmp, 'briefs'),
    memfwVaultRoot: path.join(tmp, 'empty-vault'),
    supervisorThreadsPath: path.join(tmp, 'threads.json'),
    supervisorChatOptions: {
      threadsBaseDir: path.join(tmp, 'threads'),
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: '{"action":"reply","content":"handoff ok"}' } }] })
      })
    },
    handoffInboxDir: path.join(tmp, 'handoff-inbox')
  })
  try {
    await rt.start()
    const rpcRes = await panelHandlers.get('super.refreshBrief')({ projectId: null })
    assert.equal(typeof rpcRes, 'object')
    assert.ok('ok' in rpcRes)
    const cmdRes = await commands.get('conductor.brief.refresh')()
    assert.equal(typeof cmdRes, 'string')

    // Handoff inbox drain consumes queued JSON files cleanly
    const inboxDir = path.join(tmp, 'handoff-inbox')
    fs.mkdirSync(inboxDir, { recursive: true })
    const itemFile = path.join(inboxDir, 'ho_test_1.json')
    fs.writeFileSync(
      itemFile,
      JSON.stringify({ id: 'ho_test_1', source: 'blurt', prompt: 'verify handoff drain', createdAt: Date.now() })
    )
    const drained = await rt.drainHandoffInbox()
    assert.equal(drained, 1)
    assert.equal(fs.existsSync(itemFile), false)
  } finally {
    await rt.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P0-4: pollBlurtAutoItems queries real Blurt schema (body/quote/tags/created + open states)', async () => {
  const tmp = mkTmp('blurt-db-')
  const dbPath = path.join(tmp, 'index.db')
  try {
    const setupPy = [
      'import sqlite3, sys',
      'conn = sqlite3.connect(sys.argv[1])',
      'conn.executescript("""',
      'CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL);',
      'CREATE TABLE items (uid TEXT PRIMARY KEY, project_id TEXT, item_id TEXT, kind TEXT, title TEXT, quote TEXT, body TEXT, tags TEXT, state TEXT, severity TEXT, created REAL, updated REAL);',
      'INSERT INTO projects VALUES ("p1", "/tmp/proj-a", "ProjA");',
      'INSERT INTO items VALUES ("u1", "p1", "PA-1", "issue", "Fix login #auto", "login broken", "details here", "", "new", "high", 1700000100, 1700000200);',
      'INSERT INTO items VALUES ("u2", "p1", "PA-2", "task", "Polish docs", "doc quote", "", "auto ux", "todo", "low", 1700000300, 1700000400);',
      'INSERT INTO items VALUES ("u3", "p1", "PA-3", "issue", "Already done #auto", "", "done body", "auto", "done", "low", 1700000500, 1700000600);',
      'INSERT INTO items VALUES ("u4", "p1", "PA-4", "issue", "No tag item", "", "normal body", "manual", "in_progress", "low", 1700000700, 1700000800);',
      '""")',
      'conn.commit(); conn.close()'
    ].join('\n')
    await execFileAsync('python3', ['-c', setupPy, dbPath])

    const res = await pollBlurtAutoItems({ dbPath, tag: '#auto', limit: 10 })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.available, true)
    assert.equal(res.items.length, 2)
    assert.deepEqual(res.items.map((x) => x.uid).sort(), ['u1', 'u2'])
    const u1 = res.items.find((x) => x.uid === 'u1')
    const u2 = res.items.find((x) => x.uid === 'u2')
    assert.equal(u1.summary, 'details here')
    assert.equal(u2.summary, 'doc quote')
    assert.equal(u1.created_at, 1700000100)
    assert.equal(u1.project_path, '/tmp/proj-a')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P0-5, P1-2, P1-7: awaiting_dispatch restart recovery, sendMessage superseding, slimDispatchApprovalForTransport, and probeFleet preservation', async () => {
  const tmp = mkTmp('sup-state-')
  const storePath = path.join(tmp, 'threads.json')
  try {
    // 1. Seed a thread persisted in awaiting_dispatch across a simulated restart
    fs.writeFileSync(
      storePath,
      JSON.stringify([
        {
          id: 'th_restart',
          title: 'Stale Dispatch Thread',
          worktreeSelector: 'active',
          brainId: 'deepseek-flash',
          targetHost: 'local',
          createdAt: 1000,
          updatedAt: 2000,
          messages: [
            { id: 'u1', role: 'user', content: 'implement feature', createdAt: 1000 },
            {
              id: 'a1',
              role: 'assistant',
              status: 'awaiting_dispatch',
              content: '',
              createdAt: 1001,
              dispatchApproval: {
                id: 'da_1',
                items: [{ index: 0, isWorker: true, label: 'impl', role: 'implement', agentId: 'claude-code', originalCommand: 'sa-worker ' + 'x'.repeat(2000) }],
                teamAssembly: { big: 'y'.repeat(2000) }
              }
            }
          ]
        }
      ])
    )

    const fakeSuperAgent = {
      getSnapshot: () => ({ roster: [], worktrees: [], policy: { dispatchApprovalMode: 'auto' } }),
      refreshEnvironment: async () => {}
    }

    const mgr = createSupervisorChatManager({
      storePath,
      threadsBaseDir: path.join(tmp, 'threads'),
      superAgent: fakeSuperAgent,
      fleetProber: async () => ({
        ok: true,
        checkedAt: Date.now(),
        hosts: [{ id: 'local', label: 'Local', online: true }]
      }),
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: '{"action":"reply","content":"ok"}' } }] })
      })
    })

    // Restart recovery must resolve stale awaiting_dispatch
    const snap1 = mgr.getSnapshot('th_restart')
    const recoveredMsg = snap1.activeThread.messages[1]
    assert.equal(recoveredMsg.status, 'error')
    assert.ok(recoveredMsg.dispatchApproval.resolvedAt)
    assert.equal(recoveredMsg.dispatchApproval.decision, 'expired')
    assert.notEqual(snap1.threads[0].stage.code, 'needs_answer')

    // P1-2: slimSnapshotForTransport must slim settled approvals that have resolvedAt/decision even without status
    const slimmed = slimSnapshotForTransport({
      threads: [],
      activeThread: {
        id: 't_slim',
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            status: 'done',
            dispatchApproval: {
              id: 'da_settled',
              resolvedAt: 123456,
              decision: 'approved',
              teamAssembly: { huge: 'z'.repeat(3000) },
              items: [
                {
                  index: 0,
                  isWorker: true,
                  label: 'impl',
                  role: 'implement',
                  agentId: 'codex',
                  model: 'gpt-5',
                  mode: 'build',
                  effort: 'high',
                  context: 'auto',
                  originalCommand: 'sa-worker ' + 'a'.repeat(3000)
                }
              ]
            }
          }
        ]
      }
    })
    const apOut = slimmed.activeThread.messages[0].dispatchApproval
    assert.equal(apOut.resolvedAt, 123456)
    assert.equal(apOut.decision, 'approved')
    assert.equal(apOut.teamAssembly, undefined)
    assert.equal(apOut.items[0].originalCommand, undefined)

    // P1-7: probeFleet preserves localHostId and blockedHosts
    const beforeFleet = mgr.getSnapshot().fleet
    const probeRes = await mgr.probeFleet({ force: true })
    assert.equal(probeRes.ok, true)
    assert.equal(probeRes.fleet.localHostId, beforeFleet.localHostId)
    assert.deepEqual(probeRes.fleet.blockedHosts, beforeFleet.blockedHosts)

    // P0-5: sendMessage supersedes any unresolved awaiting_dispatch on follow-up
    const fakeSaConfirm = {
      getSnapshot: () => ({
        roster: [
          { id: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 90, roles: ['implement'] }
        ],
        worktrees: [{ id: 'wt1', path: tmp, displayName: 'tmp-repo', focused: true }],
        policy: { confirmBeforeDispatch: 'writes', roleBindings: {}, roleProfiles: {} }
      }),
      refreshEnvironment: async () => {}
    }
    let fetchCalls = 0
    const mgr2 = createSupervisorChatManager({
      storePath: path.join(tmp, 'threads2.json'),
      threadsBaseDir: path.join(tmp, 'threads2'),
      experiencePath: path.join(tmp, 'exp2.jsonl'),
      playbookPath: path.join(tmp, 'pb2.json'),
      superAgent: fakeSaConfirm,
      diffStatReader: async () => '',
      bashRunner: async () => ({ ok: true, exitCode: 0, output: 'done', elapsedMs: 10 }),
      fetchImpl: async () => {
        fetchCalls += 1
        const content =
          fetchCalls === 1
            ? JSON.stringify({
                action: 'bash',
                label: 'implement',
                command: 'sa-worker --role implement --mode build "create file"'
              })
            : JSON.stringify({ action: 'reply', content: 'follow-up handled' })
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ choices: [{ message: { content } }] })
        }
      }
    })
    const firstSend = await mgr2.sendMessage({ text: 'build something', newThread: true })
    for (let i = 0; i < 40; i += 1) {
      if (mgr2.getSnapshot(firstSend.threadId).activeThread.messages.at(-1)?.status === 'awaiting_dispatch') break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(mgr2.getSnapshot(firstSend.threadId).activeThread.messages.at(-1)?.status, 'awaiting_dispatch')
    await mgr2.sendMessage({ threadId: firstSend.threadId, text: 'never mind, just answer me' })
    for (let i = 0; i < 40; i += 1) {
      if (mgr2.getSnapshot(firstSend.threadId).activeThread.messages.at(-1)?.status === 'done') break
      await new Promise((r) => setTimeout(r, 20))
    }
    const afterFollowUp = mgr2.getSnapshot(firstSend.threadId)
    const supersededMsg = afterFollowUp.activeThread.messages[1]
    assert.equal(supersededMsg.dispatchApproval.decision, 'superseded')
    assert.equal(supersededMsg.status, 'cancelled')
    assert.equal(afterFollowUp.threads[0].stage.code, 'idle')
    mgr2.stop()

    // P2-2 & P1-1 budget/loop-guard DSML guard: parallel batch stepIndex uses `${step}_${idx + 1}` and synthesis fallback blocks raw DSML
    const capturedStepIndices = []
    let budgetCalls = 0
    const mgr3 = createSupervisorChatManager({
      storePath: path.join(tmp, 'threads3.json'),
      threadsBaseDir: path.join(tmp, 'threads3'),
      experiencePath: path.join(tmp, 'exp3.jsonl'),
      playbookPath: path.join(tmp, 'pb3.json'),
      superAgent: {
        getSnapshot: () => ({ roster: [], worktrees: [{ id: 'wt1', path: tmp, displayName: 'tmp-repo', focused: true }], policy: {} }),
        refreshEnvironment: async () => {}
      },
      diffStatReader: async () => '',
      bashRunner: async ({ stepIndex, command }) => {
        capturedStepIndices.push(stepIndex)
        if (String(command).includes('fail-loop')) {
          return { ok: false, exitCode: 1, output: 'identical failure error', elapsedMs: 5 }
        }
        return { ok: true, exitCode: 0, output: 'ok', elapsedMs: 5 }
      },
      fetchImpl: async () => {
        budgetCalls += 1
        let content
        if (budgetCalls === 1) {
          content = [
            JSON.stringify({ action: 'bash', label: 'a', command: 'echo a' }),
            JSON.stringify({ action: 'bash', label: 'b', command: 'echo b' })
          ].join('\n')
        } else if (budgetCalls <= 4) {
          content = JSON.stringify({ action: 'bash', label: 'retry-fail', command: 'sa-worker --role debug "fail-loop"' })
        } else {
          // Synthesis turn after loop-guard fires returns raw DSML preceded by prose
          content = '正在总结 <｜DSML｜invoke name="bash"><｜DSML｜parameter name="command">ls</｜DSML｜parameter>'
        }
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ choices: [{ message: { content } }] })
        }
      }
    })
    const bSend = await mgr3.sendMessage({ text: 'run two checks', newThread: true })
    for (let i = 0; i < 80; i += 1) {
      if (mgr3.getSnapshot(bSend.threadId).activeThread.messages.at(-1)?.status === 'done') break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(capturedStepIndices.includes('1_1') && capturedStepIndices.includes('1_2'))
    const finalMsg = mgr3.getSnapshot(bSend.threadId).activeThread.messages.at(-1)
    assert.equal(finalMsg.status, 'done')
    assert.doesNotMatch(finalMsg.content, /DSML/i, 'budget-reached synthesis must not leak raw DSML')
    mgr3.stop()

    mgr.stop()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P0-6: sa-worker --output-file blocks symlink parent traversal and root equality', async () => {
  const tmp = mkTmp('sa-out-')
  const scratchDir = path.join(tmp, 'scratch')
  const siblingTmpDir = path.join(tmp, 'sibling-tmp')
  const outsideDir = fs.mkdtempSync(path.join(os.homedir(), '.sa-out-outside-'))
  fs.mkdirSync(scratchDir, { recursive: true })
  fs.mkdirSync(siblingTmpDir, { recursive: true })
  const symlinkEscape = path.join(scratchDir, 'escape')
  fs.symlinkSync(outsideDir, symlinkEscape)
  const symlinkTmpEscape = path.join(scratchDir, 'escape-tmp')
  fs.symlinkSync(siblingTmpDir, symlinkTmpEscape)
  const symlinkTarget = path.join(scratchDir, 'link.txt')
  fs.symlinkSync(path.join(outsideDir, 'target.txt'), symlinkTarget)

  // Verify the symlink traversal logic via sa-worker with a mocked agent via PATH?
  // Better: test with an unavailable fake? No, sa-worker only writes outputFile when res.ok.
  // Create a tiny fake `pi` executable in a temp bin dir that emits a clean JSON response!
  const fakeBin = path.join(tmp, 'bin')
  fs.mkdirSync(fakeBin, { recursive: true })
  const fakePi = path.join(fakeBin, 'pi')
  fs.writeFileSync(fakePi, '#!/bin/sh\necho "hello from fake pi"\n', { mode: 0o755 })
  const fakeRoster = path.join(tmp, 'roster.json')
  fs.writeFileSync(
    fakeRoster,
    JSON.stringify([
      { id: 'step-5', orcaAgent: 'pi', label: 'Fake Pi', vendor: 'stepfun', available: true, depleted: false }
    ])
  )

  const envBase = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH || ''}`,
    SA_SCRATCH_DIR: scratchDir,
    SA_ROSTER_JSON: fakeRoster,
    SA_EXECUTION_BACKEND: 'direct'
  }

  try {
    // 1a. Symlink parent escape outside both scratchDir and /tmp MUST be rejected
    const escapePath = path.join(symlinkEscape, 'pwn.txt')
    const r1 = await execFileAsync(
      process.execPath,
      [path.join(BIN_DIR, 'sa-worker'), '--agent', 'step-5', '--output-file', escapePath, 'ping'],
      { env: envBase, timeout: 10000 }
    )
    assert.match(r1.stderr, /--output-file rejected/)
    assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false)

    // 1b. Symlink parent inside scratchDir escaping into sibling /tmp dir MUST also be rejected
    const escapeTmpPath = path.join(symlinkTmpEscape, 'pwn-tmp.txt')
    const r1b = await execFileAsync(
      process.execPath,
      [path.join(BIN_DIR, 'sa-worker'), '--agent', 'step-5', '--output-file', escapeTmpPath, 'ping'],
      { env: envBase, timeout: 10000 }
    )
    assert.match(r1b.stderr, /--output-file rejected/)
    assert.equal(fs.existsSync(path.join(siblingTmpDir, 'pwn-tmp.txt')), false)

    // 2. Direct symlink file target MUST be rejected
    const r2 = await execFileAsync(
      process.execPath,
      [path.join(BIN_DIR, 'sa-worker'), '--agent', 'step-5', '--output-file', symlinkTarget, 'ping'],
      { env: envBase, timeout: 10000 }
    )
    assert.match(r2.stderr, /--output-file rejected/)
    assert.equal(fs.existsSync(path.join(outsideDir, 'target.txt')), false)

    // 3. Path equal to scratchDir itself MUST be rejected
    const r3 = await execFileAsync(
      process.execPath,
      [path.join(BIN_DIR, 'sa-worker'), '--agent', 'step-5', '--output-file', scratchDir, 'ping'],
      { env: envBase, timeout: 10000 }
    )
    assert.match(r3.stderr, /--output-file rejected/)

    // 4. Legitimate nested path inside scratchDir MUST succeed
    const goodPath = path.join(scratchDir, 'nested', 'ok.md')
    const r4 = await execFileAsync(
      process.execPath,
      [path.join(BIN_DIR, 'sa-worker'), '--agent', 'step-5', '--output-file', goodPath, 'ping'],
      { env: envBase, timeout: 10000 }
    )
    assert.match(r4.stderr, /saved_output=/)
    assert.ok(fs.readFileSync(goodPath, 'utf8').trim().length > 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('P1-1, P1-4, P2-3: DSML stream suppression, parseSaWorkerMetadata ·默认 override, and heredoc trailing command validation', () => {
  // P1-1: Prose followed by DSML must NOT leak into reply stream
  const s1 = extractPartialReplyStream('让我先检查仓库 <｜DSML｜invoke name="bash"><｜DSML｜parameter name="command">ls</｜DSML｜parameter>')
  assert.equal(s1.phase, 'planning_bash')
  assert.equal(s1.content, '')

  const s2 = extractPartialReplyStream('正在分析 <｜DSML｜function_calls>')
  assert.equal(s2.phase, 'thinking')
  assert.equal(s2.content, '')

  const s3 = extractPartialReplyStream('正常回复不含协议标签')
  assert.equal(s3.phase, 'reply')
  assert.equal(s3.content, '正常回复不含协议标签')

  // P1-4: parseSaWorkerMetadata replaces ·默认 fallback with live runtime model
  const meta = parseSaWorkerMetadata(
    '[sa-worker] agent=claude-code (Claude Code, vendor=anthropic, mode=plan, effort=medium, model=claude-opus-5-5·默认)\n模型已就绪: claude-sonnet-4-5-20250929\n'
  )
  assert.equal(meta.modelUsed, 'claude-sonnet-4-5-20250929')

  // P2-3: Heredoc allowlist blocks chained commands after delimiter or on first line
  const pureHeredoc = validateDispatcherCommand("cat <<'EOF' > $SA_MEMORY_FILE\n# Notes\nhello\nEOF")
  assert.equal(pureHeredoc.ok, true)

  const chainedAfterHeredoc = validateDispatcherCommand(
    "cat <<'EOF' > $SA_MEMORY_FILE\n# Notes\nEOF\nrm -rf src"
  )
  assert.equal(chainedAfterHeredoc.ok, false)

  const chainedFirstLine = validateDispatcherCommand(
    "cat <<'EOF' > $SA_MEMORY_FILE && rm -rf src\nhi\nEOF"
  )
  assert.equal(chainedFirstLine.ok, false)
})

test('P1-3: runDecisionModel (local-http & nemotron-api) enforces excludeVendors', async () => {
  const roster = [
    { id: 'claude-code', vendor: 'anthropic', available: true, depleted: false, remainingPct: 90, roles: ['review', 'implement'] },
    { id: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, roles: ['review', 'implement'] }
  ]
  let sentCandidates = null
  const res = await runDecisionModel({
    backend: 'local-http',
    role: 'review',
    repo: 'demo',
    roster,
    excludeVendors: ['anthropic'],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      sentCandidates = body.candidates
      // Even if remote model tries to pick excluded claude-code, allowedIds must reject it
      return {
        ok: true,
        json: async () => ({ agentId: 'claude-code', confidence: 0.99 })
      }
    }
  })
  assert.deepEqual(
    sentCandidates.map((c) => c.id),
    ['codex'],
    'excluded vendor must not be offered to decision backend'
  )
  assert.equal(res.chosen?.agentId, 'codex', 'excluded vendor must never be selected')
})

test('P1-5: CPU watchdog stays active after short-lived child exits and cpuSec drops then resumes', async () => {
  const samples = [
    { procCount: 2, cpuSec: 5.0, latestMtimeMs: 1000 },
    { procCount: 1, cpuSec: 0.2, latestMtimeMs: 1000 }, // child exited, cpuSec dropped
    { procCount: 2, cpuSec: 0.9, latestMtimeMs: 1000 }, // new child working below old peak
    { procCount: 2, cpuSec: 1.6, latestMtimeMs: 1000 }
  ]
  let idx = 0
  const res = await runFreehandBash({
    command: 'sleep 0.35 && echo alive_ok',
    cwd: os.tmpdir(),
    timeoutSec: 5,
    idleTimeoutMs: 220,
    watchdogIntervalMs: 60,
    activityProbeImpl: async () => {
      const n = idx++
      if (n < samples.length) return samples[n]
      return { procCount: 2, cpuSec: 1.6 + (n - samples.length + 1) * 0.7, latestMtimeMs: 1000 }
    }
  })
  assert.equal(res.ok, true, `expected watchdog to stay alive after cpuSec drop, got: ${res.output}`)
  assert.match(res.output, /alive_ok/)
})

test('P1-6: sa-fleet stops flag parsing after command begins', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(BIN_DIR, 'sa-fleet'), '--host', 'local', 'echo', 'hello', '-l', '--help'],
    { timeout: 10000 }
  )
  assert.match(stdout, /hello -l --help/)
  assert.doesNotMatch(stdout, /Usage: sa-fleet/)
})

test('P2-1: matchProjectForWorktreePath enforces path separator boundary', () => {
  const tmp = mkTmp('brief-boundary-')
  const storePath = path.join(tmp, 'projects.json')
  try {
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        projects: [{ id: 'p-foo', name: 'Foo', repoPaths: ['/workspace/foo'], keywords: [] }]
      })
    )
    assert.equal(matchProjectForWorktreePath('/workspace/foo', storePath)?.id, 'p-foo')
    assert.equal(matchProjectForWorktreePath('/workspace/foo/sub', storePath)?.id, 'p-foo')
    assert.equal(matchProjectForWorktreePath('/workspace/foo-bar', storePath), null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R2 P0-1 & P2-3: handoff-inbox blocks symlinks, quarantines oversized files, recovers stale .processing, and preserves payload.title', async () => {
  const tmp = mkTmp('r2-inbox-')
  const outsideFile = path.join(tmp, 'secret-outside.json')
  fs.writeFileSync(outsideFile, JSON.stringify({ prompt: 'LEAKED_FROM_OUTSIDE_SYMLINK', title: 'Evil' }))

  const inboxDir = path.join(tmp, 'handoff-inbox')
  fs.mkdirSync(inboxDir, { recursive: true })

  // 1. Symlink payload MUST be unlinked and NEVER read/dispatched
  fs.symlinkSync(outsideFile, path.join(inboxDir, '01-symlink.json'))
  // 2. Oversized file (>256 KiB) MUST be quarantined to failed/
  fs.writeFileSync(path.join(inboxDir, '02-huge.json'), JSON.stringify({ prompt: 'x'.repeat(270 * 1024) }))
  // 3. Stale .processing.<pid> file (>stale threshold) MUST be recovered and processed
  const stalePath = path.join(inboxDir, '03-stale.json.processing.99999')
  fs.writeFileSync(stalePath, JSON.stringify({ prompt: 'recovered prompt body', title: 'Custom Handoff Title' }))
  const pastTime = new Date(Date.now() - 10 * 60 * 1000)
  fs.utimesSync(stalePath, pastTime, pastTime)

  const panelHandlers = new Map()
  const orcaMock = {
    panels: {
      handle: (name, fn) => {
        panelHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: () => {}
    },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    settings: { get: async () => undefined, onDidChange: () => ({ dispose() {} }) },
    statusBar: { set: async () => {} },
    host: { call: async () => ({}) }
  }

  const rt = createWorkerRuntime(orcaMock, {
    disablePoller: true,
    superAgentStorePath: path.join(tmp, 'missions.json'),
    projectStorePath: path.join(tmp, 'projects.json'),
    briefsDir: path.join(tmp, 'briefs'),
    memfwVaultRoot: path.join(tmp, 'empty-vault'),
    supervisorThreadsPath: path.join(tmp, 'threads.json'),
    supervisorChatOptions: {
      threadsBaseDir: path.join(tmp, 'threads'),
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: '{"action":"reply","content":"ok"}' } }] })
      })
    },
    handoffInboxDir: inboxDir,
    staleHandoffProcessingMs: 60_000
  })

  try {
    await rt.start()
    const count = await rt.drainHandoffInbox()
    assert.equal(count, 1, 'only the recovered regular payload should be dispatched')
    assert.equal(fs.existsSync(path.join(inboxDir, '01-symlink.json')), false, 'symlink must be removed')
    assert.equal(fs.existsSync(outsideFile), true, 'external symlink target must remain untouched')
    const failedFiles = fs.readdirSync(path.join(inboxDir, 'failed'))
    assert.ok(failedFiles.some((f) => f.includes('oversized')), 'oversized payload must be quarantined in failed/')

    const supSnap = await panelHandlers.get('supervisor.snapshot')({})
    const allTexts = (supSnap.threads || []).flatMap((t) => [t.title, t.lastPreview]).join(' ')
    assert.doesNotMatch(allTexts, /LEAKED_FROM_OUTSIDE_SYMLINK/)
    assert.ok(
      (supSnap.threads || []).some((t) => t.title === 'Custom Handoff Title'),
      'payload.title must be preserved on created thread'
    )
  } finally {
    await rt.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R2 P1-1 & P1-2: extendTurnTimeout works on running async workers and deleteThread does not recreate deleted folder on disk', async () => {
  const tmp = mkTmp('r2-async-')
  const threadsDir = path.join(tmp, 'threads')
  let extendCalls = 0
  let extenderRegistered = false
  let releaseWorker = null
  const workerGate = new Promise((resolve) => {
    releaseWorker = resolve
  })

    let brainCalls = 0
    const mgr = createSupervisorChatManager({
      storePath: path.join(tmp, 'threads.json'),
      threadsBaseDir: threadsDir,
      experiencePath: path.join(tmp, 'exp.jsonl'),
      playbookPath: path.join(tmp, 'pb.json'),
      asyncWorkers: true,
      superAgent: {
        getSnapshot: () => ({
          roster: [{ id: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 90, roles: ['research'] }],
          worktrees: [{ id: 'wt1', path: tmp, displayName: 'tmp-repo', focused: true }],
          policy: { confirmBeforeDispatch: 'off' }
        }),
        refreshEnvironment: async () => {}
      },
      diffStatReader: async () => '',
      bashRunner: async ({ signal, registerExtender }) => {
        registerExtender?.({
          extend: (sec) => {
            extendCalls += 1
            return { ok: true, addedSec: sec, maxSec: 1800 }
          }
        })
        extenderRegistered = true
        await Promise.race([
          workerGate,
          new Promise((resolve) => {
            if (signal?.aborted) return resolve()
            signal?.addEventListener('abort', resolve, { once: true })
          })
        ])
        return signal?.aborted
          ? { ok: false, cancelled: true, exitCode: 130, output: '', elapsedMs: 10 }
          : { ok: true, exitCode: 0, output: 'worker done', elapsedMs: 10 }
      },
      fetchImpl: async () => {
        brainCalls += 1
        const content =
          brainCalls === 1
            ? JSON.stringify({
                action: 'bash',
                label: 'slow-scan',
                command: 'sa-worker --role research --mode plan "scan repo"'
              })
            : JSON.stringify({ action: 'reply', content: '已派发后台扫描任务' })
        return {
          ok: true,
          headers: { get: () => 'application/json' },
          json: async () => ({ choices: [{ message: { content } }] })
        }
      }
    })

  try {
    const sent = await mgr.sendMessage({ text: 'scan repo in background', newThread: true })
    // Wait until Brain finishes dispatching reply, async job is running, and registerExtender has fired
    for (let i = 0; i < 60; i += 1) {
      const s = mgr.getSnapshot(sent.threadId)
      if (extenderRegistered && (s.activeJobs || []).length > 0 && s.activeThread.messages.at(-1)?.status === 'done') break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(mgr.getSnapshot(sent.threadId).activeJobs.length, 1)

    // P1-1: extendTurnTimeout MUST succeed even after Brain finished its dispatch turn
    const extRes = mgr.extendTurnTimeout(sent.threadId, 900)
    assert.equal(extRes.ok, true, extRes.error)
    assert.equal(extendCalls, 1)

    // P1-2: deleteThread while async job is running MUST NOT recreate ~/.conductor/threads/<id> on disk
    const threadFolder = path.join(threadsDir, sent.threadId)
    mgr.deleteThread(sent.threadId)
    releaseWorker()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(fs.existsSync(threadFolder), false, 'deleted thread folder must not be recreated by aborted async job')
  } finally {
    releaseWorker?.()
    mgr.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R2 P1-4 & P2-2: distill preserves human-promoted trusted rules, keeps trusted rules across 40-rule cap, and disables Qwen thinking', async () => {
  const tmp = mkTmp('r2-route-')
  const ledgerPath = path.join(tmp, 'exp.jsonl')
  const playbookPath = path.join(tmp, 'pb.json')
  try {
    // Seed 1 human-promoted trusted rule + 45 rejected/superseded historical entries
    const noiseRules = Array.from({ length: 45 }, (_, i) => ({
      id: `r_old_${i}`,
      role: 'debug',
      scope: 'global',
      repo: '*',
      agentId: 'codex',
      status: 'superseded',
      updatedAt: 1000 + i
    }))
    saveRoutingPlaybook(
      {
        engine: 'heuristic',
        sampleCount: 10,
        rules: [
          {
            id: 'rule_human_1',
            role: 'implement',
            scope: 'global',
            repo: '*',
            agentId: 'claude-code',
            model: '',
            effort: 'auto',
            status: 'trusted',
            promotedBy: 'human',
            promotedAt: 500,
            updatedAt: 500
          },
          ...noiseRules
        ]
      },
      { playbookPath }
    )

    // Record 4 verified codex runs for implement (which would normally auto-promote)
    for (let i = 0; i < 4; i += 1) {
      recordRoutingExperience(
        {
          role: 'implement',
          repo: '*',
          agentId: 'codex',
          ok: true,
          verified: true,
          verifierKind: 'test_pass',
          elapsedMs: 1200
        },
        { ledgerPath }
      )
    }

    let qwenBody = null
    let pipelineBody = null
    const res = await distillRoutingPlaybookWithLocalQwen({
      ledgerPath,
      playbookPath,
      qwen35bUrl: 'http://127.0.0.1:8091/v1/chat/completions',
      fetchImpl: async (url, init) => {
        const parsed = JSON.parse(init.body)
        if (String(url).includes(':8091')) {
          qwenBody = parsed
        } else if (!pipelineBody) {
          pipelineBody = parsed
        }
        return { ok: false }
      }
    })
    assert.equal(res.ok, true)
    assert.deepEqual(qwenBody?.chat_template_kwargs, { enable_thinking: false })
    assert.ok(
      pipelineBody && (pipelineBody.think === false || pipelineBody.chat_template_kwargs?.enable_thinking === false),
      'fallback local model pipeline must also disable thinking'
    )

    const rules = res.playbook.rules || []
    const humanRule = rules.find((r) => r.id === 'rule_human_1')
    assert.ok(humanRule, 'human-promoted trusted rule must survive the 40-rule cap')
    assert.equal(humanRule.status, 'trusted', 'human-promoted trusted rule must never be silently superseded')
    const codexImpl = rules.find((r) => r.role === 'implement' && r.agentId === 'codex')
    assert.ok(codexImpl)
    assert.equal(codexImpl.status, 'candidate', 'distilled alternative must stay candidate when human rule exists')
    assert.equal(rules.length, 40, 'rule cap must stay strictly at 40')

    // Edge case: trusted + candidates === 40 plus extra archived rules must NOT leak archived via slice(-0)
    const pbFullPath = path.join(tmp, 'pb-full.json')
    const trusted39 = Array.from({ length: 39 }, (_, i) => ({
      id: `r_trust_${i}`,
      role: `role_${i}`,
      scope: 'global',
      repo: '*',
      agentId: 'claude-code',
      status: 'trusted',
      promotedBy: 'human',
      updatedAt: 2000 + i
    }))
    const archived10 = Array.from({ length: 10 }, (_, i) => ({
      id: `r_arch_${i}`,
      role: 'debug',
      scope: 'global',
      repo: '*',
      agentId: 'codex',
      status: 'superseded',
      updatedAt: 1000 + i
    }))
    saveRoutingPlaybook(
      { engine: 'heuristic', sampleCount: 10, rules: [...trusted39, ...archived10] },
      { playbookPath: pbFullPath }
    )
    const resFull = await distillRoutingPlaybookWithLocalQwen({
      ledgerPath,
      playbookPath: pbFullPath,
      fetchImpl: async () => ({ ok: false })
    })
    assert.equal(resFull.ok, true)
    assert.equal(resFull.playbook.rules.length, 40, 'trusted + candidates === 40 must drop all archived (no slice(-0) leak)')
    assert.equal(
      resFull.playbook.rules.filter((r) => r.status === 'superseded').length,
      0,
      'archived rules must not leak back when 40 slots are full'
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R2 P1-5 & P2-1: readQuotaMap clamps out-of-range percents & zeroes expired reset windows; readThreadEvents caches and invalidates', () => {
  const tmp = mkTmp('r2-quota-')
  const snapPath = path.join(tmp, 'codexbar-snapshot.json')
  try {
    const now = Date.now()
    const pastIso = new Date(now - 3600_000).toISOString()
    const futureIso = new Date(now + 3600_000).toISOString()
    fs.writeFileSync(
      snapPath,
      JSON.stringify({
        updatedAt: new Date(now - 8 * 3600_000).toISOString(),
        providers: [
          {
            provider: 'claude',
            windows: [
              { role: 'primary', label: '5h', used_percent: 100, resets_at_utc: pastIso }
            ]
          },
          {
            provider: 'codex',
            windows: [
              { role: 'primary', label: '5h', used_percent: -10, resets_at_utc: futureIso },
              { role: 'secondary', label: 'weekly', used_percent: 145, resets_at_utc: futureIso }
            ]
          }
        ]
      })
    )
    const { map } = readQuotaMap(snapPath, now)
    assert.equal(map.get('claude').usedPct, 0, 'expired reset window must zero out stale 100%')
    assert.equal(map.get('claude').remainingPct, 100)
    assert.equal(map.get('codex').usedPct, 100, '>100% must clamp to 100')
    assert.equal(map.get('codex').remainingPct, 0)

    const formatted = formatCodexBarWindows(
      'codex',
      [{ role: 'primary', label: '5h', used_percent: -10, resets_at_utc: futureIso }],
      now
    )
    assert.equal(formatted[0].usedPct, 0)
    assert.equal(formatted[0].remainingPct, 100)

    // P2-1: readThreadEvents cache hit & invalidation on append
    const baseDir = path.join(tmp, 'ev-threads')
    appendThreadEvent('st_cache1', { type: 'turn.started', payload: { userText: 'a' } }, baseDir)
    const r1 = readThreadEvents('st_cache1', { baseDir, limit: 1 })
    const r2 = readThreadEvents('st_cache1', { baseDir, limit: 1 })
    assert.equal(r1.stats.turns, 1)
    assert.equal(r2.stats.turns, 1)
    appendThreadEvent('st_cache1', { type: 'step.completed', payload: { title: 's1' } }, baseDir)
    const r3 = readThreadEvents('st_cache1', { baseDir, limit: 1 })
    assert.equal(r3.stats.totalAll, 2)
    assert.equal(r3.stats.completedSteps, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
