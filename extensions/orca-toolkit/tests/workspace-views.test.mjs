import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  assignProjectToGroup,
  buildProjectKey,
  computeAutoTidyPlan,
  computeSidebarVisibilityPlan,
  createEmptyConfig,
  deleteGroup,
  deriveProjectBadge,
  loadViewsConfig,
  saveViewsConfig,
  updateProjectMeta,
  upsertGroup
} from '../worker/views-store.mjs'
import { parseGitPorcelainV1 } from '../worker/git-probe.mjs'
import activateDefault, { activate, buildOrcaCliEnv, buildViewSnapshot, registerWorkspaceViews, resolveOrcaCli } from '../worker/views-service.mjs'

function makeSampleProjects() {
  return [
    { id: 'p-app', name: 'my-app', kind: 'git', hostId: 'local', path: '/work/my-app', hidden: false },
    { id: 'p-lib', name: 'core-lib', kind: 'git', hostId: 'local', path: '/work/core-lib', hidden: false },
    { id: 'p-pr', name: 'upstream-pr', kind: 'git', hostId: 'local', path: '/work/upstream-pr', hidden: false },
    { id: 'p-rem', name: '~', kind: 'folder', hostId: 'ssh:box-a', path: '/home/dev', hidden: false },
    { id: 'p-old', name: 'archived-demo', kind: 'git', hostId: 'local', path: '/work/archived-demo', hidden: true }
  ]
}

