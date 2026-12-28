/**
 * worker/orchestrator/codexbar-statusbar.mjs — Absorbed CodexBar Status Bar Capability (v19.1.0)
 *
 * Consolidates `extensions/orca-codexbar-status` directly into `local.conductor` so Orca only
 * needs a single Super-Agent plugin while keeping the 8 left-aligned vendor quota logo items.
 * Zero runtime npm deps; clean `stop()` lifecycle; self-contained font & snapshot script resolution.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const SNAPSHOT_ITEMS = Object.freeze([
  { id: 'cb-step', provKey: 'stepfun', nativeKey: null, glyph: '\uE001', label: 'StepFun 阶跃星辰' },
  { id: 'cb-kimi', provKey: 'kimi', nativeKey: 'kimi', glyph: '\uE002', label: 'Kimi' },
  { id: 'cb-cursor', provKey: 'cursor', nativeKey: 'cursor', glyph: '\uE003', label: 'Cursor' },
  { id: 'cb-manus', provKey: 'manus', nativeKey: null, glyph: '\uE004', label: 'Manus' }
])

const DIRECT_ITEMS = Object.freeze([
  { id: 'cb-mimo', provKey: 'mimo', glyph: '\uE005', label: 'MiMo 小米' },
  { id: 'cb-doubao', provKey: 'doubao', glyph: '\uE006', label: '豆包 / 火山方舟' },
  { id: 'cb-qwen', provKey: 'alibaba-token-plan', glyph: '\uE007', label: '千问 Qwen' }
])

const STALE_MS = 30 * 60 * 1000
const NATIVE_CHECK_MS = 2 * 60 * 1000
const DIRECT_CACHE_MS = 3 * 60 * 1000
const DIRECT_FAIL_BACKOFF_MS = 60 * 1000

function resolveFirstExisting(candidates, fallback) {
  for (const c of candidates) {
    if (!c) continue
    try {
      if (fs.existsSync(c)) return c
    } catch {
      // continue
    }
  }
  return fallback
}

export function resolveCodexBarPaths(moduleUrl = import.meta.url) {
  const dir = path.dirname(fileURLToPath(moduleUrl))
  const pluginRoot = path.resolve(dir, '..', '..')
  const repoRoot = path.resolve(pluginRoot, '..', '..')
  const home = os.homedir()
  return {
    snapshotScript: resolveFirstExisting(
      [
        path.join(pluginRoot, 'scripts', 'codexbar_snapshot.py'),
        path.join(repoRoot, 'scripts', 'codexbar_snapshot.py')
      ],
      path.join(pluginRoot, 'scripts', 'codexbar_snapshot.py')
    ),
    snapshotPython: resolveFirstExisting(
      [
        path.join(repoRoot, '.venv', 'bin', 'python'),
        path.join(repoRoot, '.venv', 'bin', 'python3'),
        '/opt/homebrew/bin/python3',
        '/usr/local/bin/python3',
        '/usr/bin/python3'
      ],
      'python3'
    ),
    codexbarBin: resolveFirstExisting(
      ['/opt/homebrew/bin/codexbar', '/usr/local/bin/codexbar', path.join(home, '.local', 'bin', 'codexbar')],
      'codexbar'
    ),
    orcaBin: resolveFirstExisting(
      ['/opt/homebrew/bin/orca', '/usr/local/bin/orca', path.join(home, '.local', 'bin', 'orca')],
      'orca'
    )
  }
}

export function clampUsedPercent(raw, resetsAt = null, nowMs = Date.now()) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  if (resetsAt) {
    const resetMs = Date.parse(resetsAt)
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return 0
  }
  return Math.min(100, Math.max(0, Math.round(raw)))
}

export function maxUsedWindow(entry, nowMs = Date.now()) {
  const windows = Array.isArray(entry?.windows) ? entry.windows : []
  let maxPrimary = null
  let primaryReset = null
  let maxExtra = null
  let extraReset = null
  for (const w of windows) {
    const used = clampUsedPercent(w?.used_percent, w?.resets_at_utc || null, nowMs)
    if (used === null) continue
    if (w.role === 'extra') {
      if (maxExtra === null || used > maxExtra) {
        maxExtra = used
        extraReset = w.resets_at_utc || null
      }
    } else if (maxPrimary === null || used > maxPrimary) {
      maxPrimary = used
      primaryReset = w.resets_at_utc || null
    }
  }
  return {
    used: maxPrimary !== null ? maxPrimary : maxExtra,
    resetsAt: maxPrimary !== null ? primaryReset : extraReset
  }
}

function calmToneForUsed(used) {
  return used !== null && used >= 95 ? 'danger' : 'neutral'
}

function formatReset(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function ageLabel(ageMs) {
  if (ageMs === null) return '未知'
  const sec = Math.floor(ageMs / 1000)
  if (sec < 60) return `${sec}s 前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m 前`
  return `${Math.floor(min / 60)}h ${min % 60}m 前`
}

export function startCodexBarStatusBar(
  orca,
  {
    trackDisposable = () => {},
    disablePoller = false,
    snapshotPath = path.join(os.homedir(), '.conductor', 'usage', 'codexbar-snapshot.json'),
    paths = resolveCodexBarPaths()
  } = {}
) {
  let refreshing = false
  let lastSummary = 'CodexBar 正在读取额度…'
  let disposed = false
  let updateInFlight = null
  let pendingForceSlow = false
  let nativeOkCache = { checkedAt: 0, okSet: new Set() }
  const directCache = new Map()
  const snapshotDir = path.dirname(snapshotPath)

  function readSnapshot() {
    try {
      const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
      const byProvider = new Map()
      for (const p of raw?.providers ?? []) {
        if (p && typeof p.provider === 'string') byProvider.set(p.provider, p)
      }
      const updatedMs = raw?.updatedAt ? Date.parse(raw.updatedAt) : NaN
      const ageMs = Number.isFinite(updatedMs) ? Math.max(0, Date.now() - updatedMs) : null
      return { ok: true, byProvider, updatedAt: raw?.updatedAt ?? null, ageMs, stale: ageMs !== null && ageMs > STALE_MS }
    } catch (err) {
      return { ok: false, byProvider: new Map(), updatedAt: null, ageMs: null, stale: true, error: String(err?.message || err) }
    }
  }

  async function getNativeOkProviders(force = false) {
    const now = Date.now()
    if (!force && nativeOkCache.checkedAt > 0 && now - nativeOkCache.checkedAt < NATIVE_CHECK_MS) {
      return nativeOkCache.okSet
    }
    try {
      const { stdout } = await execFileAsync(paths.orcaBin, ['account', 'list', '--json'], { timeout: 8000, maxBuffer: 1024 * 1024 })
      const rl = JSON.parse(stdout)?.result?.rateLimits ?? {}
      const okSet = new Set()
      for (const key of ['kimi', 'cursor']) if (rl[key]?.status === 'ok') okSet.add(key)
      nativeOkCache = { checkedAt: now, okSet }
    } catch {
      // Keep last known set on transient error.
    }
    return nativeOkCache.okSet
  }

  async function fetchDirectCodexBar(provKey, force = false) {
    const now = Date.now()
    const prev = directCache.get(provKey)
    if (!force && prev) {
      if (prev.fetchedAt > 0 && now - prev.fetchedAt < DIRECT_CACHE_MS) return prev
      if (prev.failedAt > 0 && now - prev.failedAt < DIRECT_FAIL_BACKOFF_MS) return prev
    }
    try {
      const { stdout } = await execFileAsync(
        paths.codexbarBin,
        ['usage', '--provider', provKey, '--format', 'json'],
        { timeout: 15_000, maxBuffer: 1024 * 1024 }
      )
      const arr = JSON.parse(stdout)
      const u = Array.isArray(arr) ? arr[0]?.usage : arr?.usage
      const windows = []
      const pushWin = (title, rawUsed, resetsAt, desc) => {
        const used = clampUsedPercent(rawUsed, resetsAt, now)
        if (used === null) return
        windows.push({ title, used, resetsAt: resetsAt || null, desc: desc || null })
      }
      if (u?.primary) pushWin('主额度', u.primary.usedPercent, u.primary.resetsAt, u.primary.resetDescription)
      if (u?.secondary) pushWin('次额度', u.secondary.usedPercent, u.secondary.resetsAt, u.secondary.resetDescription)
      for (const ex of u?.extraRateWindows ?? []) {
        if (ex?.window) pushWin(ex.title || ex.id || '窗口', ex.window.usedPercent, ex.window.resetsAt, ex.window.resetDescription)
      }
      if (windows.length > 0) {
        const best = windows.reduce((acc, w) => (w.used > acc.used ? w : acc), windows[0])
        const entry = {
          fetchedAt: now,
          failedAt: 0,
          used: best.used,
          resetsAt: best.resetsAt,
          detail: windows.map((w) => `${w.title} ${w.used}%`).join(' · '),
          desc: best.desc
        }
        directCache.set(provKey, entry)
        return entry
      }
    } catch {
      // Back off retries on transient timeout.
    }
    const backoff = { ...(prev || { fetchedAt: 0, used: null, resetsAt: null, detail: '', desc: null }), failedAt: now }
    directCache.set(provKey, backoff)
    return backoff
  }

  async function runUpdateBar({ forceSlow = false, skipSlow = false } = {}) {
    if (disposed || typeof orca?.host?.call !== 'function') return
    const snap = readSnapshot()
    let nativeOk = nativeOkCache.okSet
    let mimoData = directCache.get('mimo') || { used: null, resetsAt: null, detail: '' }
    let doubaoData = directCache.get('doubao') || { used: null, resetsAt: null, detail: '' }
    let qwenData = directCache.get('alibaba-token-plan') || { used: null, resetsAt: null, detail: '' }
    if (!skipSlow && !disablePoller) {
      ;[nativeOk, mimoData, doubaoData, qwenData] = await Promise.all([
        getNativeOkProviders(forceSlow),
        fetchDirectCodexBar('mimo', forceSlow),
        fetchDirectCodexBar('doubao', forceSlow),
        fetchDirectCodexBar('alibaba-token-plan', forceSlow)
      ])
    }
    if (disposed) return
    const directByKey = { mimo: mimoData, doubao: doubaoData, 'alibaba-token-plan': qwenData }
    const age = ageLabel(snap.ageMs)
    const staleSuffix = snap.stale ? ' (快照可能过期)' : ''
    const summaryParts = []
    const updates = []

    for (const item of SNAPSHOT_ITEMS) {
      const { used, resetsAt } = maxUsedWindow(snap.byProvider.get(item.provKey))
      summaryParts.push(`${item.label.split(' ')[0]} ${used ?? '—'}%`)
      const hiddenByNative = Boolean(item.nativeKey && nativeOk.has(item.nativeKey))
      const left = used !== null ? `剩余 ${Math.max(0, 100 - used)}%` : '暂无数据'
      updates.push(
        orca.host.call('statusBar.update', {
          id: item.id,
          text: `${item.glyph} ${used !== null ? `${used}%` : '—'}`,
          tone: calmToneForUsed(used),
          tooltip: `${item.label} · 已用 ${used ?? '—'}% (${left})${resetsAt ? ` · 重置 ${formatReset(resetsAt)}` : ''}\n来源: CodexBar (${age})${staleSuffix}`,
          visible: !hiddenByNative
        })
      )
    }

    for (const item of DIRECT_ITEMS) {
      const data = directByKey[item.provKey]
      const used = data?.used ?? null
      summaryParts.push(`${item.label.split(' ')[0]} ${used ?? '—'}%`)
      const left = used !== null ? `剩余 ${Math.max(0, 100 - used)}%` : '暂无数据'
      updates.push(
        orca.host.call('statusBar.update', {
          id: item.id,
          text: `${item.glyph} ${used !== null ? `${used}%` : '—'}`,
          tone: calmToneForUsed(used),
          tooltip: `${item.label} · 已用 ${used ?? '—'}% (${left})${data?.resetsAt ? ` · 重置 ${formatReset(data.resetsAt)}` : ''}${data?.detail ? `\n明细: ${data.detail}` : ''}\n来源: CodexBar 实时`,
          visible: true
        })
      )
    }

    lastSummary = `CodexBar: ${summaryParts.join(' · ')} (${age})`
    await Promise.allSettled(updates)
  }

  async function updateBar(forceSlow = false, { skipSlow = false } = {}) {
    if (disposed) return
    if (updateInFlight) {
      if (forceSlow) pendingForceSlow = true
      await updateInFlight
      return
    }
    const run = (async () => {
      try {
        await runUpdateBar({ forceSlow, skipSlow })
      } finally {
        updateInFlight = null
      }
      if (!disposed && pendingForceSlow) {
        const nextForce = pendingForceSlow
        pendingForceSlow = false
        await updateBar(nextForce)
      }
    })()
    updateInFlight = run
    await run
  }

  trackDisposable(
    orca.commands.register('codexbar.summary', async () => {
      await updateBar(true)
      await orca.host.call('notifications.show', { title: 'CodexBar 实时额度', body: lastSummary }).catch(() => {})
      return lastSummary
    })
  )

  trackDisposable(
    orca.commands.register('codexbar.refresh', async () => {
      if (refreshing) return 'Refresh already in progress.'
      if (!fs.existsSync(paths.snapshotScript)) {
        await orca.host.call('notifications.show', {
          title: 'CodexBar 刷新不可用',
          body: `未找到快照脚本：${paths.snapshotScript}`
        }).catch(() => {})
        return 'CodexBar snapshot script missing.'
      }
      refreshing = true
      await updateBar(false, { skipSlow: true })
      try {
        await execFileAsync(
          paths.snapshotPython,
          [paths.snapshotScript, '--codexbar', paths.codexbarBin, '--output', snapshotPath],
          { timeout: 45_000, maxBuffer: 1024 * 1024 }
        )
      } catch (err) {
        await orca.host.call('notifications.show', {
          title: 'CodexBar 刷新失败',
          body: String(err?.message || err).slice(0, 160)
        }).catch(() => {})
      } finally {
        refreshing = false
        await updateBar(true)
      }
      return lastSummary
    })
  )

  let initSlowTimer = null
  let debounce = null
  let watcher = null
  let timer = null

  if (!disablePoller) {
    void updateBar(false, { skipSlow: true }).catch(() => {})
    initSlowTimer = setTimeout(() => {
      initSlowTimer = null
      if (!disposed) void updateBar(true).catch(() => {})
    }, 20)
    initSlowTimer.unref?.()

    try {
      watcher = fs.watch(snapshotDir, (_ev, filename) => {
        if (disposed) return
        if (!filename || filename === 'codexbar-snapshot.json') {
          if (debounce) clearTimeout(debounce)
          debounce = setTimeout(() => {
            debounce = null
            if (!disposed) void updateBar(false)
          }, 500)
        }
      })
      watcher.unref?.()
    } catch {
      // Periodic timer handles fallback.
    }

    timer = setInterval(() => {
      if (!disposed) void updateBar(false)
    }, 60_000)
    timer.unref?.()
  }

  const stop = () => {
    disposed = true
    if (initSlowTimer) { clearTimeout(initSlowTimer); initSlowTimer = null }
    if (debounce) { clearTimeout(debounce); debounce = null }
    if (timer) { clearInterval(timer); timer = null }
    if (watcher) {
      try { watcher.close() } catch { /* ignore */ }
      watcher = null
    }
  }
  trackDisposable({ dispose: stop })

  return { updateBar, stop }
}
