import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  ensureLocalGitExclude,
  openWorkspaceCustomEditor,
  resolveWorkbenchTarget
} from '../worker/workbench-opener.mjs'

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' })
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' })
}

test('local git repo: opens relative .orca path, excludes locally in info/exclude, keeps git status clean', async () => {
  const root = makeTempDir('wb-git-repo-')
  const fakeHome = makeTempDir('wb-home-')
  try {
    initGitRepo(root)
    const calls = []
    const orca = {
      host: {
        has: () => true,
        call: async (method, params) => {
          calls.push({ method, params })
          if (method === 'workspace.list') {
            return {
              workspaces: [
                { id: 'folder:home', kind: 'folder', path: fakeHome, hostId: 'local' },
                { id: 'identity:repo-main', kind: 'worktree', path: root, hostId: 'local' }
              ]
            }
          }
          if (method === 'workspace.readContext') {
            return { workspaceId: 'identity:repo-main', path: root }
          }
          if (method === 'workspace.open') return { opened: true }
          if (method === 'editor.open') {
            assert.ok(!params.path.startsWith('/'), 'editor.open path must be workspace-relative')
            assert.equal(params.path, '.orca/super-agent.superagent')
            return { opened: true }
          }
          return null
        }
      }
    }

    const res1 = await openWorkspaceCustomEditor({
      orca,
      fileName: 'super-agent.superagent',
      homeRelativePath: '.conductor/super-agent.superagent',
      defaultContent: { kind: 'conductor-super-agent', version: 6 },
      homeDir: fakeHome,
      delayMs: 0
    })

    assert.equal(res1.ok, true)
    assert.equal(res1.opened, true)
    assert.equal(res1.workspaceId, 'identity:repo-main')
    assert.equal(res1.relativePath, '.orca/super-agent.superagent')
    assert.equal(res1.fallbackToHome, false)
    assert.equal(fs.existsSync(path.join(root, '.orca', 'super-agent.superagent')), true)

    // Verify git status is 100% clean (neither .orca/ nor .gitignore dirty)
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()
    assert.equal(status, '', `expected clean git status, got: ${status}`)

    // Verify workspace.open ran before editor.open
    const openIdx = calls.findIndex((c) => c.method === 'workspace.open')
    const editIdx = calls.findIndex((c) => c.method === 'editor.open')
    assert.ok(openIdx >= 0 && editIdx > openIdx)

    // Second call is idempotent on info/exclude (no duplicate .orca/ lines)
    const ex2 = await ensureLocalGitExclude(root)
    assert.equal(ex2.alreadyPresent, true)
    const excludeBody = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8')
    const matches = excludeBody.split(/\r?\n/).filter((l) => l.trim() === '.orca/')
    assert.equal(matches.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('linked git worktree: rev-parse --git-path info/exclude keeps worktree git status clean', async () => {
  const mainRepo = makeTempDir('wb-wt-main-')
  const wtDir = path.join(os.tmpdir(), `wb-wt-linked-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`)
  try {
    initGitRepo(mainRepo)
    execFileSync('git', ['worktree', 'add', '-b', 'feat-wb', wtDir], { cwd: mainRepo, stdio: 'pipe' })

    const ex = await ensureLocalGitExclude(wtDir)
    assert.equal(ex.applied, true)

    fs.mkdirSync(path.join(wtDir, '.orca'), { recursive: true })
    fs.writeFileSync(path.join(wtDir, '.orca', 'super-agent.superagent'), '{}\n', 'utf8')

    const status = execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' }).trim()
    assert.equal(status, '', `expected clean linked worktree git status, got: ${status}`)
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: mainRepo, stdio: 'pipe' })
    } catch {
      // ignore
    }
    fs.rmSync(wtDir, { recursive: true, force: true })
    fs.rmSync(mainRepo, { recursive: true, force: true })
  }
})

test('home folder workspace and remote SSH fallback resolve workspace-relative paths properly', () => {
  const fakeHome = makeTempDir('wb-res-home-')
  try {
    const workspaces = [
      { id: 'folder:home', kind: 'folder', path: fakeHome, hostId: 'local' },
      { id: 'ssh:nucbox:proj', kind: 'worktree', path: '/remote/only/proj', hostId: 'ssh:nucbox' }
    ]

    // Direct home workspace uses homeRelativePath without .orca/
    const tHome = resolveWorkbenchTarget({
      workspaces,
      targetWorkspaceId: 'folder:home',
      fileName: 'super-agent.superagent',
      homeRelativePath: '.conductor/super-agent.superagent',
      homeDir: fakeHome
    })
    assert.equal(tHome.workspaceId, 'folder:home')
    assert.equal(tHome.relativePath, '.conductor/super-agent.superagent')
    assert.equal(tHome.needsGitExclude, false)
    assert.equal(tHome.fallbackToHome, false)

    // Remote SSH workspace falls back cleanly to local ~ folder workspace
    const tRemote = resolveWorkbenchTarget({
      workspaces,
      targetWorkspaceId: 'ssh:nucbox:proj',
      fileName: 'super-agent.superagent',
      homeRelativePath: '.conductor/super-agent.superagent',
      homeDir: fakeHome
    })
    assert.equal(tRemote.workspaceId, 'folder:home')
    assert.equal(tRemote.relativePath, '.conductor/super-agent.superagent')
    assert.equal(tRemote.fallbackToHome, true)

    // Unfocused state falls back cleanly to local ~ folder workspace
    const tEmpty = resolveWorkbenchTarget({
      workspaces,
      focusedContext: null,
      fileName: 'memory-hub.memhub',
      homeRelativePath: '.local/share/memfw/memory-hub.memhub',
      homeDir: fakeHome
    })
    assert.equal(tEmpty.workspaceId, 'folder:home')
    assert.equal(tEmpty.relativePath, '.local/share/memfw/memory-hub.memhub')
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('retries editor.open once after workspace activation and surfaces real errors on failure', async () => {
  const fakeHome = makeTempDir('wb-retry-home-')
  try {
    let attempts = 0
    const orcaRetry = {
      host: {
        has: () => true,
        call: async (method) => {
          if (method === 'workspace.list') {
            return { workspaces: [{ id: 'folder:home', kind: 'folder', path: fakeHome, hostId: 'local' }] }
          }
          if (method === 'workspace.readContext') return { workspaceId: 'folder:home', path: fakeHome }
          if (method === 'workspace.open') return { opened: true }
          if (method === 'editor.open') {
            attempts += 1
            if (attempts === 1) throw new Error('window activating')
            return { opened: true }
          }
          return null
        }
      }
    }

    const okRes = await openWorkspaceCustomEditor({
      orca: orcaRetry,
      fileName: 'super-agent.superagent',
      homeRelativePath: '.conductor/super-agent.superagent',
      defaultContent: { kind: 'conductor-super-agent', version: 6 },
      homeDir: fakeHome,
      delayMs: 1
    })
    assert.equal(okRes.opened, true)
    assert.equal(attempts, 2)

    const orcaFail = {
      host: {
        has: () => true,
        call: async (method) => {
          if (method === 'workspace.list') {
            return { workspaces: [{ id: 'folder:home', kind: 'folder', path: fakeHome, hostId: 'local' }] }
          }
          if (method === 'workspace.readContext') return { workspaceId: 'folder:home', path: fakeHome }
          if (method === 'workspace.open') return { opened: true }
          if (method === 'editor.open') throw new Error('boom_invalid_params')
          return null
        }
      }
    }

    const failRes = await openWorkspaceCustomEditor({
      orca: orcaFail,
      fileName: 'super-agent.superagent',
      homeRelativePath: '.conductor/super-agent.superagent',
      defaultContent: { kind: 'conductor-super-agent', version: 6 },
      homeDir: fakeHome,
      delayMs: 1
    })
    assert.equal(failRes.ok, false)
    assert.equal(failRes.opened, false)
    assert.match(failRes.error, /boom_invalid_params/)
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})