test('deriveProjectBadge generates distinct monograms and avoids ? on home folders', () => {
  const localHome = deriveProjectBadge({ id: '1', name: '~', hostId: 'local', path: os.homedir() })
  assert.equal(localHome.label, 'LOC')
  assert.match(localHome.color, /^#[0-9a-f]{6}$/i)

  const remoteHome = deriveProjectBadge({ id: '2', name: '~', hostId: 'ssh:devbox', path: '/home/u' })
  assert.equal(remoteHome.label, 'DE')

  const kebab = deriveProjectBadge({ id: '3', name: 'ticket-conductor', hostId: 'local', path: '/w/tc' })
  assert.equal(kebab.label, 'TC')

  const camel = deriveProjectBadge({ id: '4', name: 'CodexBar', hostId: 'local', path: '/w/cb' })
  assert.equal(camel.label, 'CB')

  const custom = deriveProjectBadge(
    { id: '5', name: 'foo', hostId: 'local', path: '/w/foo' },
    { color: '#16a34a', badge: 'myx' }
  )
  assert.equal(custom.color, '#16a34a')
  assert.equal(custom.label, 'MYX')
})

test('saveViewsConfig and loadViewsConfig round-trip atomically with 0600 permissions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-wv-test-'))
  const cfgPath = path.join(tmpDir, 'views.json')
  try {
    let cfg = createEmptyConfig()
    const { config: c1, groupId } = upsertGroup(cfg, {
      name: 'Core',
      color: '#2563eb',
      projectKeys: ['local::/work/my-app']
    })
    cfg = updateProjectMeta(c1, 'local::/work/my-app', { pinned: true, badge: 'APP' })
    saveViewsConfig(cfg, cfgPath)

    const loaded = loadViewsConfig(cfgPath)
    assert.equal(loaded.existed, true)
    assert.equal(loaded.config.groups.length, 1)
    assert.equal(loaded.config.groups[0].id, groupId)
    assert.equal(loaded.config.projectMeta['local::/work/my-app'].pinned, true)

    if (process.platform !== 'win32') {
      const mode = fs.statSync(cfgPath).mode & 0o777
      assert.equal(mode, 0o600)
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('computeSidebarVisibilityPlan respects group membership, pins, archived, and running-agent protection', () => {
  const projects = makeSampleProjects()
  const keyApp = buildProjectKey(projects[0])
  const keyLib = buildProjectKey(projects[1])
  const keyPr = buildProjectKey(projects[2])
  const keyOld = buildProjectKey(projects[4])

  let cfg = createEmptyConfig()
  cfg = upsertGroup(cfg, { id: 'core', name: 'Core', color: '#2563eb', projectKeys: [keyApp] }).config
  cfg = updateProjectMeta(cfg, keyLib, { pinned: true })
  cfg = updateProjectMeta(cfg, keyOld, { archived: true })

  // Mark upstream-pr as having an active working agent
  const wsMap = new Map([
    [keyPr, [{ id: 'w-pr', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: Date.now() } }]]
  ])

  const plan = computeSidebarVisibilityPlan({
    projects,
    workspacesByProjectKey: wsMap,
    config: cfg,
    viewId: 'core',
    protectActiveAgents: true,
    respectArchived: true
  })

  // my-app (in group), core-lib (pinned), upstream-pr (protected running agent) stay visible!
  // Only remote ~ gets hidden; archived-demo is already hidden so no redundant RPC.
  assert.equal(plan.protectedCount, 1)
  assert.equal(plan.changes.length, 1)
  assert.equal(plan.changes[0].projectId, 'p-rem')
  assert.equal(plan.changes[0].hidden, true)

  // Switching to 'all' restores p-rem, keeps archived-demo hidden when respectArchived=true
  projects[3].hidden = true
  const allPlan = computeSidebarVisibilityPlan({
    projects,
    workspacesByProjectKey: wsMap,
    config: cfg,
    viewId: 'all',
    respectArchived: true
  })
  assert.equal(allPlan.changes.length, 1)
  assert.equal(allPlan.changes[0].projectId, 'p-rem')
  assert.equal(allPlan.changes[0].hidden, false)
})

test('computeAutoTidyPlan hides only idle clean projects without running agents or pins', () => {
  const now = Date.now()
  const tenDaysAgo = now - 10 * 24 * 3600 * 1000
  const projects = makeSampleProjects().slice(0, 3)
  const keyApp = buildProjectKey(projects[0])
  const keyLib = buildProjectKey(projects[1])
  const keyPr = buildProjectKey(projects[2])

  const wsMap = new Map([
    [keyApp, [{ id: 'w1', status: { state: 'inactive', unread: false, lastActivityAt: tenDaysAgo } }]],
    [keyLib, [{ id: 'w2', status: { state: 'working', unread: false, lastActivityAt: tenDaysAgo } }]],
    [keyPr, [{ id: 'w3', status: { state: 'inactive', unread: false, lastActivityAt: tenDaysAgo } }]]
  ])
  const gitMap = new Map([
    [keyPr, { branch: 'feat', dirtyCount: 2, clean: false }]
  ])

  const plan = computeAutoTidyPlan({
    projects,
    workspacesByProjectKey: wsMap,
    gitByProjectKey: gitMap,
    config: createEmptyConfig(),
    idleDays: 3,
    nowMs: now
  })

  // Only p-app is idle, clean, unpinned, and has no running agent
  assert.equal(plan.changes.length, 1)
  assert.equal(plan.changes[0].projectId, 'p-app')
})

test('assignProjectToGroup moves project exclusively and deleteGroup resets activeViewId', () => {
  let cfg = createEmptyConfig()
  cfg = upsertGroup(cfg, { id: 'g1', name: 'G1', projectKeys: ['local::/a'] }).config
  cfg = upsertGroup(cfg, { id: 'g2', name: 'G2', projectKeys: [] }).config
  cfg.activeViewId = 'g2'

  cfg = assignProjectToGroup(cfg, 'local::/a', 'g2')
  assert.deepEqual(cfg.groups.find((g) => g.id === 'g1').projectKeys, [])
  assert.deepEqual(cfg.groups.find((g) => g.id === 'g2').projectKeys, ['local::/a'])

  cfg = deleteGroup(cfg, 'g2')
  assert.equal(cfg.groups.length, 1)
  assert.equal(cfg.activeViewId, 'all')
})

test('parseGitPorcelainV1 parses branch, ahead/behind, dirty count, and unborn repos', () => {
  const dirty = parseGitPorcelainV1('## main...origin/main [ahead 2, behind 1]\n M a.js\n?? b.js\n')
  assert.equal(dirty.branch, 'main')
  assert.equal(dirty.ahead, 2)
  assert.equal(dirty.behind, 1)
  assert.equal(dirty.dirtyCount, 2)
  assert.equal(dirty.clean, false)

  const unborn = parseGitPorcelainV1('## No commits yet on feat/init\n')
  assert.equal(unborn.branch, 'feat/init')
  assert.equal(unborn.dirtyCount, 0)
  assert.equal(unborn.clean, true)
})

test('worker activate wires panel RPCs, status bar updates, and minimal project.setHidden calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-wv-worker-'))
  const cfgPath = path.join(tmpDir, 'views.json')
  const projects = makeSampleProjects().slice(0, 3)
  const hiddenCalls = []
  const statusUpdates = []
  const handlers = new Map()
  const commands = new Map()

  const panelPosts = []
  const mockOrca = {
    host: {
      async call(method, params) {
        if (method === 'settings.get') {
          return { configPath: cfgPath, protectActiveAgents: true, respectArchived: true, activeWindowHours: 24, idleDays: 3 }
        }
        if (method === 'project.list') return { projects }
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: 'ws-1',
                kind: 'worktree',
                name: 'main',
                project: 'my-app',
                projectId: 'p-app',
                path: '/work/my-app',
                branch: 'main',
                hostId: 'local',
                status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: Date.now() }
              }
            ]
          }
        }
        if (method === 'workspace.readContext') return { workspaceId: 'ws-1' }
        if (method === 'project.setHidden') {
          hiddenCalls.push(params)
          const p = projects.find((x) => x.id === params.projectId)
          if (p) p.hidden = params.hidden
          return { hostId: params.hostId || 'local', hidden: params.hidden }
        }
        if (method === 'statusBar.update') {
          statusUpdates.push(params)
          return { ok: true }
        }
        if (method === 'workspace.open') return { opened: true }
        if (method === 'workspace.rename') return { name: params.name }
        if (method === 'workspace.create') return { workspaceId: 'ws-new', terminalId: 'term-new' }
        if (method === 'commands.run') return { ran: true }
        if (method === 'terminal.list') return { terminals: [{ id: 't-1', title: 'zsh' }] }
        if (method === 'terminal.focus') return { focused: true }
        if (method === 'terminal.create') return { terminalId: 't-2' }
        if (method === 'automation.list') {
          return { automations: [{ id: 'a-1', name: 'Nightly Check', agent: 'claude', prompt: 'run tests', projectId: 'p-app', schedule: '0 9 * * *', enabled: true, nextRunAt: Date.now() + 3600_000 }] }
        }
        if (method === 'automation.update') return { ok: true }
        if (method === 'agent.listSessions') {
          return { sessions: [{ sessionId: 's-1', agent: 'claude', title: 'Fix bug', workspaceId: 'ws-1', hostId: 'local', branch: 'main', updatedAt: Date.now(), messageCount: 12, totalTokens: 45000, running: false }] }
        }
        if (method === 'agent.resume') return { started: true }
        if (method === 'notifications.show') return { delivered: true }
        return {}
      }
    },
    panels: {
      handle(name, fn) { handlers.set(name, fn) },
      post(event, payload, opts) { panelPosts.push({ event, payload, opts }) }
    },
    commands: {
      register(id, fn) { commands.set(id, fn) }
    },
    events: {
      on() {}
    }
  }

  let lifecycle
  try {
    lifecycle = await activate(mockOrca)
    // Save a custom group containing only p-lib
    const saveRes = await handlers.get('views.saveGroup')({
      id: 'libs',
      name: 'Libraries',
      color: '#7c3aed',
      projectKeys: [buildProjectKey(projects[1])]
    })
    assert.equal(saveRes.ok, true)

    // Apply 'libs' view: p-app has a working agent (protected!), p-lib is in group, only p-pr hides!
    const applyRes = await handlers.get('views.applyView')({ viewId: 'libs' })
    assert.equal(applyRes.ok, true)
    assert.equal(applyRes.protectedCount, 1)
    assert.equal(hiddenCalls.length, 1)
    assert.equal(hiddenCalls[0].projectId, 'p-pr')
    assert.equal(hiddenCalls[0].hidden, true)
    assert.ok(statusUpdates.length > 0)
    assert.match(statusUpdates[statusUpdates.length - 1].text, /Libraries/)

    // Cycle command switches back to all and unhides p-pr
    const cycleRes = await commands.get('views.cycleFocus')()
    assert.equal(cycleRes.viewId, 'all')
    assert.equal(projects[2].hidden, false)

    // v2.0 full sidebar replacement RPCs
    const cmdOk = await handlers.get('views.runCommand')({ action: 'sidebar.left.toggle' })
    assert.equal(cmdOk.ok, true)
    const cmdBad = await handlers.get('views.runCommand')({ action: 'evil.action' })
    assert.equal(cmdBad.ok, false)

    const wsCreate = await handlers.get('views.createWorkspace')({ projectId: 'p-app', name: 'feat/demo', agent: 'claude' })
    assert.equal(wsCreate.ok, true)
    assert.equal(wsCreate.workspaceId, 'ws-new')

    const terms = await handlers.get('views.listTerminals')({ workspaceId: 'ws-1' })
    assert.equal(terms.ok, true)
    assert.equal(terms.terminals.length, 1)

    const autos = await handlers.get('views.listAutomations')()
    assert.equal(autos.ok, true)
    assert.equal(autos.automations[0].projectName, 'my-app')

    const sessions = await handlers.get('views.listSessions')({ limit: 10 })
    assert.equal(sessions.ok, true)
    assert.equal(sessions.sessions[0].sessionId, 's-1')

    const resume = await handlers.get('views.resumeSession')({ workspaceId: 'ws-1', agent: 'claude', sessionId: 's-1' })
    assert.equal(resume.ok, true)

    // Verify snapshot pushes target the dedicated 'views' panel so they don't wake toolkit/memory-hub
    assert.ok(panelPosts.some((p) => p.event === 'views:snapshot' && p.opts?.panel === 'views'))
  } finally {
    if (lifecycle) await lifecycle.deactivate()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('merged orca-plugin.json manifest is valid v2 with Workspace Views + Toolkit contributions', () => {
  const manifestPath = new URL('../orca-plugin.json', import.meta.url)
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(m.manifestVersion, 2)
  assert.equal(m.id, 'agent-toolkit')
  assert.equal(m.version, '4.0.0')
  assert.ok(fs.existsSync(new URL('../views-panel/dist/app.js', import.meta.url)), 'views-panel/dist/app.js bundle must exist')
  assert.ok(fs.existsSync(new URL('../views-panel/dist/styles.css', import.meta.url)), 'views-panel/dist/styles.css must exist')
  assert.ok(fs.existsSync(new URL('../panel/dist/app.js', import.meta.url)), 'panel/dist/app.js bundle must exist')
  assert.ok(fs.existsSync(new URL('../panel/dist/styles.css', import.meta.url)), 'panel/dist/styles.css must exist')
  assert.equal(m.execution, 'trusted-worker')
  const capKinds = m.capabilities.map((c) => c.kind)
  for (const required of ['workspace:read', 'workspace:write', 'workspace:create', 'terminal:send', 'agent:read', 'agent:launch', 'history:read', 'automation:read', 'automation:write', 'storage:own', 'settings:own', 'notifications:show']) {
    assert.ok(capKinds.includes(required), `missing capability ${required}`)
  }
  assert.equal(m.contributes.panels.length, 2)
  assert.deepEqual(m.contributes.panels.map((p) => p.id), ['views', 'toolkit'])
  assert.equal(m.contributes.statusBarItems.length, 2)
  assert.deepEqual(m.contributes.statusBarItems.map((s) => s.id), ['focus-view', 'cli-updates'])

  assert.equal(typeof activateDefault, 'function')
  assert.equal(activateDefault, activate)
  assert.equal(activateDefault, registerWorkspaceViews)
  // buildViewSnapshot smoke check
  const snap = buildViewSnapshot({ projects: makeSampleProjects(), workspaces: [], config: createEmptyConfig() })
  assert.equal(snap.stats.total, 5)

  // P1-8: Orca CLI resolution and enriched PATH
  const cli = resolveOrcaCli()
  assert.ok(cli === 'orca' || cli.endsWith('/orca'))
  const env = buildOrcaCliEnv({ PATH: '/usr/bin' })
  assert.ok(env.PATH.includes('/opt/homebrew/bin'))
  assert.ok(env.PATH.includes('/usr/local/bin'))
})
