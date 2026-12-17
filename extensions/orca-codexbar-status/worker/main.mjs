import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export function resolveFirstExisting(candidates, fallback) {
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // keep searching
    }
  }
  return fallback
}

export function resolveRuntimePaths(workerUrl = import.meta.url) {
  const workerDir = path.dirname(fileURLToPath(workerUrl))
  const repoRoot = path.resolve(workerDir, '..', '..', '..')
  const home = os.homedir()

  const snapshotScript = resolveFirstExisting(
    [
      path.join(repoRoot, 'scripts', 'codexbar_snapshot.py')
    ],
    path.join(repoRoot, 'scripts', 'codexbar_snapshot.py')
  )
  const snapshotPython = resolveFirstExisting(
    [
      path.join(repoRoot, '.venv', 'bin', 'python'),
      path.join(repoRoot, '.venv', 'bin', 'python3'),
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/usr/bin/python3'
    ],
    'python3'
  )
  const codexbarBin = resolveFirstExisting(
    [
      '/opt/homebrew/bin/codexbar',
      '/usr/local/bin/codexbar',
      path.join(home, '.local', 'bin', 'codexbar')
    ],
    'codexbar'
  )
  const orcaBin = resolveFirstExisting(
    [
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca',
      path.join(home, '.local', 'bin', 'orca')
    ],
    'orca'
  )
  return { repoRoot, snapshotScript, snapshotPython, codexbarBin, orcaBin }
}

const RUNTIME = resolveRuntimePaths()
const SNAPSHOT_DIR = path.join(os.homedir(), '.conductor', 'usage')
const SNAPSHOT_PATH = path.join(SNAPSHOT_DIR, 'codexbar-snapshot.json')
const SNAPSHOT_PYTHON = RUNTIME.snapshotPython
const SNAPSHOT_SCRIPT = RUNTIME.snapshotScript
const CODEXBAR_BIN = RUNTIME.codexbarBin
const ORCA_BIN = RUNTIME.orcaBin
const STALE_MS = 30 * 60 * 1000
const NATIVE_CHECK_MS = 2 * 60 * 1000
const DIRECT_CACHE_MS = 3 * 60 * 1000
const DIRECT_FAIL_BACKOFF_MS = 60 * 1000

const SNAPSHOT_ITEMS = [
  { id: 'cb-step', provKey: 'stepfun', nativeKey: null, glyph: '\uE001', label: 'StepFun 阶跃星辰' },
  { id: 'cb-kimi', provKey: 'kimi', nativeKey: 'kimi', glyph: '\uE002', label: 'Kimi' },
  { id: 'cb-cursor', provKey: 'cursor', nativeKey: 'cursor', glyph: '\uE003', label: 'Cursor' },
  { id: 'cb-manus', provKey: 'manus', nativeKey: null, glyph: '\uE004', label: 'Manus' }
]

const DIRECT_ITEMS = [
  { id: 'cb-mimo', provKey: 'mimo', glyph: '\uE005', label: 'MiMo 小米' },
  { id: 'cb-doubao', provKey: 'doubao', glyph: '\uE006', label: '豆包 / 火山方舟' },
  { id: 'cb-qwen', provKey: 'alibaba-token-plan', glyph: '\uE007', label: '千问 Qwen' }
]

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
  const maxUsed = maxPrimary !== null ? maxPrimary : maxExtra
  const resetsAt = maxPrimary !== null ? primaryReset : extraReset
  return { used: maxUsed, resetsAt }
}

function calmToneForUsed(used) {
  if (used !== null && used >= 95) return 'danger'
  return 'neutral'
}

