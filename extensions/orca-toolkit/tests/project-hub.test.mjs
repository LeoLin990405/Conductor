import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  ARCHIVED_PROJECT_ID,
  DEFAULT_PROJECTS,
  addCustomProject,
  applyTriageBatch,
  assignSessionToProject,
  classifySession,
  discoverCodexProjectsFromThreads,
  exportProjectDigest,
  fetchRedactedCodexThreads,
  loadProjectHubStore,
  mergeOrcaReposIntoProjects,
  mountProjectToOrcaSidebar,
  resolveSidebarMountTarget,
  saveDigestToMemfw,
  syncAllProjectsToOrcaSidebar,
  triageUnassignedSessions
} from '../worker/project-hub.mjs'
import { resolveMemfwBinaries } from '../worker/memory-service.mjs'

test('classifySession unifies git worktrees, rescues Unknown location via keywords, and respects manual overrides', () => {
  const projects = DEFAULT_PROJECTS.map((p) =>
    p.id === 'conductor' ? { ...p, repoPaths: ['/tmp/conductor-wt'] } : p
  )

  // 1. Sibling git worktree path matches Conductor
  const c1 = classifySession(
    { key: 'orca:s1', source: 'orca', sessionId: 's1', cwd: '/tmp/conductor-wt/inbox-review', title: 'Audit' },
    projects,
    {}
  )
  assert.equal(c1.projectId, 'conductor')
  assert.equal(c1.reason, 'path')

  // 2. cwd-less Antigravity session rescued via title keyword
  const c2 = classifySession(
    { key: 'memfw:s2', source: 'memfw', sessionId: 's2', cwd: '', rawProject: 'outside-of-project', title: 'Orca Project Research' },
    projects,
    {}
  )
  assert.equal(c2.projectId, 'orca')
  assert.equal(c2.reason, 'keyword')

  // 3. Manual override wins over keyword
  const c3 = classifySession(
    { key: 'memfw:s2', source: 'memfw', sessionId: 's2', title: 'Orca Project Research' },
    projects,
    { 'memfw:s2': 'conductor' }
  )
  assert.equal(c3.projectId, 'conductor')
  assert.equal(c3.reason, 'manual')
})

test('addCustomProject and assignSessionToProject persist cleanly to temp store', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-hub-test-'))
  const storePath = path.join(tmpDir, 'project-hub.json')
  try {
    const added = addCustomProject({ name: 'PhD 申请', keywords: 'phd, lancaster', storePath })
    assert.equal(added.ok, true)
    assignSessionToProject({ sessionKey: 'memfw:abc', projectId: added.projectId, storePath })

    const loaded = loadProjectHubStore(storePath)
    assert.ok(loaded.projects.some((p) => p.id === added.projectId && p.keywords.includes('phd')))
    assert.equal(loaded.overrides['memfw:abc'], added.projectId)

    const merged = mergeOrcaReposIntoProjects(loaded.projects, [
      { name: 'dev-paradigm', path: '/tmp/workspace/dev-paradigm' }
    ])
    assert.ok(merged.some((p) => p.name === 'dev-paradigm'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('applyTriageBatch archives non-dev items, assigns existing projects, and creates new projects atomically', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-hub-triage-'))
  const storePath = path.join(tmpDir, 'project-hub.json')
  try {
    const res = applyTriageBatch({
      storePath,
      items: [
        { sessionKey: 'memfw:course1', action: 'archive' },
        { sessionKey: 'memfw:cond1', action: 'assign', projectId: 'conductor' },
        { sessionKey: 'memfw:new1', action: 'new_project', newProjectName: 'LiveDub', newProjectKeywords: ['livedub', 'subtitle'] }
      ]
    })
    assert.equal(res.archived, 1)
    assert.equal(res.assigned, 2)
    assert.equal(res.createdProjects, 1)

    const loaded = loadProjectHubStore(storePath)
    assert.equal(classifySession({ key: 'memfw:course1' }, loaded.projects, loaded.overrides).projectId, ARCHIVED_PROJECT_ID)
    assert.equal(classifySession({ key: 'memfw:cond1' }, loaded.projects, loaded.overrides).projectId, 'conductor')
    assert.equal(classifySession({ key: 'memfw:new1' }, loaded.projects, loaded.overrides).projectId, 'livedub')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('triageUnassignedSessions parses AI JSON suggestions and falls back cleanly on bridge failure', async () => {
  const sessions = [
    { key: 'memfw:s1', app: 'antigravity', title: 'Online PhD Programs US And UK', snippet: 'essay discussion' },
    { key: 'memfw:s2', app: 'claude', title: 'LiveDub Whisper pipeline', snippet: 'subtitle sync' },
    { key: 'memfw:s3', app: 'codex', title: 'Fix conductor queue', snippet: '' }
  ]

  // 1. Happy LLM path (also verifies invalid projectId downgrades safely to keep)
  const llmRes = await triageUnassignedSessions({
    sessions,
    projects: DEFAULT_PROJECTS,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [
                  { idx: 0, action: 'archive', reason: '非开发学术讨论' },
                  { idx: 1, action: 'new_project', newProjectName: 'LiveDub', newProjectKeywords: ['livedub'], reason: '独立开发项目' },
                  { idx: 2, action: 'assign', projectId: 'nonexistent-id', reason: 'bad id' }
                ]
              })
            }
          }
        ]
      })
    })
  })
  assert.equal(llmRes.source, 'llm')
  assert.equal(llmRes.suggestions[0].action, 'archive')
  assert.equal(llmRes.suggestions[1].action, 'new_project')
  assert.equal(llmRes.suggestions[1].newProjectName, 'LiveDub')
  assert.equal(llmRes.suggestions[2].action, 'keep')

  // 2. Fault path: bridge unreachable -> heuristic fallback classifies PhD as archive cleanly
  const fbRes = await triageUnassignedSessions({
    sessions,
    projects: DEFAULT_PROJECTS,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    }
  })
  assert.equal(fbRes.source, 'heuristic')
  assert.equal(fbRes.suggestions[0].action, 'archive')
})

