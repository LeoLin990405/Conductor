import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createWorkerRuntime } from '../worker/main.mjs'
import { formatWorktreeDisplayName } from '../worker/orchestrator/super-agent.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

function makeTmpDir(prefix = 'sa-proj-scope-') {
  return fs.mkdtempSync(path.join('/tmp', prefix))
}

test('formatWorktreeDisplayName preserves repo name on feature branches and avoids double prefix', () => {
  assert.equal(
    formatWorktreeDisplayName({
      path: '/Users/example/Documents/memfw',
      rawName: 'feat/v084-p0-hardening-and-systemone-shadow',
      branch: 'feat/v084-p0-hardening-and-systemone-shadow',
      remoteRepoName: 'memfw'
    }),
    'memfw · feat/v084-p0-hardening-and-systemone-shadow'
  )

  assert.equal(
    formatWorktreeDisplayName({
      path: '/Users/example/Documents/memfw',
      rawName: 'memfw · feat/custom',
      branch: 'feat/custom',
      remoteRepoName: 'memfw'
    }),
    'memfw · feat/custom'
  )

  assert.equal(
    formatWorktreeDisplayName({
      path: '/Users/example/Documents/AlphaCN',
      rawName: 'main',
      branch: 'main',
      remoteRepoName: 'AlphaCN'
    }),
    'AlphaCN · main'
  )
})

