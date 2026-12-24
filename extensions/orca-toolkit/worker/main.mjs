import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_VAULT_ROOT,
  buildHandoffPack,
  expandHomePath,
  fetchOverview,
  listRecentSessions,
  readCandidatePreview,
  runDualSearch
} from './memory-service.mjs'
import { queryMemoryCatalog, readMemoryItem } from './memory-catalog.mjs'
import { openWorkspaceCustomEditor } from './workbench-opener.mjs'
import {
  compareVersions,
  detectBusyCliDetails,
  discoverAllClis,
  extractCleanVersion,
  extractVersionFromRealPath,
  fetchNpmGlobals,
  readCliVersion
} from './cli-catalog.mjs'
import { runUpgradeCommand } from './cli-runner.mjs'
import { patchZcodeStaticTitle } from './cli-post-hooks.mjs'
import {
  buildBlurtAgentPrompt,
  dispatchBlurtItemToConductor,
  enqueueConductorHandoff,
  launchBlurtApp,
  queryBlurtItems
} from './blurt-service.mjs'
import {
  DEFAULT_BRIDGE_PORT,
  ensureCustomCliTemplate,
  startAgentBridge
} from './agent-bridge.mjs'
import {
  addCustomProject,
  applyTriageBatch,
  assignSessionToProject,
  buildProjectBundle,
  buildProjectHubSnapshot,
  exportProjectDigest,
  mountProjectToOrcaSidebar,
  saveDigestToMemfw,
  syncAllProjectsToOrcaSidebar,
  triageUnassignedSessions
} from './project-hub.mjs'
import { readTopicLibrary, runTopicArchiver } from './topic-service.mjs'
import {
  listHa500Candidates,
  showHa500Candidate,
  decideHa500Candidate,
  decideHa500CandidatesBatch
} from './candidates-service.mjs'
import {
  BROWSER_FLEET_NODES,
  checkFleetEgoNode,
  probeHomelabFleet
} from './homelab-service.mjs'
import { registerWorkspaceViews } from './views-service.mjs'

const MAX_PANEL_POST_BYTES = 200 * 1024

/**
 * Orca enforces a hard 256 KiB ceiling on `orca.panels.post(...)`.
 * Pack `memory:hubUpdate` progressively within `maxBytes` and mark any omitted
 * oversized section as `*Stale: true` so the editor hydrates it via RPC.
 */
export function buildSafeHubPostPayload(snap, { maxBytes = MAX_PANEL_POST_BYTES } = {}) {
  const out = {
    ts: snap?.ts || Date.now(),
    overview: snap?.overview || null,
    staleSections: []
  }
  const fits = (candidate) => Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes
  if (!fits(out)) {
    out.overview = null
    out.overviewStale = true
    out.staleSections.push('overview')
  }
  for (const [key, staleKey] of [
    ['candidates', 'candidatesStale'],
    ['catalog', 'catalogStale'],
    ['projectHub', 'projectHubStale']
  ]) {
    const val = snap?.[key]
    if (!val) continue
    const probe = { ...out, [key]: val }
    if (fits(probe)) {
      out[key] = val
    } else {
      out[staleKey] = true
      out.staleSections.push(key)
    }
  }
  return out
}

export function formatCliLogEntry(cliId, line, stream = 'stdout', ts = Date.now()) {
  const cleanText = typeof line === 'string' ? line : line == null ? '' : String(line)
  return {
    ts,
    cliId: String(cliId || 'system'),
    line: cleanText,
    text: cleanText,
    stream: stream === 'stderr' ? 'stderr' : 'stdout'
  }
}

