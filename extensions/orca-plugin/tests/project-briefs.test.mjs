import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  isLowSignalHandoff,
  listProjectsWithBriefs,
  readProjectBrief,
  refreshProjectBrief,
  registerLocalFolderProject
} from '../worker/knowledge/index.mjs'
import {
  buildQuotaAwareRoster,
  createSuperAgentManager,
  ensureRoutingPolicyFile,
  loadRoutingPolicy,
  saveRoutingPolicy
} from '../worker/orchestrator/super-agent.mjs'

test('registerLocalFolderProject handles non-GitHub plain folders and writes Project Hub', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-folder-'))
  const localApp = path.join(tmpDir, 'my-local-idea')
  fs.mkdirSync(localApp)
  const storePath = path.join(tmpDir, 'project-hub.json')
  const cmds = []

  try {
    const res = await registerLocalFolderProject({
      dirPath: localApp,
      name: '本地原型',
      keywords: 'prototype, idea',
      storePath,
      execRunner: async (bin, args) => {
        cmds.push([bin, ...args])
        return { stdout: '{"ok":true}', stderr: '' }
      }
    })
    assert.equal(res.ok, true)
    assert.equal(res.kind, 'folder')
    assert.equal(res.orcaRegistered, true)
    assert.ok(cmds[0].includes('--kind') && cmds[0].includes('folder'))

    const listed = listProjectsWithBriefs({ storePath, briefsDir: path.join(tmpDir, 'briefs') })
    assert.ok(listed.some((p) => p.name === '本地原型' && p.repoPaths.includes(localApp)))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('refreshProjectBrief builds idempotent async brief and Super-Agent injects it into root prompt', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-brief-'))
  const storePath = path.join(tmpDir, 'project-hub.json')
  const briefsDir = path.join(tmpDir, 'briefs')
  const missionsPath = path.join(tmpDir, 'missions.json')
  const policyPath = path.join(tmpDir, 'routing-policy.json')

  const sessions = [
    { session_id: 's1', app: 'antigravity', title: 'Conductor async brief design', project: 'outside-of-project' }
  ]

  try {
    const first = await refreshProjectBrief('conductor', {
      force: false,
      storePath,
      briefsDir,
      useLlm: false,
      memfwSessionsProvider: async () => sessions,
      handoffProvider: async (sid) =>
        `Redacted summary for ${sid}: decided to use deterministic scheduler in Conductor with CodexBar quota gates, cross-vendor review enforcement, and async project brief injection into Orca workers.`
    })
    assert.equal(first.ok, true)
    assert.equal(first.skipped, false)
    assert.ok(first.brief.content.includes('decided to use deterministic scheduler'))

    // Second call with identical sessions must skip (idempotent)
    const second = await refreshProjectBrief('conductor', {
      force: false,
      storePath,
      briefsDir,
      useLlm: false,
      memfwSessionsProvider: async () => sessions,
      handoffProvider: async () => 'should not be called'
    })
    assert.equal(second.ok, true)
    assert.equal(second.skipped, true)
    assert.equal(second.reason, 'up_to_date')

    // Verify Super-Agent reads brief from disk and injects into root prompt
    const prompts = []
    const mgr = createSuperAgentManager({
      storePath: missionsPath,
      policyPath,
      projectStorePath: storePath,
      briefsDir,
      memfwRunner: async () => ({ results: [] }),
      orcaRunner: async (args) => {
        if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex' }] }
        if (args[0] === 'agent' && args[1] === 'models') return { models: [] }
        if (args[0] === 'worktree' && args[1] === 'list') return { worktrees: [] }
        if (args[0] === 'agent' && args[1] === 'launch') {
          prompts.push(args[args.indexOf('--prompt') + 1])
          return { orcaSessionId: 'sess_brief_1' }
        }
        return {}
      }
    })
    try {
      const m = await mgr.startMission(
        { goal: 'Implement feature X', strategy: 'solo', projectId: 'conductor', useLlm: false, injectMemfw: true },
        { focusFirst: false }
      )
      assert.ok(m.projectBrief?.content)
      assert.ok(prompts[0].includes('异步项目简报'))
      assert.ok(prompts[0].includes('decided to use deterministic scheduler'))
    } finally {
      mgr.stop()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('routing policy enforces G11 failClosedOnUnknownQuota and creates editable policy template', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-policy-'))
  const policyPath = path.join(tmpDir, 'routing-policy.json')
  const snapPath = path.join(tmpDir, 'snap.json')
  fs.writeFileSync(
    snapPath,
    JSON.stringify({
      providers: [{ provider: 'codex', windows: [{ role: 'primary', used_percent: 5 }] }]
    }),
    'utf8'
  )

  try {
    const initRes = ensureRoutingPolicyFile(policyPath)
    assert.equal(initRes.created, true)
    const loaded = loadRoutingPolicy(policyPath)
    assert.equal(loaded.enforceCrossVendorReview, true)

    const { items } = buildQuotaAwareRoster({
      installedAgentIds: ['codex', 'dsh'],
      snapshotPath: snapPath,
      policy: { ...loaded, failClosedOnUnknownQuota: true }
    })
    const codex = items.find((x) => x.id === 'codex')
    const dsh = items.find((x) => x.id === 'dsh')
    assert.equal(codex.depleted, false)
    assert.equal(dsh.unknownBlocked, true)
    assert.equal(dsh.depleted, true)

    // Live policy patch persistence
    const patched = saveRoutingPolicy({ quotaHardStopPct: 80, enforceCrossVendorReview: false }, policyPath)
    assert.equal(patched.quotaHardStopPct, 80)
    assert.equal(patched.enforceCrossVendorReview, false)
    assert.equal(loadRoutingPolicy(policyPath).quotaHardStopPct, 80)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('isLowSignalHandoff rejects empty subagent transcripts and saveMissionToMemfw closes the memory loop', async () => {
  assert.equal(isLowSignalHandoff('# Handoff\n## Goal\n(no user message)\n**assistant**\nDone.'), true)
  assert.equal(
    isLowSignalHandoff(
      '# Handoff\n## Goal\nImplement deterministic Conductor routing policy with G11 unknown quota fail-closed and cross-vendor review gates across Orca worktrees.\n## Notes\nVerified 19 unit tests and live brief generation.'
    ),
    false
  )

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-memloop-'))
  const storePath = path.join(tmpDir, 'missions.json')
  const settled = []
  const savedMemories = []
  const mgr = createSuperAgentManager({
    storePath,
    memfwRunner: async () => ({ results: [] }),
    memfwAddRunner: async (entry) => savedMemories.push(entry),
    onMissionSettled: (m) => settled.push(m.id),
    orcaRunner: async (args) => {
      if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex' }] }
      if (args[0] === 'agent' && args[1] === 'models') return { models: [] }
      if (args[0] === 'worktree' && args[1] === 'list') return { worktrees: [] }
      if (args[0] === 'agent' && args[1] === 'launch') return { orcaSessionId: 'sess_loop_1' }
      if (args[0] === 'agent' && args[1] === 'show') return { state: 'idle', lastAssistantMessage: 'All tests passed.' }
      if (args[0] === 'agent' && args[1] === 'read') return { entries: [{ role: 'assistant', text: 'All tests passed.' }] }
      return {}
    }
  })

  try {
    const m = await mgr.startMission({ goal: 'Add caching', strategy: 'solo', useLlm: false, injectMemfw: false }, { focusFirst: false })
    m.tasks[0].startedAt = Date.now() - 10_000
    await mgr.tickMissions()
    assert.equal(m.status, 'done')
    assert.deepEqual(settled, [m.id])

    const saveRes = await mgr.saveMissionToMemfw(m.id)
    assert.equal(saveRes.ok, true)
    assert.equal(m.savedToMemfw, true)
    assert.equal(savedMemories.length, 1)
    assert.ok(savedMemories[0].body.includes('All tests passed.'))
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