function formatReset(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function readCodexBarSnapshot() {
  try {
    const raw = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'))
    const byProvider = new Map()
    for (const p of raw?.providers ?? []) {
      if (p && typeof p.provider === 'string') {
        byProvider.set(p.provider, p)
      }
    }
    const updatedMs = raw?.updatedAt ? Date.parse(raw.updatedAt) : NaN
    const ageMs = Number.isFinite(updatedMs) ? Math.max(0, Date.now() - updatedMs) : null
    return { ok: true, byProvider, updatedAt: raw?.updatedAt ?? null, ageMs, stale: ageMs !== null && ageMs > STALE_MS }
  } catch (err) {
    return { ok: false, byProvider: new Map(), updatedAt: null, ageMs: null, stale: true, error: String(err?.message || err) }
  }
}

function ageLabel(ageMs) {
  if (ageMs === null) return '未知'
  const sec = Math.floor(ageMs / 1000)
  if (sec < 60) return `${sec}s 前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m 前`
  return `${Math.floor(min / 60)}h ${min % 60}m 前`
}

let nativeOkCache = { checkedAt: 0, okSet: new Set() }

async function getNativeOkProviders(force = false) {
  const now = Date.now()
  if (!force && nativeOkCache.checkedAt > 0 && now - nativeOkCache.checkedAt < NATIVE_CHECK_MS) {
    return nativeOkCache.okSet
  }
  try {
    const { stdout } = await execFileAsync(ORCA_BIN, ['account', 'list', '--json'], {
      timeout: 8000,
      maxBuffer: 1024 * 1024
    })
    const rl = JSON.parse(stdout)?.result?.rateLimits ?? {}
    const okSet = new Set()
    for (const key of ['kimi', 'cursor']) {
      if (rl[key]?.status === 'ok') okSet.add(key)
    }
    nativeOkCache = { checkedAt: now, okSet }
  } catch {
    // Keep last known set on transient error.
  }
  return nativeOkCache.okSet
}

const directCache = new Map()

async function fetchDirectCodexBar(provKey, force = false) {
  const now = Date.now()
  const prev = directCache.get(provKey)
  if (!force && prev) {
    if (prev.fetchedAt > 0 && now - prev.fetchedAt < DIRECT_CACHE_MS) {
      return prev
    }
    if (prev.failedAt > 0 && now - prev.failedAt < DIRECT_FAIL_BACKOFF_MS) {
      return prev
    }
  }
  try {
    const { stdout } = await execFileAsync(
      CODEXBAR_BIN,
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
    if (u?.primary) {
      pushWin('主额度', u.primary.usedPercent, u.primary.resetsAt, u.primary.resetDescription)
    }
    if (u?.secondary) {
      pushWin('次额度', u.secondary.usedPercent, u.secondary.resetsAt, u.secondary.resetDescription)
    }
    for (const ex of u?.extraRateWindows ?? []) {
      if (ex?.window) {
        pushWin(ex.title || ex.id || '窗口', ex.window.usedPercent, ex.window.resetsAt, ex.window.resetDescription)
      }
    }
    if (windows.length > 0) {
      let best = windows[0]
      for (const w of windows) {
        if (w.used > best.used) best = w
      }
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
    // Keep last known value on transient timeout and back off retries.
  }
  const backoffEntry = {
    ...(prev || { fetchedAt: 0, used: null, resetsAt: null, detail: '', desc: null }),
    failedAt: now
  }
  directCache.set(provKey, backoffEntry)
  return backoffEntry
}

export default async function activate(orca) {
  let refreshing = false
  let lastSummary = 'CodexBar 正在读取额度…'
  let disposed = false
  let updateInFlight = null
  let pendingForceSlow = false

  async function runUpdateBar({ forceSlow = false, skipSlow = false } = {}) {
    if (disposed) return
    const snap = readCodexBarSnapshot()
    let nativeOk = nativeOkCache.okSet
    let mimoData = directCache.get('mimo') || { fetchedAt: 0, used: null, resetsAt: null, detail: '', desc: null }
    let doubaoData = directCache.get('doubao') || { fetchedAt: 0, used: null, resetsAt: null, detail: '', desc: null }
    let qwenData = directCache.get('alibaba-token-plan') || { fetchedAt: 0, used: null, resetsAt: null, detail: '', desc: null }
    if (!skipSlow) {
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
    const updates = [
      orca.host.call('statusBar.update', {
        id: 'cb-refresh',
        icon: 'refresh',
        text: refreshing ? '…' : '',
        tone: snap.stale ? 'warning' : 'neutral',
        tooltip: refreshing
          ? '正在刷新 CodexBar 全部额度…'
          : `CodexBar 额度（更新于 ${age}${staleSuffix}）\n点击立即刷新`,
        visible: true
      })
    ]

    for (const item of SNAPSHOT_ITEMS) {
      const entry = snap.byProvider.get(item.provKey)
      const { used, resetsAt } = maxUsedWindow(entry)
      const shortName = item.label.split(' ')[0]
      summaryParts.push(`${shortName} ${used ?? '—'}%`)

      const hiddenByNative = Boolean(item.nativeKey && nativeOk.has(item.nativeKey))
      const left = used !== null ? `剩余 ${Math.max(0, 100 - used)}%` : '暂无数据'
      const resetTxt = resetsAt ? ` · 重置 ${formatReset(resetsAt)}` : ''
      const pct = used !== null ? `${used}%` : '—'

      updates.push(
        orca.host.call('statusBar.update', {
          id: item.id,
          text: `${item.glyph} ${pct}`,
          tone: calmToneForUsed(used),
          tooltip: `${item.label} · 已用 ${used ?? '—'}% (${left})${resetTxt}\n来源: CodexBar (${age})${staleSuffix}`,
          visible: !hiddenByNative
        })
      )
    }

    for (const item of DIRECT_ITEMS) {
      const data = directByKey[item.provKey]
      const used = data?.used ?? null
      const shortName = item.label.split(' ')[0]
      summaryParts.push(`${shortName} ${used ?? '—'}%`)

      const left = used !== null ? `剩余 ${Math.max(0, 100 - used)}%` : '暂无数据'
      const resetTxt = data?.resetsAt ? ` · 重置 ${formatReset(data.resetsAt)}` : ''
      const extraLine = data?.detail ? `\n明细: ${data.detail}` : ''
      const pct = used !== null ? `${used}%` : '—'

      updates.push(
        orca.host.call('statusBar.update', {
          id: item.id,
          text: `${item.glyph} ${pct}`,
          tone: calmToneForUsed(used),
          tooltip: `${item.label} · 已用 ${used ?? '—'}% (${left})${resetTxt}${extraLine}\n来源: CodexBar 实时`,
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

  orca.commands.register('codexbar.summary', async () => {
    await updateBar(true)
    await orca.host.call('notifications.show', {
      title: 'CodexBar 实时额度',
      body: lastSummary
    })
    return lastSummary
  })

  orca.commands.register('codexbar.refresh', async () => {
    if (refreshing) return 'Refresh already in progress.'
    if (!fs.existsSync(SNAPSHOT_SCRIPT)) {
      await orca.host.call('notifications.show', {
        title: 'CodexBar 刷新不可用',
        body: `未找到快照脚本：${SNAPSHOT_SCRIPT}`
      })
      return 'CodexBar snapshot script missing.'
    }
    refreshing = true
    await updateBar(false, { skipSlow: true })
    try {
      await execFileAsync(
        SNAPSHOT_PYTHON,
        [SNAPSHOT_SCRIPT, '--codexbar', CODEXBAR_BIN, '--output', SNAPSHOT_PATH],
        { timeout: 45_000, maxBuffer: 1024 * 1024 }
      )
    } catch (err) {
      await orca.host.call('notifications.show', {
        title: 'CodexBar 刷新失败',
        body: String(err?.message || err).slice(0, 160)
      })
    } finally {
      refreshing = false
      await updateBar(true)
    }
    return lastSummary
  })

  // Render cached snapshot immediately so plugin activation never blocks startup, then probe live CLI asynchronously
  await updateBar(false, { skipSlow: true })
  let initSlowTimer = setTimeout(() => {
    initSlowTimer = null
    if (!disposed) void updateBar(true).catch(() => {})
  }, 20)
  initSlowTimer.unref?.()

  let debounce = null
  let watcher = null
  try {
    watcher = fs.watch(SNAPSHOT_DIR, (_event, filename) => {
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
    // Fallback to periodic timer below
  }

  const timer = setInterval(() => {
    if (!disposed) void updateBar(false)
  }, 60_000)
  timer.unref?.()

  return {
    deactivate() {
      disposed = true
      if (initSlowTimer) {
        clearTimeout(initSlowTimer)
        initSlowTimer = null
      }
      if (debounce) {
        clearTimeout(debounce)
        debounce = null
      }
      clearInterval(timer)
      if (watcher) {
        try {
          watcher.close()
        } catch {
          // ignore
        }
        watcher = null
      }
    }
  }
}
