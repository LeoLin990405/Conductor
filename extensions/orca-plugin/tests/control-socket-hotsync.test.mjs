import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { createWorkerRuntime } from '../worker/main.mjs'
import { saveThreadsSync } from '../worker/orchestrator/chat-store.mjs'
import {
  ALLOWED_CONTROL_METHODS,
  callSupervisorControlSocket,
  startSupervisorControlSocket
} from '../worker/orchestrator/control-socket.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_CTL_BIN = path.resolve(__dirname, '..', 'bin', 'sa-ctl')

function makeShortTmpDir(prefix = 'sa-ctl-') {
  // Keep Unix socket paths well below macOS 104-byte sockaddr_un limit
  return fs.mkdtempSync(path.join('/tmp', prefix))
}

function makeFakeSuperAgent() {
  return {
    getSnapshot: () => ({
      roster: [],
      worktrees: [{ id: 'wt_demo', path: '/tmp', displayName: 'tmp · main', project: 'tmp', branch: 'main' }],
      projects: [],
      policy: {},
      circuitBreaker: { tripped: false }
    }),
    refreshEnvironment: async () => {},
    updateRoutingPolicy: async () => {},
    startAsyncBriefScheduler: () => {},
    stop: () => {}
  }
}

function makeFakeOrca() {
  const posted = []
  const noopDisp = () => ({ dispose: () => {} })
  return {
    posted,
    host: {
      has: () => false,
      call: async () => null
    },
    panels: {
      handle: noopDisp,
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
}

test('control-socket enforces 0o600 perms, strict allowlist, payload cap, and clean unlink', async () => {
  const tmpDir = makeShortTmpDir()
  const sockPath = path.join(tmpDir, 'ctl.sock')
  try {
    const server = await startSupervisorControlSocket({
      socketPath: sockPath,
      maxLineBytes: 512,
      handlers: {
        ping: async () => ({ ok: true, pong: 42 }),
        listThreads: async () => ({ ok: true, threads: [] })
      }
    })
    try {
      const mode = fs.statSync(sockPath).mode & 0o777
      assert.equal(mode, 0o600, 'Unix socket must be user-private 0o600')

      assert.ok(ALLOWED_CONTROL_METHODS.includes('ping'))
      assert.ok(ALLOWED_CONTROL_METHODS.includes('send'))

      const pong = await callSupervisorControlSocket({ socketPath: sockPath, method: 'ping' })
      assert.equal(pong.ok, true)
      assert.equal(pong.result.pong, 42)

      const blocked = await callSupervisorControlSocket({ socketPath: sockPath, method: 'execShell' })
      assert.equal(blocked.ok, false)
      assert.equal(blocked.error.code, 'METHOD_NOT_ALLOWED')

      const oversized = await callSupervisorControlSocket({
        socketPath: sockPath,
        method: 'ping',
        params: { blob: 'x'.repeat(1024) }
      })
      assert.equal(oversized.ok, false)
      assert.equal(oversized.error.code, 'PAYLOAD_TOO_LARGE')
    } finally {
      await server.close()
    }

    assert.equal(fs.existsSync(sockPath), false, 'close() must unlink socket file')

    const offline = await callSupervisorControlSocket({ socketPath: sockPath, method: 'ping' })
    assert.equal(offline.ok, false)
    assert.equal(offline.error.code, 'ORCA_NOT_RUNNING')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('control-socket cleans up stale dead socket and refuses to clobber non-socket files', async () => {
  const tmpDir = makeShortTmpDir()
  const staleSock = path.join(tmpDir, 'stale.sock')
  const regularFile = path.join(tmpDir, 'not-a-socket.txt')
  try {
    // 1. Create a real dead Unix socket file (listen then destroy without unlinking)
    await new Promise((resolve, reject) => {
      const dummy = net.createServer()
      dummy.once('error', reject)
      dummy.listen(staleSock, () => {
        // Detach unlink by renaming? No, node unlinks on close; simulate crash by closing fd or duplicating
        // Easier: create second listener in child or just verify socket after bind & close?
        // Actually net.Server.close() unlinks on Unix, so create a dead socket via python3 one-liner
        dummy.close(() => resolve())
      })
    })
    await execFileAsync('python3', [
      '-c',
      `import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()`,
      staleSock
    ])
    assert.equal(fs.lstatSync(staleSock).isSocket(), true)

    const server = await startSupervisorControlSocket({
      socketPath: staleSock,
      handlers: { ping: async () => ({ ok: true, recovered: true }) }
    })
    try {
      const res = await callSupervisorControlSocket({ socketPath: staleSock, method: 'ping' })
      assert.equal(res.ok, true)
      assert.equal(res.result.recovered, true)
    } finally {
      await server.close()
    }

    // 2. Regular file must never be overwritten
    fs.writeFileSync(regularFile, 'keep-me', 'utf8')
    await assert.rejects(
      () => startSupervisorControlSocket({ socketPath: regularFile, handlers: {} }),
      /non-socket/
    )
    assert.equal(fs.readFileSync(regularFile, 'utf8'), 'keep-me')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('createWorkerRuntime + bin/sa-ctl dispatches live into runtime and pushes supervisor:update to Orca UI', async () => {
  const tmpDir = makeShortTmpDir()
  const sockPath = path.join(tmpDir, 'worker.sock')
  const threadsPath = path.join(tmpDir, 'super-threads.json')
  const orca = makeFakeOrca()
  const runtime = createWorkerRuntime(orca, {
    disablePoller: true,
    controlSocketPath: sockPath,
    supervisorThreadsPath: threadsPath,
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
    assert.equal(fs.statSync(sockPath).mode & 0o777, 0o600)

    const { stdout: pingOut } = await execFileAsync(process.execPath, [SA_CTL_BIN, 'ping', '--socket', sockPath])
    const ping = JSON.parse(pingOut)
    assert.equal(ping.ok, true)
    assert.equal(ping.pid, process.pid)

    const { stdout: newOut } = await execFileAsync(process.execPath, [
      SA_CTL_BIN,
      'new',
      '--worktree',
      tmpDir,
      '--async',
      '--socket',
      sockPath
    ])
    const created = JSON.parse(newOut)
    assert.equal(created.ok, true)
    assert.match(created.threadId, /^st_/)

    const { stdout: listOut } = await execFileAsync(process.execPath, [
      SA_CTL_BIN,
      'threads',
      '--json',
      '--socket',
      sockPath
    ])
    const listed = JSON.parse(listOut)
    assert.equal(listed.ok, true)
    assert.ok(listed.threads.some((t) => t.id === created.threadId))

    // Verify Orca UI panel received a live supervisor:update push containing the new thread
    const uiUpdates = orca.posted.filter((p) => p.event === 'supervisor:update')
    assert.ok(uiUpdates.length >= 1)
    const lastPush = uiUpdates[uiUpdates.length - 1].payload
    assert.ok(lastPush.threads.some((t) => t.id === created.threadId))
  } finally {
    await runtime.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('syncExternalThreadsFromDisk merges external threads and protects active local turns and deletions', async () => {
  const tmpDir = makeShortTmpDir()
  const storePath = path.join(tmpDir, 'super-threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  const snapshots = []

  // Deferred fetch to keep one local Brain turn actively running while external disk write lands
  let releaseBrainTurn = null
  const slowFetch = () =>
    new Promise((resolve) => {
      releaseBrainTurn = () =>
        resolve({
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: 'local turn complete' } }]
          })
        })
    })

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent: makeFakeSuperAgent(),
    fetchImpl: slowFetch,
    memfwRecaller: null,
    externalSyncIntervalMs: 0,
    onChange: (snap) => snapshots.push(snap)
  })

  try {
    const localThread = mgr.makeNewThread({ worktreeSelector: `path:${tmpDir}` })
    const toDelete = mgr.makeNewThread({ worktreeSelector: `path:${tmpDir}` })
    mgr.deleteThread(toDelete.id)

    // Start an active in-flight turn on localThread
    await mgr.sendMessage({ threadId: localThread.id, text: 'hello local active turn' })
    const beforeCount = snapshots.length

    // Simulate an external CLI writing a brand-new thread + stale overwrite of localThread + resurrected deleted thread
    const now = Date.now() + 5000
    const externalThread = {
      id: 'st_external_cli_999',
      title: '外部 CLI 发起的巡检',
      createdAt: now - 1000,
      updatedAt: now,
      worktreeSelector: `path:${tmpDir}`,
      worktreePath: tmpDir,
      worktreeName: 'external-repo',
      brainId: 'deepseek-flash',
      messages: [
        { id: 'm_u_ext1', role: 'user', content: 'audit memfw', ts: now - 500 },
        { id: 'm_a_ext1', role: 'assistant', status: 'done', content: 'audit done', ts: now, delegations: [] }
      ]
    }
    const conflictingLocalOnDisk = {
      ...localThread,
      title: 'STALE_OVERWRITE_MUST_NOT_APPLY',
      updatedAt: now + 1000,
      messages: []
    }
    const staleDeletedOnDisk = {
      ...toDelete,
      updatedAt: toDelete.updatedAt // older than deletion timestamp
    }
    saveThreadsSync([externalThread, conflictingLocalOnDisk, staleDeletedOnDisk], storePath)
    // Bump mtime explicitly so fs timestamp resolution (1s on some FS) never hides the write
    const futureSec = Date.now() / 1000 + 10
    fs.utimesSync(storePath, futureSec, futureSec)

    const syncRes = mgr.syncExternalThreadsFromDisk({ notify: true })
    assert.equal(syncRes.synced, true)
    assert.equal(syncRes.added, 1)
    assert.equal(syncRes.updated, 0)
    assert.ok(snapshots.length > beforeCount, 'onChange must fire when external thread is merged')

    const snap = mgr.getSnapshot(externalThread.id)
    assert.ok(snap.threads.some((t) => t.id === externalThread.id), 'external thread must appear in snapshot')
    assert.equal(
      snap.threads.some((t) => t.id === toDelete.id),
      false,
      'recently deleted thread must not be resurrected'
    )
    const activeLocalSnap = mgr.getSnapshot(localThread.id).activeThread
    assert.notEqual(
      activeLocalSnap.title,
      'STALE_OVERWRITE_MUST_NOT_APPLY',
      'active local in-flight thread must NEVER be overwritten by disk sync'
    )
    assert.ok(activeLocalSnap.messages.length >= 2, 'active local turn messages must stay intact')
  } finally {
    if (releaseBrainTurn) releaseBrainTurn()
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