test('getSnapshot prefers thread matching focused/preferred workspace over global threads[0]', () => {
  const tmpDir = makeTmpDir()
  const projA = path.join(tmpDir, 'AlphaCN')
  const projB = path.join(tmpDir, 'memfw')
  fs.mkdirSync(projA, { recursive: true })
  fs.mkdirSync(projB, { recursive: true })

  const superAgent = {
    getSnapshot: () => ({
      roster: [],
      worktrees: [
        { id: 'ws_a', path: projA, displayName: 'AlphaCN · main', repoId: 'repo_a', remoteRepoName: 'AlphaCN' },
        { id: 'ws_b', path: projB, displayName: 'memfw · feat/test', repoId: 'repo_b', remoteRepoName: 'memfw' }
      ],
      projects: [],
      policy: {},
      circuitBreaker: { tripped: false }
    }),
    refreshEnvironment: async () => {},
    stop: () => {}
  }

  let focused = { workspaceId: 'ws_a', path: projA, project: 'AlphaCN' }
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'super-threads.json'),
    threadsBaseDir: path.join(tmpDir, 'threads'),
    superAgent,
    getFocusedWorkspace: () => focused,
    memfwRecaller: null,
    externalSyncIntervalMs: 0
  })

  try {
    const tMemfw = mgr.makeNewThread({ worktreeSelector: `id:ws_b` })
    const tAlpha = mgr.makeNewThread({ worktreeSelector: `id:ws_a` })
    // tAlpha is threads[0] (most recently created)
    assert.equal(mgr.getSnapshot().activeThread.id, tAlpha.id)

    // When preferredWorktreePath points to memfw, getSnapshot(null) picks tMemfw, NOT tAlpha
    const snapB = mgr.getSnapshot(null, { preferredWorkspaceId: 'ws_b', preferredWorktreePath: projB })
    assert.equal(snapB.activeThread.id, tMemfw.id)

    // When focusedWorkspace switches to memfw, getSnapshot() picks tMemfw automatically
    focused = { workspaceId: 'ws_b', path: projB, project: 'memfw' }
    assert.equal(mgr.getSnapshot().activeThread.id, tMemfw.id)
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('openSuperWorkbench scopes to target project (auto-creates clean thread for new project) and routes threadId to its workspace', async () => {
  const tmpDir = makeTmpDir()
  const projA = path.join(tmpDir, 'AlphaCN')
  const projB = path.join(tmpDir, 'Conductor-dev')
  const projC = path.join(tmpDir, 'memfw')
  fs.mkdirSync(projA, { recursive: true })
  fs.mkdirSync(projB, { recursive: true })
  fs.mkdirSync(projC, { recursive: true })

  let focusedWsId = 'ws_a'
  const openedEditors = []
  const posted = []
  const panelHandlers = new Map()
  const noopDisp = () => ({ dispose: () => {} })
  const workspaces = [
    { id: 'ws_a', workspaceId: 'ws_a', path: projA, project: 'AlphaCN', branch: 'main', displayName: 'AlphaCN' },
    { id: 'ws_b', workspaceId: 'ws_b', path: projB, project: 'Conductor-dev', branch: 'main', displayName: 'Conductor-dev' },
    { id: 'ws_c', workspaceId: 'ws_c', path: projC, project: 'memfw', branch: 'feat/x', displayName: 'feat/x' }
  ]

  const orca = {
    host: {
      has: () => true,
      call: async (method, params) => {
        if (method === 'workspace.list') return { workspaces }
        if (method === 'workspace.readContext') {
          const cur = workspaces.find((w) => w.id === focusedWsId)
          return { workspace: cur }
        }
        if (method === 'workspace.open') {
          if (params?.workspaceId) focusedWsId = params.workspaceId
          return { ok: true }
        }
        if (method === 'editor.open') {
          openedEditors.push(params)
          return { opened: true }
        }
        return null
      }
    },
    panels: {
      handle: (name, fn) => {
        panelHandlers.set(name, fn)
        return { dispose: () => panelHandlers.delete(name) }
      },
      post: (event, payload) => {
        posted.push({ event, payload })
      }
    },
    commands: { register: noopDisp },
    events: { on: noopDisp },
    hooks: { on: noopDisp },
    statusBar: { setItem: async () => {} },
    settings: { get: async () => undefined, onDidChange: noopDisp }
  }

  const runtime = createWorkerRuntime(orca, {
    disablePoller: true,
    controlSocketPath: false,
    supervisorThreadsPath: path.join(tmpDir, 'super-threads.json'),
    superAgentStorePath: path.join(tmpDir, 'super-agent.json'),
    projectStorePath: path.join(tmpDir, 'projects.json'),
    briefsDir: path.join(tmpDir, 'briefs'),
    supervisorChatOptions: {
      threadsBaseDir: path.join(tmpDir, 'threads'),
      externalSyncIntervalMs: 0,
      memfwRecaller: null
    }
  })

  try {
    await runtime.start()
    const openWb = panelHandlers.get('conductor.workbench.open')
    const newTh = panelHandlers.get('supervisor.newThread')
    assert.ok(openWb && newTh)

    // 1. Create an existing thread in Project A (AlphaCN) and one in Project C (memfw)
    const aCreated = await newTh({ worktreeSelector: `path:${projA}` })
    const cCreated = await newTh({ worktreeSelector: `path:${projC}` })

    // 2. Focus Project B (Conductor-dev — has NO threads yet!) and open Super-Agent workbench
    focusedWsId = 'ws_b'
    const openB = await openWb({})
    assert.equal(openB.opened, true)
    assert.equal(openB.targetWorkspaceId, 'ws_b')
    assert.ok(openB.threadId, 'Project B must receive a dedicated threadId')
    assert.notEqual(openB.threadId, aCreated.thread.id, 'Project B must NEVER display Project A thread')
    assert.notEqual(openB.threadId, cCreated.thread.id, 'Project B must NEVER display Project C thread')

    // Re-opening Project B must reuse that exact Project B thread instead of spawning duplicates
    const openBAgain = await openWb({})
    assert.equal(openBAgain.threadId, openB.threadId)

    // 3. While focused on Project B, clicking Project C's (memfw) thread must open Project C's workspace!
    const openMemfwFromB = await openWb({ threadId: cCreated.thread.id })
    assert.equal(openMemfwFromB.opened, true)
    assert.equal(openMemfwFromB.workspaceId, 'ws_c', 'Clicking a memfw thread must open memfw workspace')
    assert.equal(openMemfwFromB.threadId, cCreated.thread.id)

    const selectEvents = posted.filter((p) => p.event === 'supervisor:selectThread')
    assert.ok(
      selectEvents.some((e) => e.payload?.threadId === cCreated.thread.id && e.payload?.targetWorkspaceId === 'ws_c'),
      'supervisor:selectThread must carry targetWorkspaceId scope'
    )
  } finally {
    await runtime.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
