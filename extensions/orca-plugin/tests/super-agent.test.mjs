import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {
  buildFallbackPlan,
  buildOpsRoutingGuidance,
  buildQuotaAwareRoster,
  buildWorktreeSetArgs,
  createSuperAgentManager,
  extractPrNumber,
  formatWorktreeDisplayName,
  parseGitRemoteRepoName,
  pickBestAgent,
  readGitRemoteRepoName,
  resolveTargetWorktreeSelector
} from '../worker/orchestrator/super-agent.mjs'

test('quota-aware roster avoids depleted providers and picks cross-vendor reviewer', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-quota-'))
  const snapPath = path.join(tmpDir, 'codexbar-snapshot.json')
  fs.writeFileSync(
    snapPath,
    JSON.stringify({
      updatedAt: '2026-12-14T05:00:00Z',
      providers: [
        { provider: 'codex', windows: [{ role: 'primary', used_percent: 2 }] },
        { provider: 'claude', windows: [{ role: 'secondary', used_percent: 96 }] },
        { provider: 'zai', windows: [{ role: 'primary', used_percent: 0 }] },
        { provider: 'stepfun', windows: [{ role: 'primary', used_percent: 10 }] }
      ]
    }),
    'utf8'
  )

  try {
    const { items } = buildQuotaAwareRoster({
      installedAgentIds: ['codex', 'claude', 'opencode'],
      openCodeModelIds: ['stepfun/step-5', 'agent-plan/glm-5.3'],
      snapshotPath: snapPath
    })
    const claude = items.find((x) => x.id === 'claude')
    assert.equal(claude.depleted, true)

    const plan = buildFallbackPlan({ goal: 'Add unit tests', strategy: 'build-review', rosterItems: items })
    assert.equal(plan.tasks.length, 2)
    const impl = items.find((x) => x.id === plan.tasks[0].agentId)
    const rev = items.find((x) => x.id === plan.tasks[1].agentId)
    assert.notEqual(impl.id, 'claude')
    assert.notEqual(impl.vendor, rev.vendor)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Super-Agent DAG launches t1, polls to done, injects summary into t2, and completes mission', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-dag-'))
  const storePath = path.join(tmpDir, 'missions.json')
  const launchedPrompts = []
  let showCalls = 0

  const fakeOrcaRunner = async (args) => {
    if (args[0] === 'agent' && args[1] === 'installed') {
      return { agents: [{ id: 'codex' }, { id: 'opencode' }] }
    }
    if (args[0] === 'agent' && args[1] === 'models') {
      return { models: [{ id: 'stepfun/step-5' }, { id: 'agent-plan/glm-5.3' }] }
    }
    if (args[0] === 'worktree' && args[1] === 'list') {
      return { worktrees: [{ id: 'repo::/tmp/demo', path: '/tmp/demo', displayName: 'demo', branch: 'main' }] }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      const promptIdx = args.indexOf('--prompt')
      launchedPrompts.push(promptIdx >= 0 ? args[promptIdx + 1] : '')
      return { orcaSessionId: `sess_${launchedPrompts.length}` }
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      showCalls += 1
      return { state: 'idle', lastAssistantMessage: `Summary from ${args[2]}` }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return { entries: [{ role: 'assistant', text: `Summary from ${args[2]}` }] }
    }
    return {}
  }

  const mgr = createSuperAgentManager({
    storePath,
    orcaRunner: fakeOrcaRunner
  })

  try {
    const mission = await mgr.startMission(
      { goal: 'Build dark mode toggle', strategy: 'build-review', useLlm: false, injectMemfw: false },
      { focusFirst: false }
    )
    assert.equal(mission.tasks.length, 2)
    assert.equal(mission.tasks[0].status, 'working')
    assert.equal(mission.tasks[1].status, 'pending')
    assert.equal(launchedPrompts.length, 1)

    // Backdate t1 startedAt so tickMissions accepts settled state
    mission.tasks[0].startedAt = Date.now() - 10_000
    await mgr.tickMissions()

    assert.equal(mission.tasks[0].status, 'done')
    assert.equal(mission.tasks[1].status, 'working')
    assert.equal(launchedPrompts.length, 2)
    assert.ok(launchedPrompts[1].includes('Summary from orca_session_id:sess_1'))

    // Finish t2
    mission.tasks[1].startedAt = Date.now() - 10_000
    await mgr.tickMissions()
    assert.equal(mission.status, 'done')
    assert.ok(showCalls >= 2)
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Super-Agent injects redacted memfw recall into root prompt and fails open on error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-memfw-'))
  const storePath = path.join(tmpDir, 'missions.json')
  const prompts = []
  const fakeOrcaRunner = async (args) => {
    if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'codex' }] }
    if (args[0] === 'agent' && args[1] === 'models') return { models: [] }
    if (args[0] === 'worktree' && args[1] === 'list') return { worktrees: [] }
    if (args[0] === 'agent' && args[1] === 'launch') {
      prompts.push(args[args.indexOf('--prompt') + 1])
      return { orcaSessionId: `sess_mem_${prompts.length}` }
    }
    return {}
  }

  const mgrOk = createSuperAgentManager({
    storePath,
    orcaRunner: fakeOrcaRunner,
    memfwRunner: async () => ({
      results: [{ id: 'm1', title: 'Auth Rule', snippet: 'Always validate loopback hosts.' }]
    })
  })
  const mgrFail = createSuperAgentManager({
    storePath,
    orcaRunner: fakeOrcaRunner,
    memfwRunner: async () => {
      throw new Error('memfw unavailable')
    }
  })

  try {
    const m1 = await mgrOk.startMission(
      { goal: 'Fix gateway auth', strategy: 'solo', useLlm: false, injectMemfw: true },
      { focusFirst: false }
    )
    assert.equal(m1.memfwContext.count, 1)
    assert.ok(prompts[0].includes('Auth Rule'))
    assert.ok(prompts[0].includes('Always validate loopback hosts.'))

    const m2 = await mgrFail.startMission(
      { goal: 'Fix gateway auth without memfw', strategy: 'solo', useLlm: false, injectMemfw: true },
      { focusFirst: false }
    )
    assert.equal(m2.status, 'running')
    assert.equal(m2.memfwContext, undefined)
  } finally {
    mgrOk.stop()
    mgrFail.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('buildWorktreeSetArgs and extractPrNumber format Orca left-sidebar metadata cleanly', () => {
  assert.equal(buildWorktreeSetArgs({ selector: 'active', status: 'in-progress' }), null)
  assert.equal(extractPrNumber(['https://github.com/example/conductor/pull/224']), 224)
  assert.equal(extractPrNumber(['PR #98']), 98)

  const args = buildWorktreeSetArgs({
    selector: 'id:repo::/tmp/wt-1',
    status: 'in-review',
    displayName: '⚡ 实现 memfw 0.8.3 索引优化',
    comment: '✅ Super-Agent 已完成 (Codex + Claude)',
    prNumber: 224,
    unread: true
  })
  assert.deepEqual(args, [
    'worktree',
    'set',
    '--worktree',
    'id:repo::/tmp/wt-1',
    '--display-name',
    '⚡ 实现 memfw 0.8.3 索引优化',
    '--workspace-status',
    'in-review',
    '--comment',
    '✅ Super-Agent 已完成 (Codex + Claude)',
    '--pr',
    '224',
    '--unread'
  ])
})

test('Manus direct-bridge runs cloud research without Goose/OpenCode shell and feeds downstream coder', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-manus-direct-'))
  const storePath = path.join(tmpDir, 'missions.json')
  const bridgeCalls = []
  const launchedAgents = []

  const fakeOrcaRunner = async (args) => {
    if (args[0] === 'agent' && args[1] === 'installed') {
      // Neither goose nor opencode installed — Manus must still work via direct-bridge!
      return { agents: [{ id: 'codex' }, { id: 'claude' }] }
    }
    if (args[0] === 'agent' && args[1] === 'models') return { models: [] }
    if (args[0] === 'worktree' && args[1] === 'list') return { worktrees: [] }
    if (args[0] === 'agent' && args[1] === 'launch') {
      const agIdx = args.indexOf('--agent')
      const prIdx = args.indexOf('--prompt')
      launchedAgents.push({ agent: args[agIdx + 1], prompt: args[prIdx + 1] })
      return { orcaSessionId: `sess_after_manus_${launchedAgents.length}` }
    }
    return {}
  }

  const fakeBridgeFetcher = async (url, init) => {
    bridgeCalls.push({ url, body: JSON.parse(init.body) })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'Manus 深度调研报告：推荐采用方案 X（零套壳直连成功）。' } }]
      })
    }
  }

  const mgr = createSuperAgentManager({
    storePath,
    orcaRunner: fakeOrcaRunner,
    bridgeFetcher: fakeBridgeFetcher
  })

  try {
    const { items } = buildQuotaAwareRoster({ installedAgentIds: ['codex', 'claude'], openCodeModelIds: [] })
    const manus = items.find((x) => x.id === 'manus-research')
    assert.equal(manus.kind, 'direct-bridge')
    assert.equal(manus.orcaAgent, null)
    assert.equal(manus.available, true)

    const mission = await mgr.startMission(
      {
        goal: '用 Manus 深度调研 SQLite WAL 最佳实践，然后让 Codex 实现',
        strategy: 'auto',
        useLlm: false,
        injectMemfw: false
      },
      { focusFirst: false }
    )

    // Wait briefly for the async direct-bridge promise to resolve and trigger t2
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(bridgeCalls.length, 1)
    assert.equal(bridgeCalls[0].url, 'http://127.0.0.1:8093/manus/v1/chat/completions')
    assert.equal(bridgeCalls[0].body.model, 'manus-research')
    assert.equal(mission.tasks[0].status, 'done')
    assert.match(mission.tasks[0].lastMessage, /零套壳直连成功/)
    assert.equal(launchedAgents.length, 1)
    assert.equal(launchedAgents[0].agent, 'codex')
    assert.match(launchedAgents[0].prompt, /零套壳直连成功/)
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('buildOpsRoutingGuidance injects Ego-lite / CrossDesk rules only when relevant', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ops-fleet-'))
  const cfgPath = path.join(tmpDir, 'fleet.json')
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 1,
      localHostId: 'local',
      blockedHosts: ['isolated-node'],
      hosts: [
        { id: 'local', label: 'Local', os: 'macos', isLocal: true, supportsEgo: true },
        { id: 'mac-mini', label: 'Mac mini', os: 'macos', ssh: 'mac-mini', supportsEgo: true },
        { id: 'win-node', label: 'Win11', os: 'windows', ssh: 'win-node', supportsEgo: true }
      ]
    }),
    'utf8'
  )
  const prev = process.env.CONDUCTOR_FLEET_CONFIG
  process.env.CONDUCTOR_FLEET_CONFIG = cfgPath
  try {
    assert.equal(buildOpsRoutingGuidance('Add unit test for math helper', 'Write tests'), null)

    const webOnly = buildOpsRoutingGuidance('给登录页做前端交互验收并截图', '')
    assert.match(webOnly, /ego-browser nodejs/)
    assert.match(webOnly, /fleet-ego run <node>/)
    assert.doesNotMatch(webOnly, /crossdesk_disconnect/)

    const opsBoth = buildOpsRoutingGuidance('通过 mac-mini 抓取网页，并在 win-node 锁屏时用 CrossDesk 解锁', '')
    assert.match(opsBoth, /ego-browser nodejs/)
    assert.match(opsBoth, /crossdesk_disconnect/)
    assert.match(opsBoth, /严禁连接已隔离主机（`isolated-node`）/)
  } finally {
    if (prev === undefined) delete process.env.CONDUCTOR_FLEET_CONFIG
    else process.env.CONDUCTOR_FLEET_CONFIG = prev
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('resolveTargetWorktreeSelector resolves goal repo name / focused workspace and launch retries terminal on surface error', async () => {
  const worktrees = [
    { id: 'wt-home', path: os.homedir(), displayName: '~', isMain: true },
    { id: 'wt-memfw', path: '/tmp/workspace/memfw', displayName: 'memfw · main', isMain: true },
    { id: 'wt-demo', path: '/tmp/workspace/DemoApp', displayName: 'DemoApp · main', isMain: true }
  ]

  // 1. Explicit repo name in goal beats generic "active"
  assert.equal(
    resolveTargetWorktreeSelector({ selector: 'active', goal: '接手 DemoApp 的后续开发并盘点现状', worktrees }),
    'id:wt-demo'
  )
  // 2. Focused workspace wins when goal does not name another repo
  assert.equal(
    resolveTargetWorktreeSelector({
      selector: 'active',
      goal: '补齐单元测试',
      worktrees,
      focusedWorkspace: { path: '/tmp/workspace/memfw' }
    }),
    'id:wt-memfw'
  )
  // 3. Fallback skips home directory
  assert.equal(
    resolveTargetWorktreeSelector({ selector: 'active', goal: '随便看看', worktrees }),
    'id:wt-memfw'
  )

  // 4. End-to-end launch: concrete --worktree passed + automatic retry with --surface terminal on surface unavailable
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-surface-retry-'))
  const storePath = path.join(tmpDir, 'missions.json')
  const launchCalls = []
  const fakeOrca = async (args) => {
    if (args[0] === 'agent' && args[1] === 'installed') return { agents: [{ id: 'claude' }] }
    if (args[0] === 'agent' && args[1] === 'models') return { models: [] }
    if (args[0] === 'worktree' && args[1] === 'list') {
      return {
        worktrees: [
          { id: 'wt-demo', path: '/tmp/workspace/DemoApp', displayName: 'main', isMainWorktree: true }
        ]
      }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      launchCalls.push(args)
      if (launchCalls.length === 1) {
        const err = new Error("ZCode can't open as a chat here because this agent has no structured session. Start it in a terminal instead.")
        err.code = 'agent_launch_surface_unavailable'
        throw err
      }
      return { orcaSessionId: 'sess_terminal_ok' }
    }
    return {}
  }

  const mgr = createSuperAgentManager({ storePath, orcaRunner: fakeOrca })
  try {
    const m = await mgr.startMission(
      { goal: '盘点 DemoApp 现状', strategy: 'solo', useLlm: false, injectMemfw: false },
      { focusFirst: false }
    )
    assert.equal(m.tasks[0].status, 'working')
    assert.equal(m.tasks[0].surface, 'terminal')
    assert.equal(launchCalls.length, 2)
    assert.ok(launchCalls[0].includes('--worktree') && launchCalls[0].includes('id:wt-demo'))
    assert.ok(launchCalls[1].includes('--surface') && launchCalls[1].includes('terminal'))
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('terminal-only agents (e.g. zcode) fall back to orca terminal read --screen for downstream handoff', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-term-fallback-'))
  const storePath = path.join(tmpDir, 'missions.json')
  const launchedPrompts = []
  const fakeOrca = async (args) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'agent installed') return { agents: [{ id: 'zcode' }, { id: 'claude' }] }
    if (cmd === 'agent models') return { models: [] }
    if (cmd === 'worktree list') {
      return { worktrees: [{ id: 'wt-1', path: '/tmp/workspace/DemoApp', displayName: 'DemoApp', isMainWorktree: true }] }
    }
    if (cmd === 'agent launch') {
      launchedPrompts.push(args[args.indexOf('--prompt') + 1])
      return { orcaSessionId: `sess_t_${launchedPrompts.length}` }
    }
    if (cmd === 'agent show') return { state: 'idle', kind: 'terminal' }
    if (cmd === 'agent read') {
      const e = new Error("Orca can't read zcode transcripts")
      e.code = 'agent_no_transcript'
      throw e
    }
    if (cmd === 'terminal list') {
      return { terminals: [{ handle: 'term_zc_1', agentIdentity: 'zcode', orphaned: false }] }
    }
    if (cmd === 'terminal read') {
      return { terminal: { tail: ['────────────────', 'DemoApp 盘点结论：全部 6 个核心模块均已就绪。'] } }
    }
    return {}
  }

  const mgr = createSuperAgentManager({ storePath, orcaRunner: fakeOrca })
  try {
    const m = await mgr.startMission(
      { goal: '用 ZCode 盘点 DemoApp，然后让 Claude 审阅', strategy: 'build-review', useLlm: false, injectMemfw: false },
      { focusFirst: false }
    )
    m.tasks[0].agentId = 'glm-53'
    m.tasks[0].orcaAgent = 'zcode'
    m.tasks[0].surface = 'terminal'
    m.tasks[0].startedAt = Date.now() - 10_000
    await mgr.tickMissions()

    assert.equal(m.tasks[0].status, 'done')
    assert.match(m.tasks[0].lastMessage, /DemoApp 盘点结论/)
    assert.equal(launchedPrompts.length, 2)
    assert.match(launchedPrompts[1], /DemoApp 盘点结论/)
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v5.1.3 Git remote repo identity detects diverged folder names, linked worktrees, and prefers true remoteRepoName', () => {
  assert.equal(parseGitRemoteRepoName('https://github.com/example/Conductor.git'), 'Conductor')
  assert.equal(parseGitRemoteRepoName('git@github.com:example/DemoApp.git'), 'DemoApp')
  assert.equal(parseGitRemoteRepoName(''), null)

  // Standard repo whose local folder is still named DemoApp while origin is Conductor.git
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-id-'))
  try {
    const fakeFolder = path.join(tmpDir, 'DemoApp')
    fs.mkdirSync(path.join(fakeFolder, '.git', 'worktrees', 'wt-child'), { recursive: true })
    fs.writeFileSync(
      path.join(fakeFolder, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/example/Conductor.git\n',
      'utf8'
    )
    const info = readGitRemoteRepoName(fakeFolder)
    assert.equal(info?.repoName, 'Conductor')
    assert.equal(
      formatWorktreeDisplayName({ path: fakeFolder, rawName: 'main', branch: 'main', remoteRepoName: info?.repoName }),
      'Conductor (目录: DemoApp) · main'
    )
    assert.equal(
      formatWorktreeDisplayName({ path: '/tmp/Orca-Projects/DemoApp', rawName: 'main', branch: 'main', remoteRepoName: 'DemoApp' }),
      'DemoApp · main'
    )

    // Linked worktree resolving commondir -> main .git/config
    const linkedWt = path.join(tmpDir, 'wt-child')
    fs.mkdirSync(linkedWt, { recursive: true })
    fs.writeFileSync(path.join(linkedWt, '.git'), `gitdir: ${path.join(fakeFolder, '.git', 'worktrees', 'wt-child')}\n`, 'utf8')
    fs.writeFileSync(path.join(fakeFolder, '.git', 'worktrees', 'wt-child', 'commondir'), '../..\n', 'utf8')
    assert.equal(readGitRemoteRepoName(linkedWt)?.repoName, 'Conductor')

    // Goal mentioning "DemoApp" must pick the real DemoApp repo over a misnamed DemoApp folder pointing to Conductor
    const picked = resolveTargetWorktreeSelector({
      selector: 'active',
      goal: '把 DemoApp 的运行时换成 FreeHand',
      worktrees: [
        { id: 'wt-cond', path: '/tmp/ws/DemoApp', remoteRepoName: 'Conductor', isMain: true },
        { id: 'wt-real', path: '/tmp/Orca-Projects/DemoApp', remoteRepoName: 'DemoApp', isMain: true }
      ]
    })
    assert.equal(picked, 'id:wt-real')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v6.0.0 refreshEnvironment filters out worktrees belonging to hidden Orca repos (hiddenAt)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-hidden-repos-'))
  const storePath = path.join(tmpDir, 'missions.json')
  const fakeOrca = async (args) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return {
        repos: [
          { id: 'repo-visible', displayName: 'DemoApp', path: '/tmp/DemoApp', hiddenAt: null },
          { id: 'repo-hidden', displayName: 'GhostRepo', path: '/tmp/GhostRepo', hiddenAt: 1797400000000 }
        ]
      }
    }
    if (args[0] === 'worktree' && args[1] === 'list') {
      return {
        worktrees: [
          { id: 'wt-vis', repoId: 'repo-visible', path: '/tmp/DemoApp', displayName: 'main', branch: 'main', isMainWorktree: true },
          { id: 'wt-hid', repoId: 'repo-hidden', path: '/tmp/GhostRepo', displayName: 'main', branch: 'main', isMainWorktree: true }
        ]
      }
    }
    return { agents: [], models: [] }
  }

  const mgr = createSuperAgentManager({ storePath, orcaRunner: fakeOrca })
  try {
    await mgr.refreshEnvironment(true)
    const snap = mgr.getSnapshot()
    assert.equal(snap.worktrees.length, 1)
    assert.equal(snap.worktrees[0].id, 'wt-vis')
    assert.equal(snap.worktrees[0].remoteRepoName, 'DemoApp')
  } finally {
    mgr.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