export default async function activate(orca) {
  let lastDiscovery = null
  let activeRun = null
  let abortController = null
  let agentBridge = null
  let bridgeStartError = null
  let cachedOverview = null
  let cachedCatalog = null
  let cachedCandidates = null
  let cachedProjectHub = null
  let hubRefreshInFlight = null
  const cliLogs = []
  const MAX_LOGS = 400
  let pendingLogBatch = []
  let logFlushTimer = null

  async function getConfig() {
    let s = {}
    try {
      if (orca.settings && typeof orca.settings.get === 'function') {
        s = (await orca.settings.get()) || {}
      } else {
        const raw = (await orca.host.call('settings.get', {})) || {}
        s = raw.settings || raw
      }
    } catch {
      // defaults
    }
    return {
      vaultRoot: typeof s.vaultRoot === 'string' && s.vaultRoot.trim()
        ? expandHomePath(s.vaultRoot.trim())
        : DEFAULT_VAULT_ROOT,
      redactOrcaHits: s.redactOrcaHits !== false,
      skipBusyClis: s.skipBusyClis !== false,
      timeoutMs: Math.max(30, Math.min(1800, Number(s.timeoutSec) || 300)) * 1000,
      bridgePort: Math.max(1024, Math.min(65535, Number(s.bridgePort) || DEFAULT_BRIDGE_PORT))
    }
  }

  function flushLogBatch() {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer)
      logFlushTimer = null
    }
    if (pendingLogBatch.length === 0) return
    const batch = pendingLogBatch
    pendingLogBatch = []
    try {
      orca.panels.post('cli:logs', batch)
    } catch {
      // ignore
    }
  }

  function pushCliLog(cliId, line, stream = 'stdout') {
    const entry = formatCliLogEntry(cliId, line, stream)
    cliLogs.push(entry)
    if (cliLogs.length > MAX_LOGS) cliLogs.splice(0, cliLogs.length - MAX_LOGS)
    pendingLogBatch.push(entry)
    if (pendingLogBatch.length >= 25) {
      flushLogBatch()
    } else if (!logFlushTimer) {
      logFlushTimer = setTimeout(flushLogBatch, 250)
    }
  }

  function updateStatusBar() {
    let payload = null
    if (activeRun?.running) {
      payload = {
        id: 'cli-updates',
        text: `CLI 升级 ${activeRun.completed}/${activeRun.total}`,
        icon: 'refresh',
        tone: 'warning',
        visible: true,
        tooltip: `正在升级 ${activeRun.currentLabel || ''}…`
      }
    } else {
      const n = lastDiscovery?.outdatedCount ?? 0
      if (n > 0) {
        payload = {
          id: 'cli-updates',
          text: `CLI ↑${n}`,
          icon: 'refresh',
          tone: 'warning',
          visible: true,
          tooltip: `发现 ${n} 个 Agent CLI 可更新（打开侧栏「工具箱 → CLI 更新」一键全部升级）`
        }
      } else if (lastDiscovery) {
        payload = {
          id: 'cli-updates',
          text: 'CLI 最新',
          icon: 'check',
          tone: 'neutral',
          visible: false,
          tooltip: `已检查 ${lastDiscovery.items.length} 个 Agent CLI，全部为最新（打开侧栏「工具箱」可重新检查）`
        }
      }
    }
    if (payload) {
      Promise.resolve(orca.host.call('statusBar.update', payload)).catch(() => {})
    }
  }

  function cliSnapshot() {
    return {
      discovery: lastDiscovery,
      run: activeRun,
      logs: cliLogs.slice(-120)
    }
  }

  function broadcastCliState() {
    updateStatusBar()
    orca.panels.post('cli:state', cliSnapshot())
  }

  async function checkAllClis({ refreshBrew = false } = {}) {
    lastDiscovery = await discoverAllClis({ refreshBrew })
    broadcastCliState()
    return lastDiscovery
  }

  function syncBusyDetailsToDiscovery(busyMap) {
    if (!lastDiscovery || !Array.isArray(lastDiscovery.items)) return
    for (const entry of lastDiscovery.items) {
      const detail = busyMap.get(entry.id) || null
      entry.busy = Boolean(detail)
      entry.busyDetail = detail
    }
  }

  async function executeBatchLoop(targets, { skipBusy, forceBusy, timeoutMs }) {
    try {
      for (const item of targets) {
        if (abortController?.signal.aborted) {
          activeRun.results[item.id] = { status: 'skipped', detail: '已取消' }
          activeRun.skipped += 1
          activeRun.completed += 1
          continue
        }

        if (skipBusy && !forceBusy) {
          const liveBusyMap = await detectBusyCliDetails()
          syncBusyDetailsToDiscovery(liveBusyMap)
          const busyProc = liveBusyMap.get(item.id) || null
          item.busy = Boolean(busyProc)
          item.busyDetail = busyProc
          if (busyProc) {
            activeRun.results[item.id] = {
              status: 'skipped',
              detail: `运行中已跳过 (PID ${busyProc.pid})`
            }
            activeRun.skipped += 1
            activeRun.completed += 1
            pushCliLog(
              item.id,
              `⏭ 跳过 ${item.label}（检测到活跃进程 PID ${busyProc.pid}: ${busyProc.sample}；如需覆盖请点该项右侧「强制升级」）`,
              'stdout'
            )
            flushLogBatch()
            broadcastCliState()
            continue
          }
        }

        activeRun.phase = 'upgrading'
        activeRun.currentId = item.id
        activeRun.currentLabel = item.label
        activeRun.itemStartedAt = Date.now()
        activeRun.results[item.id] = { status: 'running', detail: `执行 ${item.displayCmd}` }
        pushCliLog(item.id, `▶ 开始升级 ${item.label}: ${item.displayCmd}`, 'stdout')
        flushLogBatch()
        broadcastCliState()

        const res = await runUpgradeCommand(item.upgradeCmd, {
          timeoutMs,
          heartbeatMs: 10_000,
          signal: abortController?.signal,
          onLine: (line, stream) => pushCliLog(item.id, line, stream),
          onHeartbeat: (elapsedSec) => {
            pushCliLog(item.id, `… 升级进行中（已耗时 ${elapsedSec}s，仍在等待命令输出）`, 'stdout')
            flushLogBatch()
          }
        })

        let actualVer = null
        try {
          if (item.binPath) {
            actualVer = await readCliVersion(item.binPath, { timeoutMs: 12_000, retries: 2, retryDelayMs: 500 })
            if (!actualVer) {
              try {
                actualVer = extractVersionFromRealPath(fs.realpathSync(item.binPath))
              } catch {
                // ignore symlink read errors
              }
            }
          } else if (item.channel === 'npm') {
            const globals = await fetchNpmGlobals()
            actualVer = extractCleanVersion(globals[item.packageName])
          }
        } catch {
          // ignore
        }

        const prevVer = extractCleanVersion(item.installedVersion)
        const latestVer = extractCleanVersion(item.latestVersion)

        const upgradedDespiteWarning =
          !res.ok &&
          !res.cancelled &&
          Boolean(actualVer && prevVer) &&
          compareVersions(actualVer, prevVer) > 0

        const versionUnchangedAndOutdated =
          res.ok &&
          Boolean(actualVer && prevVer && latestVer) &&
          compareVersions(actualVer, prevVer) <= 0 &&
          compareVersions(latestVer, actualVer) > 0

        if (versionUnchangedAndOutdated) {
          activeRun.results[item.id] = {
            status: 'warn',
            detail: `命令已退出，当前仍为 ${actualVer}（最新 ${latestVer}）`
          }
          activeRun.succeeded += 1
          pushCliLog(
            item.id,
            `⚠ ${item.label} 升级命令已退出 0，但版本仍为 ${actualVer}（上游最新 ${latestVer}；可能是官方原生渠道尚未同步）`,
            'stdout'
          )
        } else if (res.ok || upgradedDespiteWarning) {
          const newVer = actualVer || latestVer
          activeRun.results[item.id] = {
            status: 'done',
            detail: newVer
              ? (upgradedDespiteWarning ? `已升级至 ${newVer}（有警告）` : `已升级至 ${newVer}`)
              : '升级命令已完成'
          }
          activeRun.succeeded += 1
          if (lastDiscovery && Array.isArray(lastDiscovery.items)) {
            const entry = lastDiscovery.items.find((x) => x.id === item.id)
            if (entry && newVer) {
              entry.installedVersion = newVer
              entry.outdated = latestVer ? compareVersions(latestVer, newVer) > 0 : false
              lastDiscovery.outdatedCount = lastDiscovery.items.filter((x) => x.outdated).length
            }
          }
          pushCliLog(
            item.id,
            upgradedDespiteWarning
              ? `✓ ${item.label} 已升级至 ${newVer}（命令返回 ${res.error}，详见上方日志）`
              : `✓ ${item.label} 升级完成（${newVer || '已校验'}）`,
            'stdout'
          )
          if (item.id === 'zcode') {
            try {
              const patchRes = patchZcodeStaticTitle({ zcodeBin: item.binPath || '/opt/homebrew/bin/zcode' })
              if (patchRes.ok) {
                pushCliLog(item.id, `✓ 已自动保持 ZCode 标签防抖补丁（${patchRes.status}）`, 'stdout')
              }
            } catch {
              // fail-open
            }
          }
        } else if (res.cancelled) {
          activeRun.results[item.id] = { status: 'skipped', detail: '已取消' }
          activeRun.skipped += 1
          pushCliLog(item.id, `⏹ ${item.label} 已取消`, 'stderr')
        } else {
          activeRun.results[item.id] = { status: 'failed', detail: res.error || '升级失败' }
          activeRun.failed += 1
          pushCliLog(item.id, `✗ ${item.label} 升级失败：${res.error}`, 'stderr')
        }
        activeRun.completed += 1
        flushLogBatch()
        broadcastCliState()
      }
    } catch (err) {
      console.error('[agent-toolkit] batch upgrade error:', err)
      pushCliLog('system', `✗ 升级任务异常：${String(err?.message || err)}`, 'stderr')
    } finally {
      if (activeRun) {
        activeRun.phase = 'refreshing'
        activeRun.currentId = null
        activeRun.currentLabel = '刷新 CLI 版本列表'
        pushCliLog('system', '↻ 正在重新校验全部 CLI 版本…', 'stdout')
        flushLogBatch()
        broadcastCliState()
      }
      try {
        lastDiscovery = await discoverAllClis({ refreshBrew: false })
      } catch {
        // keep previous snapshot
      }
      if (activeRun) {
        activeRun.running = false
        activeRun.phase = 'done'
        activeRun.currentId = null
        activeRun.currentLabel = null
        activeRun.itemStartedAt = null
        activeRun.finishedAt = Date.now()
      }
      abortController = null
      broadcastCliState()

      try {
        await orca.host.call('notifications.show', {
          title: 'CLI 更新完成',
          body: `成功 ${activeRun?.succeeded || 0} · 失败 ${activeRun?.failed || 0} · 跳过 ${activeRun?.skipped || 0}`
        })
      } catch {
        // ignore
      }
    }
  }

  async function startBatchUpgrade({ ids = null, forceBusy = false, skipBusyOverride = null, wait = false } = {}) {
    if (activeRun?.running) {
      return { ok: false, error: '已有升级任务正在运行中', run: activeRun }
    }
    if (!lastDiscovery) {
      lastDiscovery = await discoverAllClis({ refreshBrew: false })
    }
    const cfg = await getConfig()
    const skipBusy = typeof skipBusyOverride === 'boolean' ? skipBusyOverride : cfg.skipBusyClis

    const targets = ids
      ? lastDiscovery.items.filter((x) => ids.includes(x.id))
      : lastDiscovery.items.filter((x) => x.outdated)

    if (targets.length === 0) {
      return { ok: true, started: false, message: '没有需要升级的 CLI', run: activeRun }
    }

    abortController = new AbortController()
    activeRun = {
      running: true,
      phase: 'upgrading',
      startedAt: Date.now(),
      itemStartedAt: Date.now(),
      finishedAt: null,
      total: targets.length,
      completed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      currentId: targets[0]?.id || null,
      currentLabel: targets[0]?.label || null,
      results: Object.fromEntries(targets.map((t) => [t.id, { status: 'queued', detail: '排队中' }]))
    }
    broadcastCliState()

    const loopPromise = executeBatchLoop(targets, {
      skipBusy,
      forceBusy,
      timeoutMs: cfg.timeoutMs
    })

    if (wait) {
      await loopPromise
      return { ok: activeRun.failed === 0, run: activeRun }
    }

    // Return immediately so panel.request never hits Orca's 120s RPC deadline!
    loopPromise.catch((err) => console.error('[agent-toolkit] unhandled upgrade loop error:', err))
    return { ok: true, started: true, run: activeRun }
  }

  // --- Memory & Search panel handlers ---
  orca.panels.handle('memory.overview', async () => {
    const cfg = await getConfig()
    const [ov, cands] = await Promise.all([
      fetchOverview(cfg.vaultRoot),
      cachedCandidates ? Promise.resolve(cachedCandidates) : listHa500Candidates({ limit: 120 }).catch(() => null)
    ])
    if (cands) cachedCandidates = cands
    const ha500Pending = cands?.stats?.pendingTotal ?? cachedCandidates?.stats?.pendingTotal ?? null
    const merged = ov ? { ...ov, ha500PendingTotal: ha500Pending } : ov
    if (merged) cachedOverview = merged
    return merged
  })

  async function refreshMemoryHubData() {
    if (hubRefreshInFlight) return hubRefreshInFlight
    hubRefreshInFlight = (async () => {
      const cfg = await getConfig()
      const [ov, cat, cands, hub] = await Promise.all([
        fetchOverview(cfg.vaultRoot).catch(() => cachedOverview),
        queryMemoryCatalog({ vaultRoot: cfg.vaultRoot, category: 'curated', limit: 80 }).catch(() => cachedCatalog),
        listHa500Candidates({ limit: 120 }).catch(() => cachedCandidates),
        buildProjectHubSnapshot({ vaultRoot: cfg.vaultRoot, limit: 150, includeOrca: true, includeCodexDb: true }).catch(() => cachedProjectHub)
      ])
      if (cands) cachedCandidates = cands
      if (ov) {
        const ha500Pending = cands?.stats?.pendingTotal ?? cachedCandidates?.stats?.pendingTotal ?? null
        cachedOverview = { ...ov, ha500PendingTotal: ha500Pending }
      }
      if (cat?.ok) cachedCatalog = cat
      if (hub) cachedProjectHub = hub
      const snap = {
        overview: cachedOverview,
        catalog: cachedCatalog,
        candidates: cachedCandidates,
        projectHub: cachedProjectHub,
        ts: Date.now()
      }
      try {
        const safePush = buildSafeHubPostPayload(snap)
        orca.panels.post('memory:hubUpdate', safePush)
        if (cachedOverview && Buffer.byteLength(JSON.stringify(cachedOverview), 'utf8') <= MAX_PANEL_POST_BYTES) {
          orca.panels.post('memory:overview', cachedOverview)
        }
      } catch {
        // ignore if no panel open
      }
      return snap
    })().finally(() => {
      hubRefreshInFlight = null
    })
    return hubRefreshInFlight
  }

  async function openMemoryHub(tab = null, workspaceId = null) {
    const res = await openWorkspaceCustomEditor({
      orca,
      targetWorkspaceId: workspaceId || null,
      fileName: 'memory-hub.memhub',
      homeRelativePath: '.local/share/memfw/memory-hub.memhub',
      defaultContent: { kind: 'orca-memory-hub', version: 1 }
    })
    if (res.opened) {
      if (tab) {
        setTimeout(() => {
          try {
            orca.panels.post('memory:hubTab', { tab })
          } catch {
            // ignore
          }
        }, 250)
      }
      return res
    }
    try {
      await orca.host.call('notifications.show', {
        title: '打开记忆全景大屏失败',
        body: res.error || '未能打开记忆全景大屏，请检查当前工作区是否有效'
      })
    } catch {
      // ignore
    }
    return res
  }

  orca.panels.handle('memory.catalog', async (input) => {
    const cfg = await getConfig()
    const res = await queryMemoryCatalog({
      vaultRoot: cfg.vaultRoot,
      category: input?.category || 'curated',
      query: input?.query || '',
      limit: Number(input?.limit) || 80,
      offset: Number(input?.offset) || 0
    })
    if (res?.ok && (!input?.query) && (input?.category === 'curated' || !input?.category)) {
      cachedCatalog = res
    }
    return res
  })

  orca.panels.handle('memory.item', async (input) => {
    const cfg = await getConfig()
    return readMemoryItem({ vaultRoot: cfg.vaultRoot, id: input?.id || '' })
  })

  orca.panels.handle('memory.hubSnapshot', async (input) => {
    const force = Boolean(input?.refresh)
    if (force || (!cachedOverview && !cachedCatalog && !cachedProjectHub)) {
      return refreshMemoryHubData()
    }
    refreshMemoryHubData().catch(() => {})
    return {
      overview: cachedOverview,
      catalog: cachedCatalog,
      candidates: cachedCandidates,
      projectHub: cachedProjectHub,
      ts: Date.now(),
      cached: true
    }
  })

  orca.panels.handle('memory.openHub', async (input) =>
    openMemoryHub(input?.tab || null, input?.workspaceId || null)
  )

  orca.panels.handle('memory.search', async (input) => {
    const cfg = await getConfig()
    return runDualSearch({
      query: input?.query || '',
      agent: input?.agent || '',
      scope: input?.scope || 'all',
      vaultRoot: cfg.vaultRoot,
      redactOrcaHits: cfg.redactOrcaHits
    })
  })

  orca.panels.handle('memory.sessions', async (input) => {
    const cfg = await getConfig()
    return listRecentSessions(cfg.vaultRoot, Number(input?.limit) || 20)
  })

  orca.panels.handle('memory.handoff', async (input) => {
    const cfg = await getConfig()
    return buildHandoffPack(input?.sessionId, cfg.vaultRoot)
  })

  orca.panels.handle('memory.candidateRead', async (input) => {
    const cfg = await getConfig()
    return readCandidatePreview(input?.file, cfg.vaultRoot)
  })

  orca.panels.handle('memory.handoffToConductor', async (input) => {
    const text = String(input?.text || '').trim()
    if (!text) return { ok: false, error: '交接包内容为空' }
    const sid = String(input?.sessionId || '').slice(0, 14)
    const prompt = `请承接以下来自 memfw（${sid || '跨 Agent 项目合集'}）的已脱敏上下文，先核对当前仓库现状，再继续推进未完成事项：\n\n${text.slice(0, 6000)}`
    return enqueueConductorHandoff({
      prompt,
      source: 'memfw-handoff',
      title: sid || '跨 Agent 交接包',
      worktreePath: input?.worktreePath || null,
      openWorkbench: () => orca.host.call('commands.run', { action: 'conductor.workbench.open' })
    })
  })

  // --- Cross-Agent Project Hub handlers ---
  orca.panels.handle('projects.snapshot', async (input) => {
    const cfg = await getConfig()
    const hub = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: Number(input?.limit) || 150,
      includeOrca: input?.includeOrca !== false,
      includeCodexDb: input?.includeCodexDb !== false
    })
    cachedProjectHub = hub
    return hub
  })

  orca.panels.handle('projects.assign', async (input) => {
    const cfg = await getConfig()
    assignSessionToProject({
      sessionKey: input?.sessionKey,
      projectId: input?.projectId
    })
    const snapshot = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: 150,
      includeOrca: true,
      includeCodexDb: true
    })
    cachedProjectHub = snapshot
    return { ok: true, snapshot }
  })

  orca.panels.handle('projects.add', async (input) => {
    const cfg = await getConfig()
    const created = addCustomProject({
      name: input?.name,
      keywords: input?.keywords,
      repoPath: input?.repoPath
    })
    const snapshot = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: 90,
      includeOrca: true
    })
    return { ...created, snapshot }
  })

  orca.panels.handle('projects.bundle', async (input) => {
    const cfg = await getConfig()
    return buildProjectBundle({
      projectName: input?.projectName || '',
      sessions: Array.isArray(input?.sessions) ? input.sessions : [],
      vaultRoot: cfg.vaultRoot
    })
  })

  orca.panels.handle('projects.triage', async (input) => {
    const cfg = await getConfig()
    const hub = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: Number(input?.limit) || 120,
      includeOrca: true
    })
    const unassigned = hub.projects.find((p) => p.id === 'unassigned')?.sessions || []
    return triageUnassignedSessions({
      sessions: unassigned,
      projects: hub.projects
    })
  })

  orca.panels.handle('projects.applyTriage', async (input) => {
    const cfg = await getConfig()
    const applied = applyTriageBatch({
      items: Array.isArray(input?.items) ? input.items : []
    })
    const snapshot = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: 120,
      includeOrca: true
    })
    return { ...applied, snapshot }
  })

  orca.panels.handle('projects.digest', async (input) => {
    const cfg = await getConfig()
    return exportProjectDigest({
      projectName: input?.projectName || '',
      sessions: Array.isArray(input?.sessions) ? input.sessions : [],
      vaultRoot: cfg.vaultRoot
    })
  })

  orca.panels.handle('projects.saveDigest', async (input) => {
    const cfg = await getConfig()
    return saveDigestToMemfw({
      projectName: input?.projectName || '',
      markdown: input?.markdown || '',
      vaultRoot: cfg.vaultRoot
    })
  })

  orca.panels.handle('projects.mountSidebar', async (input) => {
    const cfg = await getConfig()
    const res = await mountProjectToOrcaSidebar({
      project: input?.project,
      sessions: Array.isArray(input?.sessions) ? input.sessions : []
    })
    const snapshot = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: 120,
      includeOrca: true
    })
    return { ...res, snapshot }
  })

  orca.panels.handle('projects.syncSidebar', async () => {
    const cfg = await getConfig()
    const hub = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: 120,
      includeOrca: true
    })
    const res = await syncAllProjectsToOrcaSidebar({
      projects: hub.projects
    })
    const snapshot = await buildProjectHubSnapshot({
      vaultRoot: cfg.vaultRoot,
      limit: 120,
      includeOrca: true
    })
    return { ...res, snapshot }
  })

  // --- Non-Dev Topic Library (isolated from Orca dev sidebar) ---
  let topicArchiveRunning = false

  orca.panels.handle('topics.state', async () => {
    return { ...readTopicLibrary(), running: topicArchiveRunning }
  })

  orca.panels.handle('topics.run', async (input) => {
    if (topicArchiveRunning) {
      return { ok: false, error: '非开发主题增量整理正在运行中' }
    }
    const cfg = await getConfig()
    topicArchiveRunning = true
    try {
      const res = await runTopicArchiver({
        vaultRoot: cfg.vaultRoot,
        days: typeof input?.days === 'number' ? input.days : 30,
        limit: typeof input?.limit === 'number' ? input.limit : 120,
        writeMemfw: input?.writeMemfw !== false,
        fullRescan: Boolean(input?.fullRescan)
      })
      const library = readTopicLibrary()
      return { ...res, library }
    } finally {
      topicArchiveRunning = false
    }
  })

  orca.panels.handle('topics.move', async (input) => {
    const cfg = await getConfig()
    const sessionId = String(input?.sessionId || '').trim()
    const bucket = String(input?.bucket || '').trim()
    if (!sessionId || !bucket) {
      return { ok: false, error: '缺少 sessionId 或目标分类' }
    }
    const res = await runTopicArchiver({
      vaultRoot: cfg.vaultRoot,
      moveSession: sessionId,
      moveBucket: bucket,
      writeMemfw: true
    })
    const library = readTopicLibrary()
    return { ...res, library }
  })

  // --- Authoritative memfw Memory Candidate Human Review ---
  orca.panels.handle('candidates.list', async (input) => {
    return listHa500Candidates({ limit: Number(input?.limit || 120) })
  })

  orca.panels.handle('candidates.show', async (input) => {
    return showHa500Candidate(input?.id || '')
  })

  orca.panels.handle('candidates.decide', async (input) => {
    const res = await decideHa500Candidate(input?.id || '', input?.decision || '', {
      reason: input?.reason || '',
      overrideTombstone: Boolean(input?.overrideTombstone)
    })
    if (res.ok) {
      const refreshed = await listHa500Candidates({ limit: 120 })
      cachedCandidates = refreshed
      return { ...res, list: refreshed }
    }
    return res
  })

  orca.panels.handle('candidates.decideBatch', async (input) => {
    const ids = Array.isArray(input?.ids) ? input.ids : []
    const res = await decideHa500CandidatesBatch(ids, input?.decision || '', {
      reason: input?.reason || '',
      overrideTombstone: Boolean(input?.overrideTombstone)
    })
    if (res.succeeded > 0) {
      const refreshed = await listHa500Candidates({ limit: 120 })
      cachedCandidates = refreshed
      return { ...res, list: refreshed }
    }
    return res
  })

  // --- Homelab & Ego-lite Browser Fleet handlers (Tailscale SSH + CrossDesk + Ego-lite) ---
  let cachedHomelab = null

  orca.panels.handle('homelab.status', async (input) => {
    const scope = input?.scope === 'all' ? 'all' : 'browser'
    const force = Boolean(input?.force)
    if (!force && cachedHomelab && cachedHomelab.scope === scope && Date.now() - (cachedHomelab.checkedAt || 0) < 20_000) {
      return { ...cachedHomelab, cached: true, routes: BROWSER_FLEET_NODES }
    }
    const res = await probeHomelabFleet({ scope })
    if (res.ok) cachedHomelab = res
    return { ...res, cached: false, routes: BROWSER_FLEET_NODES }
  })

  orca.panels.handle('homelab.checkEgo', async (input) => {
    return checkFleetEgoNode(input?.node || '')
  })

  orca.panels.handle('homelab.dispatch', async (input) => {
    const prompt = String(input?.prompt || '').trim()
    if (!prompt) return { ok: false, error: '指令为空' }
    return enqueueConductorHandoff({
      prompt,
      source: 'homelab',
      title: 'Homelab 机队指令',
      openWorkbench: () => orca.host.call('commands.run', { action: 'conductor.workbench.open' })
    })
  })

  // --- CLI Updater panel handlers ---
  orca.panels.handle('cli.state', async () => {
    if (!lastDiscovery) {
      await checkAllClis({ refreshBrew: false })
    }
    return cliSnapshot()
  })

  orca.panels.handle('cli.check', async (input) => {
    const disc = await checkAllClis({ refreshBrew: Boolean(input?.refreshBrew) })
    return { discovery: disc, run: activeRun }
  })

  orca.panels.handle('cli.upgradeAll', async (input) => {
    return startBatchUpgrade({
      ids: Array.isArray(input?.ids) ? input.ids : null,
      forceBusy: Boolean(input?.forceBusy),
      skipBusyOverride: typeof input?.skipBusy === 'boolean' ? input.skipBusy : null,
      wait: false
    })
  })

  orca.panels.handle('cli.cancel', async () => {
    if (abortController && activeRun?.running) {
      abortController.abort()
      return { ok: true }
    }
    return { ok: false }
  })

  orca.panels.handle('cli.clearLogs', async () => {
    cliLogs.length = 0
    broadcastCliState()
    return { ok: true }
  })

  // --- Blurt (口喷机) read-only & dispatch handlers ---
  orca.panels.handle('blurt.list', async (input) => {
    const res = await queryBlurtItems({
      state: input?.state || 'open',
      projectId: input?.projectId || '',
      query: input?.query || '',
      limit: Number(input?.limit) || 30
    })
    return {
      ...res,
      items: (res.items || []).map((item) => ({
        ...item,
        agentPrompt: buildBlurtAgentPrompt(item)
      }))
    }
  })

  orca.panels.handle('blurt.launch', async (input) => {
    try {
      return await launchBlurtApp(input?.action === 'app' ? 'app' : 'record')
    } catch (err) {
      return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 180) }
    }
  })

  orca.panels.handle('blurt.dispatchConductor', async (input) => {
    const item = input?.item
    if (!item || !item.uid) return { ok: false, error: 'missing Blurt item' }
    return dispatchBlurtItemToConductor(item, {
      openWorkbench: () => orca.host.call('commands.run', { action: 'conductor.workbench.open' })
    })
  })

  // --- Local Agent Bridge (StepFun OAuth + Custom CLI OpenAI-compatible gateway) ---
  orca.panels.handle('bridge.status', async (input) => {
    if (!agentBridge) {
      return {
        ok: false,
        running: false,
        error: bridgeStartError || '本地桥接网关未启动'
      }
    }
    return agentBridge.getStatus({ refreshAuth: Boolean(input?.refreshAuth) })
  })

  orca.panels.handle('bridge.initTemplate', async () => {
    try {
      const res = ensureCustomCliTemplate()
      const status = agentBridge ? await agentBridge.getStatus({ refreshAuth: false }) : null
      return { ok: true, ...res, status }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  })

  // --- Commands ---
  orca.commands.register('toolkit.openMemoryHub', async () => openMemoryHub())

  orca.commands.register('toolkit.refreshMemory', async () => {
    const cfg = await getConfig()
    const ov = await fetchOverview(cfg.vaultRoot)
    orca.panels.post('memory:overview', ov)
    orca.panels.post('toolkit:navigate', { module: 'memory', memTab: 'vault' })
    return ov
  })

  orca.commands.register('toolkit.checkClis', async () => {
    return checkAllClis({ refreshBrew: false })
  })

  orca.commands.register('toolkit.upgradeAllClis', async () => {
    return startBatchUpgrade({ wait: false })
  })

  orca.commands.register('toolkit.blurtRecord', async () => {
    return launchBlurtApp('record')
  })

  orca.commands.register('toolkit.archiveTopics', async () => {
    orca.panels.post('toolkit:navigate', { module: 'memory', memTab: 'topics' })
    if (topicArchiveRunning) return { ok: false, error: '非开发主题增量整理正在运行中' }
    const cfg = await getConfig()
    topicArchiveRunning = true
    try {
      const res = await runTopicArchiver({ vaultRoot: cfg.vaultRoot, days: 30, limit: 120, writeMemfw: true })
      const library = readTopicLibrary()
      orca.panels.post('topics:state', { ...library, running: false })
      return { ...res, library }
    } finally {
      topicArchiveRunning = false
    }
  })

  // Register integrated Workspace Views (项目导航) sidebar, commands, events & status bar
  let viewsLifecycle = null
  try {
    viewsLifecycle = await registerWorkspaceViews(orca)
  } catch (err) {
    console.error('[agent-toolkit] failed to initialize workspace views:', String(err?.message || err))
  }

  // Start loopback OpenAI-compatible agent bridge (StepFun OAuth + Custom CLI)
  try {
    const cfg = await getConfig()
    agentBridge = await startAgentBridge({ port: cfg.bridgePort })
  } catch (err) {
    bridgeStartError = String(err?.message || err)
    console.error('[agent-toolkit] failed to start local agent bridge:', bridgeStartError)
  }

  // Kick off background CLI check and Memory Hub cache warm-up so both paint instantly
  checkAllClis({ refreshBrew: false }).catch(() => {})
  refreshMemoryHubData().catch(() => {})

  return {
    async deactivate() {
      if (viewsLifecycle && typeof viewsLifecycle.deactivate === 'function') {
        const vl = viewsLifecycle
        viewsLifecycle = null
        await vl.deactivate()
      }
      if (logFlushTimer) {
        clearTimeout(logFlushTimer)
        logFlushTimer = null
      }
      if (abortController) {
        abortController.abort()
        abortController = null
      }
      if (agentBridge) {
        const b = agentBridge
        agentBridge = null
        await b.close()
      }
    }
  }
}