test('exportProjectDigest synthesizes Markdown (with offline fallback) and saveDigestToMemfw persists it', async () => {
  const sessions = [
    { key: 'memfw:a', source: 'orca', app: 'codex', title: 'Add auto-scheduler', snippet: 'Implemented FIFO queue', updatedAt: '2026-12-14' },
    { key: 'memfw:b', source: 'orca', app: 'claude', title: 'Review failover', snippet: 'Verified cross-vendor retry', updatedAt: '2026-12-14' }
  ]

  // LLM success
  const llmDig = await exportProjectDigest({
    projectName: 'Conductor',
    sessions,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '### 已完成与里程碑\n- 自动调度队列上线\n\n### 关键架构决策与踩坑\n- 跨厂换厂重试避免死循环' } }]
      })
    })
  })
  assert.equal(llmDig.ok, true)
  assert.equal(llmDig.source, 'llm')
  assert.match(llmDig.markdown, /自动调度队列上线/)

  // Offline fallback
  const fbDig = await exportProjectDigest({
    projectName: 'Conductor',
    sessions,
    fetchImpl: async () => {
      throw new Error('offline')
    }
  })
  assert.equal(fbDig.ok, true)
  assert.equal(fbDig.source, 'fallback')
  assert.match(fbDig.markdown, /Add auto-scheduler/)

  // Save to memfw via injected runner
  const savedCalls = []
  const saveRes = await saveDigestToMemfw({
    projectName: 'Conductor',
    markdown: llmDig.markdown,
    memfwAddRunner: async (payload) => savedCalls.push(payload)
  })
  assert.equal(saveRes.ok, true)
  assert.equal(savedCalls.length, 1)
  assert.match(savedCalls[0].title, /\[项目总览\] Conductor/)
})

