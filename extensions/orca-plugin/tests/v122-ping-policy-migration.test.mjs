import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  DEFAULT_ROUTING_POLICY,
  DEFAULT_ROUTING_POLICY_COMMENT,
  POLICY_SCHEMA_VERSION,
  buildControlSocketHandlers,
  createSupervisorChatManager,
  ensureRoutingPolicyFile,
  loadRoutingPolicy,
  saveRoutingPolicy,
  startSupervisorControlSocket
} from '../worker/orchestrator/index.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_CTL_BIN = path.resolve(__dirname, '..', 'bin', 'sa-ctl')

function makeShortTmpDir(prefix = 'cond-v122-') {
  // Keep Unix socket path short for macOS sockaddr_un (104-byte limit)
  return fs.mkdtempSync(path.join('/tmp', prefix))
}

function makeTmpDir(prefix = 'cond-v122-pol-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('v12.2 ping & getSnapshot expose running background jobs even when activeAborts is empty (Plan A compatible)', async () => {
  const tmpDir = makeShortTmpDir()
  const repoDir = path.join(tmpDir, 'DemoRepo')
  const sockPath = path.join(tmpDir, 'ctl.sock')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# DemoRepo\n')

  let resolveBgJob
  const bgJobPromise = new Promise((r) => {
    resolveBgJob = r
  })

  let brainCalls = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'threads.json'),
    threadsBaseDir: path.join(tmpDir, 'threads'),
    experiencePath: path.join(tmpDir, 'exp.jsonl'),
    playbookPath: path.join(tmpDir, 'playbook.json'),
    datasetPath: path.join(tmpDir, 'dataset.jsonl'),
    memfwRecaller: null,
    externalSyncIntervalMs: 0,
    asyncWorkers: true,
    getFocusedWorkspace: () => ({ workspaceId: 'wt-v122', path: repoDir, project: 'DemoRepo', displayName: 'DemoRepo · main' }),
    superAgent: {
      getSnapshot: () => ({
        roster: [
          {
            id: 'claude',
            label: 'Claude',
            vendor: 'anthropic',
            available: true,
            depleted: false,
            remainingPct: 95,
            roles: ['implement', 'review']
          }
        ],
        worktrees: [{ id: 'wt-v122', displayName: 'DemoRepo · main', branch: 'main', path: repoDir }],
        projects: [],
        policy: { confirmBeforeDispatch: 'off' },
        circuitBreaker: { tripped: false }
      }),
      refreshEnvironment: async () => {}
    },
    diffStatReader: async () => '',
    bashRunner: async () => await bgJobPromise,
    fetchImpl: async () => {
      brainCalls += 1
      if (brainCalls === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    action: 'bash',
                    command: 'sa-worker --agent auto --role implement --effort low "long-running-claude-job"',
                    label: '长时后台任务'
                  })
                }
              }
            ]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'reply',
                  content: brainCalls === 2 ? '已派发后台异步任务，聊天保持解锁。' : '后台任务已完成。'
                })
              }
            }
          ]
        })
      }
    }
  })

  let socketServer = null
  const handlers = buildControlSocketHandlers({
    state: { version: '12.2.0-test' },
    resolvedControlSocketPath: sockPath,
    getControlSocketServer: () => socketServer,
    superAgent: { refreshEnvironment: async () => {} },
    supervisorChat: mgr,
    refreshOrcaContext: async () => {},
    safePanelPost: () => {}
  })

  try {
    socketServer = await startSupervisorControlSocket({ socketPath: sockPath, handlers })

    // 1. Dispatch a turn that spawns a background async job and immediately finishes foreground Brain turn
    const sent = await mgr.sendMessage({ text: '启动长时后台 worker' })
    for (let i = 0; i < 100; i += 1) {
      const s = mgr.getSnapshot(sent.threadId)
      if (!s.runningThreadIds.includes(sent.threadId) && s.activeJobs.length === 1) break
      await new Promise((r) => setTimeout(r, 15))
    }

    // 2. Verify getSnapshot() preserves Plan A UI unlock (runningThreadIds excludes threadId) while exposing active job telemetry
    const snap = mgr.getSnapshot(sent.threadId)
    assert.equal(snap.runningThreadIds.includes(sent.threadId), false, 'getSnapshot.runningThreadIds must stay empty for Plan A chat unlock')
    assert.deepEqual(snap.activeTurnThreadIds, [])
    assert.deepEqual(snap.activeJobThreadIds, [sent.threadId])
    assert.equal(snap.activeJobsCount, 1)
    assert.deepEqual(snap.busyThreadIds, [sent.threadId])

    // 3. Verify buildControlSocketHandlers().ping() sees the running background job
    const pingDirect = await handlers.ping()
    assert.equal(pingDirect.ok, true)
    assert.equal(pingDirect.busy, true)
    assert.equal(pingDirect.activeJobsCount, 1)
    assert.deepEqual(pingDirect.activeTurnThreadIds, [])
    assert.deepEqual(pingDirect.activeJobThreadIds, [sent.threadId])
    assert.deepEqual(pingDirect.runningThreadIds, [sent.threadId])

    // 4. Verify live bin/sa-ctl ping over Unix socket matches
    const { stdout: pingOut } = await execFileAsync(process.execPath, [SA_CTL_BIN, 'ping', '--socket', sockPath])
    const pingCli = JSON.parse(pingOut)
    assert.equal(pingCli.ok, true)
    assert.equal(pingCli.busy, true)
    assert.equal(pingCli.activeJobsCount, 1)
    assert.deepEqual(pingCli.activeJobThreadIds, [sent.threadId])
    assert.deepEqual(pingCli.runningThreadIds, [sent.threadId])

    // 5. Verify listThreads also reports background-job thread as running/busy
    const listed = await handlers.listThreads()
    assert.equal(listed.ok, true)
    assert.equal(listed.busy, true)
    assert.equal(listed.activeJobsCount, 1)
    assert.deepEqual(listed.activeJobThreadIds, [sent.threadId])
    assert.deepEqual(listed.runningThreadIds, [sent.threadId])

    // 6. Complete background job and wait for wakeup turn to settle -> ping reports idle
    resolveBgJob({ ok: true, exitCode: 0, output: 'worker done', elapsedMs: 1200 })
    for (let i = 0; i < 120; i += 1) {
      const s = mgr.getSnapshot(sent.threadId)
      if (s.activeJobsCount === 0 && s.busyThreadIds.length === 0 && s.activeThread.messages.some((m) => m.isAsyncWakeup && m.status === 'done')) {
        break
      }
      await new Promise((r) => setTimeout(r, 20))
    }

    const idlePing = await handlers.ping()
    assert.equal(idlePing.ok, true)
    assert.equal(idlePing.busy, false)
    assert.equal(idlePing.activeJobsCount, 0)
    assert.deepEqual(idlePing.activeJobThreadIds, [])
    assert.deepEqual(idlePing.activeTurnThreadIds, [])
    assert.deepEqual(idlePing.runningThreadIds, [])
  } finally {
    if (resolveBgJob) resolveBgJob({ ok: true, exitCode: 0, output: '', elapsedMs: 10 })
    if (socketServer) await socketServer.close()
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v12.2 legacy pre-v11.1 routing-policy.json auto-migrates confirmBeforeDispatch smart -> off with schema v2 and 0600 perms', () => {
  const tmpDir = makeTmpDir()
  try {
    assert.equal(POLICY_SCHEMA_VERSION, 2)
    assert.equal(DEFAULT_ROUTING_POLICY.policySchemaVersion, 2)
    assert.equal(DEFAULT_ROUTING_POLICY.confirmBeforeDispatch, 'off')
    assert.equal(DEFAULT_ROUTING_POLICY.confirmBeforeDispatchExplicit, false)

    // 1. Legacy untouched pre-v11.1 policy generated by ensureRoutingPolicyFile (exact default $comment, no updatedAt)
    const legacyPath = path.join(tmpDir, 'legacy-routing-policy.json')
    fs.writeFileSync(
      legacyPath,
      JSON.stringify(
        {
          $comment: DEFAULT_ROUTING_POLICY_COMMENT,
          autoPaused: false,
          maxConcurrentWorkers: 3,
          quotaHardStopPct: 88,
          confirmBeforeDispatch: 'smart',
          disabledVendors: ['xai'],
          roleBindings: { architect: 'claude' }
        },
        null,
        2
      ) + '\n',
      'utf8'
    )

    // Dry-run without persisting leaves file untouched on disk
    const dryMigrated = loadRoutingPolicy(legacyPath, { autoMigratePersist: false })
    assert.equal(dryMigrated.confirmBeforeDispatch, 'off')
    assert.equal(dryMigrated.policySchemaVersion, 2)
    assert.equal(dryMigrated.confirmBeforeDispatchExplicit, false)
    const rawBeforePersist = JSON.parse(fs.readFileSync(legacyPath, 'utf8'))
    assert.equal(rawBeforePersist.confirmBeforeDispatch, 'smart')
    assert.equal(rawBeforePersist.policySchemaVersion, undefined)

    // Default loadRoutingPolicy migrates and atomically persists with 0600 permissions
    const migrated = loadRoutingPolicy(legacyPath)
    assert.equal(migrated.confirmBeforeDispatch, 'off')
    assert.equal(migrated.policySchemaVersion, 2)
    assert.equal(migrated.confirmBeforeDispatchExplicit, false)
    assert.equal(migrated.quotaHardStopPct, 88)
    assert.equal(migrated.maxConcurrentWorkers, 3)
    assert.deepEqual(migrated.disabledVendors, ['xai'])
    assert.equal(migrated.roleBindings.architect, 'claude')

    const diskAfter = JSON.parse(fs.readFileSync(legacyPath, 'utf8'))
    assert.equal(diskAfter.policySchemaVersion, 2)
    assert.equal(diskAfter.confirmBeforeDispatch, 'off')
    assert.equal(diskAfter.confirmBeforeDispatchExplicit, false)
    assert.equal(fs.statSync(legacyPath).mode & 0o777, 0o600, 'migrated routing-policy.json must have 0600 perms')

    // 2. Synthetic minimal fixture without $comment is NOT overridden
    const syntheticPath = path.join(tmpDir, 'synthetic-policy.json')
    fs.writeFileSync(syntheticPath, JSON.stringify({ confirmBeforeDispatch: 'smart' }), 'utf8')
    const syntheticLoaded = loadRoutingPolicy(syntheticPath)
    assert.equal(syntheticLoaded.confirmBeforeDispatch, 'smart')
    assert.equal(JSON.parse(fs.readFileSync(syntheticPath, 'utf8')).confirmBeforeDispatch, 'smart')

    // 3a. Legacy file written by previous saveRoutingPolicy({ confirmBeforeDispatch: 'smart' })
    //     (had "explicit role bindings," $comment, no policySchemaVersion, no updatedAt) MUST preserve 'smart'
    const legacySavedPath = path.join(tmpDir, 'legacy-saved-policy.json')
    const legacySavedRaw =
      JSON.stringify(
        {
          $comment:
            'Conductor deterministic orchestrator policy: controls quota hard-stop gate, optional G11 fail-closed on unknown quota, cross-vendor review enforcement, explicit role bindings, and per-role model preference order.',
          confirmBeforeDispatch: 'smart',
          maxConcurrentWorkers: 2
        },
        null,
        2
      ) + '\n'
    fs.writeFileSync(legacySavedPath, legacySavedRaw, 'utf8')
    assert.equal(loadRoutingPolicy(legacySavedPath, { autoMigratePersist: false }).confirmBeforeDispatch, 'smart')
    const legacySavedLoaded = loadRoutingPolicy(legacySavedPath)
    assert.equal(legacySavedLoaded.confirmBeforeDispatch, 'smart')
    assert.equal(fs.readFileSync(legacySavedPath, 'utf8'), legacySavedRaw, 'legacy saved policy must remain untouched on disk')

    // 3b. Legacy file with default $comment AND updatedAt set MUST preserve 'smart'
    const stampedPath = path.join(tmpDir, 'stamped-policy.json')
    const stampedRaw =
      JSON.stringify(
        {
          $comment: DEFAULT_ROUTING_POLICY_COMMENT,
          confirmBeforeDispatch: 'smart',
          updatedAt: '2026-12-01T00:00:00Z'
        },
        null,
        2
      ) + '\n'
    fs.writeFileSync(stampedPath, stampedRaw, 'utf8')
    assert.equal(loadRoutingPolicy(stampedPath, { autoMigratePersist: false }).confirmBeforeDispatch, 'smart')
    const stampedLoaded = loadRoutingPolicy(stampedPath)
    assert.equal(stampedLoaded.confirmBeforeDispatch, 'smart')
    assert.equal(fs.readFileSync(stampedPath, 'utf8'), stampedRaw, 'stamped policy must remain untouched on disk')

    // 4. Manual $comment: 'manual' with confirmBeforeDispatch: 'smart' MUST preserve 'smart' (memory + disk)
    const manualPath = path.join(tmpDir, 'manual-policy.json')
    const manualRaw =
      JSON.stringify(
        {
          $comment: 'manual',
          confirmBeforeDispatch: 'smart'
        },
        null,
        2
      ) + '\n'
    fs.writeFileSync(manualPath, manualRaw, 'utf8')
    assert.equal(loadRoutingPolicy(manualPath, { autoMigratePersist: false }).confirmBeforeDispatch, 'smart')
    const manualLoaded = loadRoutingPolicy(manualPath)
    assert.equal(manualLoaded.confirmBeforeDispatch, 'smart')
    assert.equal(fs.readFileSync(manualPath, 'utf8'), manualRaw, 'manual policy must remain untouched on disk')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v12.2 explicit saveRoutingPolicy({ confirmBeforeDispatch: smart }) sets confirmBeforeDispatchExplicit and survives reloads', () => {
  const tmpDir = makeTmpDir()
  try {
    const policyPath = path.join(tmpDir, 'routing-policy.json')

    // Fresh ensureRoutingPolicyFile creates schema v2 with off + explicit=false + 0600
    const created = ensureRoutingPolicyFile(policyPath)
    assert.equal(created.created, true)
    assert.equal(fs.statSync(policyPath).mode & 0o777, 0o600)
    const initial = loadRoutingPolicy(policyPath)
    assert.equal(initial.policySchemaVersion, 2)
    assert.equal(initial.confirmBeforeDispatch, 'off')
    assert.equal(initial.confirmBeforeDispatchExplicit, false)

    // Explicit save to 'smart' locks confirmBeforeDispatchExplicit: true
    const saved = saveRoutingPolicy({ confirmBeforeDispatch: 'smart' }, policyPath)
    assert.equal(saved.policySchemaVersion, 2)
    assert.equal(saved.confirmBeforeDispatch, 'smart')
    assert.equal(saved.confirmBeforeDispatchExplicit, true)
    assert.equal(fs.statSync(policyPath).mode & 0o777, 0o600)

    // Reload preserves 'smart'
    const reloaded = loadRoutingPolicy(policyPath)
    assert.equal(reloaded.policySchemaVersion, 2)
    assert.equal(reloaded.confirmBeforeDispatch, 'smart')
    assert.equal(reloaded.confirmBeforeDispatchExplicit, true)

    // Subsequent unrelated patch preserves explicit 'smart' choice
    const patched = saveRoutingPolicy({ maxConcurrentWorkers: 4 }, policyPath)
    assert.equal(patched.maxConcurrentWorkers, 4)
    assert.equal(patched.confirmBeforeDispatch, 'smart')
    assert.equal(patched.confirmBeforeDispatchExplicit, true)
    assert.equal(patched.policySchemaVersion, 2)

    const reloadedAfterPatch = loadRoutingPolicy(policyPath)
    assert.equal(reloadedAfterPatch.confirmBeforeDispatch, 'smart')
    assert.equal(reloadedAfterPatch.confirmBeforeDispatchExplicit, true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