test('mountProjectToOrcaSidebar mounts Git repos cleanly and materializes managed topic folders with context docs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sidebar-mount-'))
  const gitRepo = path.join(tmpDir, 'my-git-repo')
  const projectsRoot = path.join(tmpDir, 'Orca-Projects')
  const briefsDir = path.join(tmpDir, 'briefs')
  const storePath = path.join(tmpDir, 'project-hub.json')
  fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true })
  fs.mkdirSync(briefsDir, { recursive: true })
  fs.writeFileSync(path.join(briefsDir, 'homelab.md'), '# Homelab Brief\nTailscale + CrossDesk ready.\n', 'utf8')

  const orcaCalls = []
  const fakeOrca = async (args) => {
    orcaCalls.push(args)
    return { ok: true }
  }

  try {
    // 1. Real Git repo mounts as kind=git without dirtying working tree
    const gitTarget = resolveSidebarMountTarget({ id: 'my-git', name: 'My Git', repoPaths: [gitRepo] }, { projectsRoot })
    assert.equal(gitTarget.kind, 'git')
    assert.equal(gitTarget.managed, false)

    const rGit = await mountProjectToOrcaSidebar({
      project: { id: 'my-git', name: 'My Git', repoPaths: [gitRepo], keywords: ['git'] },
      sessions: [{ app: 'codex', title: 'Fix bug' }],
      projectsRoot,
      briefsDir,
      storePath,
      orcaRunner: fakeOrca
    })
    assert.equal(rGit.ok, true)
    assert.equal(rGit.kind, 'git')
    assert.equal(fs.existsSync(path.join(gitRepo, 'HISTORY_DIGEST.md')), false)
    assert.ok(orcaCalls.some((a) => a[0] === 'repo' && a[1] === 'add' && a.includes('git')))

    // 2. Pure topic project (no git repo) creates ~/Orca-Projects/homelab with synced brief, history & AGENTS.md
    const rTopic = await mountProjectToOrcaSidebar({
      project: { id: 'homelab', name: 'Homelab 运维', repoPaths: [], keywords: ['tailscale', 'mac-mini'] },
      sessions: [{ app: 'dsh', title: 'M4a SSH 检查', updatedAt: '2026-12-14', snippet: 'Tailscale OK' }],
      projectsRoot,
      briefsDir,
      storePath,
      orcaRunner: fakeOrca
    })
    assert.equal(rTopic.ok, true)
    assert.equal(rTopic.kind, 'folder')
    assert.equal(rTopic.managed, true)
    assert.match(fs.readFileSync(path.join(rTopic.targetPath, 'PROJECT_BRIEF.md'), 'utf8'), /Tailscale \+ CrossDesk ready/)
    assert.match(fs.readFileSync(path.join(rTopic.targetPath, 'HISTORY_DIGEST.md'), 'utf8'), /M4a SSH 检查/)
    assert.match(fs.readFileSync(path.join(rTopic.targetPath, 'AGENTS.md'), 'utf8'), /Homelab 运维/)

    // 3. Batch sync mounts active real projects and skips unassigned / archived
    const batchRes = await syncAllProjectsToOrcaSidebar({
      projects: [
        { id: 'homelab', name: 'Homelab 运维', repoPaths: [], sessionCount: 1, sessions: [] },
        { id: 'unassigned', name: '待归类', repoPaths: [], sessionCount: 5, sessions: [] },
        { id: ARCHIVED_PROJECT_ID, name: '已归档', repoPaths: [], sessionCount: 3, sessions: [] }
      ],
      projectsRoot,
      briefsDir,
      storePath,
      orcaRunner: fakeOrca
    })
    assert.equal(batchRes.total, 1)
    assert.equal(batchRes.mountedCount, 1)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('fetchRedactedCodexThreads redacts secrets and discoverCodexProjectsFromThreads promotes real project dirs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), '.conductor-test-codex-'))
  const projDir = path.join(tmpDir, 'https-github-com-acme-demo-app')
  fs.mkdirSync(projDir, { recursive: true })
  const dbPath = path.join(tmpDir, 'state_5.sqlite')
  const { memfwPython } = resolveMemfwBinaries()
  try {
    execFileSync(memfwPython, [
      '-c',
      `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("""
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  first_user_message TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'vscode',
  git_branch TEXT,
  git_origin_url TEXT,
  updated_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0
)
""")
rows = [
  ('codex-t1', sys.argv[2], '', 'Debug demo-app using key sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890', 'vscode', 'main', '', 1797200000, 0),
  ('codex-t2', sys.argv[2], 'Add tests to demo-app', 'Run pytest', 'vscode', 'main', '', 1797200100, 0),
  ('codex-t3', '/tmp', 'One-off temp chat', 'Quick question', 'cli', '', '', 1797200200, 0),
  ('codex-sub1', sys.argv[2], '', '', '{"subagent":{"thread_spawn":{"parent_thread_id":"codex-t1"}}}', 'main', '', 1797200300, 0),
  ('codex-empty', sys.argv[2], '', '', 'vscode', 'main', '', 1797200400, 0)
]
conn.executemany('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)', rows)
conn.commit()
conn.close()
      `,
      dbPath,
      projDir
    ])

    const threads = await fetchRedactedCodexThreads({ dbPath, limit: 20 })
    assert.equal(threads.length, 3)
    const t1 = threads.find((t) => t.sessionId === 'codex-t1')
    assert.ok(t1)
    assert.equal(t1.app, 'codex')
    assert.ok(t1.resumeCommand.includes("codex resume 'codex-t1'"))
    assert.ok(!t1.title.includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890'), 'secret must be redacted')

    const discovered = discoverCodexProjectsFromThreads(DEFAULT_PROJECTS, threads, { minThreads: 2 })
    const demoProj = discovered.find((p) => p.name === 'demo-app')
    assert.ok(demoProj, 'real Codex project dir with >=2 threads should be auto-promoted')
    assert.equal(demoProj.autoDiscoveredFrom, 'codex')
    assert.equal(classifySession(t1, discovered, {}).projectId, demoProj.id)

    const tempChat = threads.find((t) => t.sessionId === 'codex-t3')
    assert.equal(classifySession(tempChat, discovered, {}).projectId, 'unassigned')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
