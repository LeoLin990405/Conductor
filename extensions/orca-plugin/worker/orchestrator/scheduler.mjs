/**
 * worker/orchestrator/scheduler.mjs — Unified Scheduler & Event-Driven Liveness Engine (Conductor v10.6)
 *
 * Consolidates:
 *   - Part 1: Cron / Daily / Blurt Auto-Scheduler (`createAutoScheduler`, `pollBlurtAutoItems`, `isScheduleDue`)
 *   - Part 2: Event-Store-Driven Wakeup Scheduler & Liveness Engine (`evaluateJobLiveness`,
 *             `detectEmptyWorkerExit`, `extractStreamKey`, `reconcileInterruptedJobs`, ...)
 */

import {
  GITHUB_INTAKE_CONFIG_PATH,
  GITHUB_INTAKE_STATE_PATH,
  loadGithubIntakeConfig,
  pollGithubIntakeItems
} from './github-intake.mjs'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { readThreadEvents } from './chat-store.mjs'

// ═══════════════════════════════════════════════════════════════════════════════
// Part 1: Cron / Daily / Blurt Auto-Scheduler
// ═══════════════════════════════════════════════════════════════════════════════

const execFileAsync = promisify(execFile)

export const SCHEDULES_STORE_PATH = path.join(os.homedir(), '.conductor', 'schedules.json')
export const DEFAULT_BLURT_DB_PATH = path.join(os.homedir(), '.blurt', 'index.db')

const DEFAULT_STORE = {
  blurtAutoEnabled: false,
  blurtTag: '#auto',
  ingestedBlurtUids: [],
  failedBlurtItems: [],
  lastBlurtPollAt: null,
  lastBlurtError: null,
  schedules: []
}

function localDayKey(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function localMinutesOfDay(date = new Date()) {
  return date.getHours() * 60 + date.getMinutes()
}

function parseDailyMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim())
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  return hh * 60 + mm
}

export function loadSchedulerStore(storePath = SCHEDULES_STORE_PATH) {
  try {
    if (fs.existsSync(storePath)) {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'))
      return {
        blurtAutoEnabled: Boolean(raw?.blurtAutoEnabled),
        blurtTag: typeof raw?.blurtTag === 'string' && raw.blurtTag.trim() ? raw.blurtTag.trim() : '#auto',
        ingestedBlurtUids: Array.isArray(raw?.ingestedBlurtUids) ? raw.ingestedBlurtUids.slice(-300) : [],
        failedBlurtItems: Array.isArray(raw?.failedBlurtItems) ? raw.failedBlurtItems.slice(-10) : [],
        lastBlurtPollAt: raw?.lastBlurtPollAt || null,
        lastBlurtError: raw?.lastBlurtError || null,
        schedules: Array.isArray(raw?.schedules) ? raw.schedules : []
      }
    }
  } catch {
    // fallback to defaults
  }
  return { ...DEFAULT_STORE, ingestedBlurtUids: [], failedBlurtItems: [], schedules: [] }
}

export function saveSchedulerStore(store, storePath = SCHEDULES_STORE_PATH) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true })
  const tmp = `${storePath}.${process.pid}.tmp`
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        updatedAt: Date.now(),
        blurtAutoEnabled: Boolean(store.blurtAutoEnabled),
        blurtTag: store.blurtTag || '#auto',
        ingestedBlurtUids: (store.ingestedBlurtUids || []).slice(-300),
        failedBlurtItems: (store.failedBlurtItems || []).slice(-10),
        lastBlurtPollAt: store.lastBlurtPollAt || null,
        lastBlurtError: store.lastBlurtError || null,
        schedules: store.schedules || []
      },
      null,
      2
    ) + '\n',
    'utf8'
  )
  fs.renameSync(tmp, storePath)
}

/**
 * Pure due check for a schedule (supports daily wall-clock HH:MM or interval minutes).
 */
export function isScheduleDue(schedule, now = new Date()) {
  if (!schedule || !schedule.enabled) return false
  const nowMs = now.getTime()
  if (schedule.kind === 'daily') {
    const targetMin = parseDailyMinutes(schedule.dailyAt)
    if (targetMin === null) return false
    const today = localDayKey(now)
    if (schedule.lastRunDay === today) return false
    return localMinutesOfDay(now) >= targetMin
  }
  const intervalMin = Math.max(5, Number(schedule.intervalMin) || 60)
  if (!schedule.lastRunAt) return true
  return nowMs - Number(schedule.lastRunAt) >= intervalMin * 60_000
}

/**
 * Read open Blurt items matching `tag` from `~/.blurt/index.db` read-only with SQLITE_BUSY retry.
 */
export async function pollBlurtAutoItems({
  dbPath = DEFAULT_BLURT_DB_PATH,
  tag = '#auto',
  limit = 10,
  retries = 3
} = {}) {
  if (!fs.existsSync(dbPath)) {
    return { ok: true, available: false, items: [], error: null }
  }
  const script = [
    'import json, sqlite3, sys',
    'db, tag, lim = sys.argv[1], sys.argv[2].strip().lower(), int(sys.argv[3])',
    'tag_bare = tag.lstrip("#")',
    'conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=3.0)',
    'conn.row_factory = sqlite3.Row',
    'cur = conn.cursor()',
    'rows = cur.execute("""SELECT i.uid, i.item_id, i.kind, i.title, COALESCE(NULLIF(i.body, \'\'), i.quote, \'\') AS summary, i.body, i.quote, i.tags, i.state, i.severity, i.created AS created_at, i.created, i.updated, p.name AS project_name, p.path AS project_path FROM items i LEFT JOIN projects p ON p.id = i.project_id WHERE i.state IN (\'new\', \'todo\', \'handed_off\', \'in_progress\', \'to_verify\') ORDER BY i.updated DESC, i.created DESC LIMIT 80""").fetchall()',
    'out = []',
    'for r in rows:',
    '    hay = f"{r[\'title\'] or \'\'} {r[\'body\'] or \'\'} {r[\'quote\'] or \'\'} {r[\'tags\'] or \'\'}".lower()',
    '    tag_tokens = [t.strip().lstrip("#").lower() for t in (r[\'tags\'] or \'\').replace(",", " ").split() if t.strip()]',
    '    if (tag and tag in hay) or (tag_bare and tag_bare in tag_tokens):',
    '        out.append(dict(r))',
    '        if len(out) >= lim: break',
    'conn.close()',
    'sys.stdout.write(json.dumps(out, ensure_ascii=False))'
  ].join('\n')

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const { stdout } = await execFileAsync('python3', ['-c', script, dbPath, tag, String(limit)], {
        timeout: 8000,
        maxBuffer: 1024 * 1024
      })
      const items = JSON.parse(String(stdout || '[]').trim() || '[]')
      return { ok: true, available: true, items: Array.isArray(items) ? items : [], error: null }
    } catch (err) {
      const msg = String(err?.stderr || err?.message || err)
      if ((msg.includes('SQLITE_BUSY') || msg.includes('database is locked')) && attempt < retries) {
        await new Promise((r) => setTimeout(r, attempt * 400))
        continue
      }
      return { ok: false, available: true, items: [], error: msg.slice(0, 200) }
    }
  }
  return { ok: false, available: true, items: [], error: 'SQLITE_BUSY retries exhausted' }
}

/**
 * Create the hardened Conductor Auto-Scheduler (re-entrancy lock, visible errors, idempotent intake).
 */
export function createAutoScheduler({
  superAgent,
  storePath = SCHEDULES_STORE_PATH,
  blurtDbPath = DEFAULT_BLURT_DB_PATH,
  blurtPoller = null,
  githubIntakeConfigPath = GITHUB_INTAKE_CONFIG_PATH,
  githubIntakeStatePath = GITHUB_INTAKE_STATE_PATH,
  githubIntakePoller = null,
  onIdleTick = null,
  onNotify = null,
  onChange = null
} = {}) {
  let store = loadSchedulerStore(storePath)
  let lastGithubPollAt = 0
  let timer = null
  let ticking = false
  let stopped = false

  function persist() {
    try {
      saveSchedulerStore(store, storePath)
    } catch {
      // ignore disk failure
    }
    if (typeof onChange === 'function') {
      try {
        onChange(getSnapshot())
      } catch {
        // ignore
      }
    }
  }

  function getSnapshot() {
    return {
      storePath,
      blurtAutoEnabled: store.blurtAutoEnabled,
      blurtTag: store.blurtTag,
      ingestedBlurtCount: store.ingestedBlurtUids.length,
      failedBlurtItems: (store.failedBlurtItems || []).map((x) => ({ ...x })),
      lastBlurtPollAt: store.lastBlurtPollAt,
      lastBlurtError: store.lastBlurtError,
      schedules: store.schedules.map((s) => ({ ...s }))
    }
  }

  function clearStaleActiveLock(schedule) {
    if (!schedule.activeMissionId) return
    const snap = superAgent.getSnapshot()
    const live = snap.missions.find((m) => m.id === schedule.activeMissionId)
    if (!live || live.status !== 'running') {
      schedule.activeMissionId = null
    }
  }

  async function runScheduleNow(scheduleId, { now = new Date() } = {}) {
    const sch = store.schedules.find((s) => s.id === scheduleId)
    if (!sch) return { ok: false, error: '找不到该定时任务' }

    clearStaleActiveLock(sch)
    if (sch.activeMissionId) {
      sch.lastStatus = 'skipped_still_running'
      persist()
      return { ok: true, skipped: true, reason: 'previous_run_still_active' }
    }

    sch.lastRunAt = now.getTime()
    sch.lastRunDay = localDayKey(now)
    sch.lastError = null
    persist()

    try {
      const mission = await superAgent.startMission(
        {
          goal: `[定时任务: ${sch.name}] ${sch.goal}`,
          strategy: sch.strategy || 'build-review',
          projectId: sch.projectId || null,
          worktreeSelector: sch.worktreeSelector || 'active',
          useLlm: false,
          injectMemfw: true
        },
        { focusFirst: false }
      )
      sch.activeMissionId = mission.id
      sch.lastStatus = 'launched'
      sch.lastError = null
      persist()
      if (typeof onNotify === 'function') {
        onNotify('定时任务已自动启动', `${sch.name} → ${mission.summary}`)
      }
      return { ok: true, missionId: mission.id, snapshot: getSnapshot() }
    } catch (err) {
      sch.lastStatus = 'failed'
      sch.lastError = String(err?.message || err).slice(0, 220)
      persist()
      if (typeof onNotify === 'function') {
        onNotify('定时任务启动失败', `${sch.name}：${sch.lastError}`)
      }
      return { ok: false, error: sch.lastError, snapshot: getSnapshot() }
    }
  }

  async function tick({ now = new Date() } = {}) {
    if (ticking) return { ok: true, skipped: true, reason: 'tick_in_flight' }
    const policy = superAgent.getSnapshot().policy
    if (policy?.autoPaused) {
      return { ok: true, skipped: true, reason: 'auto_paused' }
    }
    ticking = true
    const firedSchedules = []
    const ingestedBlurt = []
    const ingestedGithub = []

    try {
      // 1. Evaluate due schedules (with stale-lock recovery & re-entrancy guard)
      for (const sch of store.schedules) {
        clearStaleActiveLock(sch)
        if (sch.activeMissionId) continue
        if (isScheduleDue(sch, now)) {
          const res = await runScheduleNow(sch.id, { now })
          if (res.ok && !res.skipped) firedSchedules.push(sch.id)
        }
      }

      // 2. Evaluate Blurt `#auto` tagged open items (idempotent by uid)
      if (store.blurtAutoEnabled) {
        store.lastBlurtPollAt = now.getTime()
        const poller = typeof blurtPoller === 'function' ? blurtPoller : pollBlurtAutoItems
        const res = await poller({ dbPath: blurtDbPath, tag: store.blurtTag, limit: 5 })
        if (!res.ok) {
          store.lastBlurtError = res.error || '读取 Blurt 数据库失败'
          persist()
        } else {
          store.lastBlurtError = null
          const seen = new Set(store.ingestedBlurtUids)
          for (const item of res.items || []) {
            const uid = String(item?.uid || '').trim()
            if (!uid || seen.has(uid)) continue
            // Mark ingested BEFORE launching to guarantee idempotency across crashes
            seen.add(uid)
            store.ingestedBlurtUids.push(uid)
            persist()

            const wtSel = item.project_path ? `path:${item.project_path}` : 'active'
            const prompt = [
              `[Blurt 自动接单 ${store.blurtTag}] ${item.title || uid}`,
              item.summary ? `详情：${item.summary}` : '',
              `请处理该口喷待办并在完成后总结改动与验证结果。`
            ]
              .filter(Boolean)
              .join('\n')

            try {
              const mission = await superAgent.startMission(
                {
                  goal: prompt,
                  strategy: 'build-review',
                  worktreeSelector: wtSel,
                  useLlm: false,
                  injectMemfw: true
                },
                { focusFirst: false }
              )
              ingestedBlurt.push({ uid, missionId: mission.id })
              if (typeof onNotify === 'function') {
                onNotify('Blurt #auto 已自动接单', `${item.title || uid}`)
              }
            } catch (err) {
              const errMsg = String(err?.message || err).slice(0, 160)
              store.lastBlurtError = `Blurt ${uid} 派发失败：${errMsg}`
              store.failedBlurtItems = [
                ...(store.failedBlurtItems || []).filter((x) => x.uid !== uid),
                {
                  uid,
                  title: String(item.title || uid).slice(0, 80),
                  summary: String(item.summary || '').slice(0, 240),
                  projectPath: item.project_path || null,
                  error: errMsg,
                  at: now.getTime()
                }
              ].slice(-10)
              persist()
              if (typeof onNotify === 'function') {
                onNotify('Blurt 自动接单失败（已进待重试列表）', `${item.title || uid}：${errMsg}`)
              }
            }
          }
        }
      }

      // 3. Evaluate whitelisted GitHub Issues & PRs mapped to local Orca repos (fail-closed)
      const ghCfg = loadGithubIntakeConfig(githubIntakeConfigPath)
      const ghIntervalMs = Math.max(30_000, Number(ghCfg.pollIntervalSec || 180) * 1000)
      if (ghCfg.enabled && now.getTime() - lastGithubPollAt >= ghIntervalMs) {
        lastGithubPollAt = now.getTime()
        const ghPoller = typeof githubIntakePoller === 'function' ? githubIntakePoller : pollGithubIntakeItems
        const envWorktrees = superAgent.getSnapshot?.()?.environment?.worktrees || []
        const ghRes = await ghPoller({
          config: ghCfg,
          statePath: githubIntakeStatePath,
          worktrees: envWorktrees,
          limitPerRepo: 5
        })
        for (const item of ghRes?.items || []) {
          try {
            const mission = await superAgent.startMission(
              {
                goal: item.prompt,
                strategy: 'build-review',
                worktreeSelector: `path:${item.worktreePath}`,
                autoIterate: true,
                useLlm: false,
                injectMemfw: true
              },
              { focusFirst: false }
            )
            ingestedGithub.push({ uid: item.uid, repo: item.repo, kind: item.kind, number: item.number, missionId: mission.id })
            if (typeof onNotify === 'function') {
              onNotify('GitHub 自动接单', `${item.repo}#${item.number} (${item.kind})`)
            }
          } catch {
            // fail-open per item
          }
        }
      }

      persist()
      if (
        !stopped &&
        firedSchedules.length === 0 &&
        ingestedBlurt.length === 0 &&
        ingestedGithub.length === 0 &&
        typeof onIdleTick === 'function'
      ) {
        void Promise.resolve()
          .then(() => onIdleTick({ now: now.getTime() }))
          .catch(() => {})
      }
      return { ok: true, firedSchedules, ingestedBlurt, ingestedGithub }
    } finally {
      ticking = false
    }
  }

  return {
    getSnapshot,
    tick,
    runScheduleNow,

    addSchedule({ name, goal, kind = 'daily', dailyAt = '09:00', intervalMin = 240, strategy = 'build-review', projectId = null, worktreeSelector = 'active' }) {
      const cleanName = String(name || '').trim()
      const cleanGoal = String(goal || '').trim()
      if (!cleanName || !cleanGoal) throw new Error('定时任务名称和目标不能为空')
      if (kind === 'daily' && parseDailyMinutes(dailyAt) === null) {
        throw new Error('每日时间格式应为 HH:MM（例如 09:00）')
      }
      const entry = {
        id: `sch_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        name: cleanName.slice(0, 48),
        goal: cleanGoal,
        kind: kind === 'interval' ? 'interval' : 'daily',
        dailyAt: kind === 'daily' ? String(dailyAt).trim() : null,
        intervalMin: kind === 'interval' ? Math.max(5, Math.min(10080, Number(intervalMin) || 240)) : null,
        strategy: ['auto', 'build-review', 'parallel', 'solo'].includes(strategy) ? strategy : 'build-review',
        projectId: projectId || null,
        worktreeSelector: worktreeSelector || 'active',
        enabled: true,
        activeMissionId: null,
        lastRunAt: null,
        lastRunDay: null,
        lastStatus: null,
        lastError: null
      }
      store.schedules.unshift(entry)
      persist()
      return { ok: true, schedule: entry, snapshot: getSnapshot() }
    },

    toggleSchedule(id, enabled) {
      const sch = store.schedules.find((s) => s.id === id)
      if (!sch) return { ok: false, error: '找不到该定时任务' }
      sch.enabled = typeof enabled === 'boolean' ? enabled : !sch.enabled
      persist()
      return { ok: true, schedule: sch, snapshot: getSnapshot() }
    },

    deleteSchedule(id) {
      store.schedules = store.schedules.filter((s) => s.id !== id)
      persist()
      return { ok: true, snapshot: getSnapshot() }
    },

    updateBlurtAuto({ enabled, tag }) {
      if (typeof enabled === 'boolean') store.blurtAutoEnabled = enabled
      if (typeof tag === 'string' && tag.trim()) store.blurtTag = tag.trim()
      store.lastBlurtError = null
      persist()
      return { ok: true, snapshot: getSnapshot() }
    },

    async retryFailedBlurt(uid) {
      const target = (store.failedBlurtItems || []).find((x) => x.uid === uid)
      if (!target) return { ok: false, error: '找不到该失败条目', snapshot: getSnapshot() }
      const wtSel = target.projectPath ? `path:${target.projectPath}` : 'active'
      const prompt = [
        `[Blurt 重试接单 ${store.blurtTag}] ${target.title || uid}`,
        target.summary ? `详情：${target.summary}` : '',
        `请处理该口喷待办并在完成后总结改动与验证结果。`
      ]
        .filter(Boolean)
        .join('\n')
      try {
        const mission = await superAgent.startMission(
          {
            goal: prompt,
            strategy: 'build-review',
            worktreeSelector: wtSel,
            useLlm: false,
            injectMemfw: true
          },
          { focusFirst: false }
        )
        store.failedBlurtItems = (store.failedBlurtItems || []).filter((x) => x.uid !== uid)
        if (store.failedBlurtItems.length === 0) store.lastBlurtError = null
        persist()
        return { ok: true, missionId: mission.id, snapshot: getSnapshot() }
      } catch (err) {
        target.error = String(err?.message || err).slice(0, 160)
        target.at = Date.now()
        store.lastBlurtError = `Blurt ${uid} 重试失败：${target.error}`
        persist()
        return { ok: false, error: target.error, snapshot: getSnapshot() }
      }
    },

    dismissFailedBlurt(uid) {
      store.failedBlurtItems = (store.failedBlurtItems || []).filter((x) => x.uid !== uid)
      if (store.failedBlurtItems.length === 0) store.lastBlurtError = null
      persist()
      return { ok: true, snapshot: getSnapshot() }
    },

    start(intervalMs = 30_000) {
      stopped = false
      if (timer) return
      timer = setInterval(() => {
        tick().catch(() => {})
      }, intervalMs)
    },

    stop() {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Part 2: Event-Store-Driven Wakeup Scheduler & Liveness Engine
// ═══════════════════════════════════════════════════════════════════════════════

export const DEFAULT_STALL_THRESHOLD_MS = 300_000
export const DEFAULT_LIVENESS_POLL_MS = 10_000
export const DEFAULT_MAX_AUTO_RETRIES = 2

const INTRO_STUB_RE = /^(?:这是只读|我先|我将|先并行|开始|正在|好的|收到|let me|i will|i'll|starting|checking)/i
const SUBSTANTIVE_MARKERS_RE = /(?:^|\n)(?:#{1,4}\s|\|\s*---|\`\`\`|-\s+\*\*|\d+\.\s+\*\*|\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|[a-z0-9_.-]+\.(?:py|mjs|js|ts|tsx|md|json):\d+)/m

function safeThreadDir(threadId, threadsBaseDir) {
  const safeId = String(threadId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  return path.join(threadsBaseDir, safeId)
}

function writeJsonAtomicPrivate(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Extract a normalized stream key from `--output-file` path or worker title so retries/re-dispatches
 * match and automatically supersede stale running workers for the same stream.
 */
export function extractStreamKey({ outputFilePath = '', title = '', command = '' } = {}) {
  const rawOut = String(outputFilePath || '').trim()
  if (rawOut) {
    const base = path.basename(rawOut).toLowerCase()
    // Normalize retry suffixes like `memfw-s2b.md` -> `file:memfw-s2`
    const norm = base.replace(/\.md$/i, '').replace(/([_-]s?\d+)[a-z]$/i, '$1')
    if (norm) return `file:${norm}`
  }
  const cmdOut = String(command || '').match(/--output-file\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
  if (cmdOut) {
    const extracted = (cmdOut[1] || cmdOut[2] || cmdOut[3] || '').trim()
    if (extracted) return extractStreamKey({ outputFilePath: extracted })
  }
  const cleanTitle = String(title || '').trim()
  const zhStream = cleanTitle.match(/产线\s*([0-9]+)/)
  if (zhStream) return `stream:line-${zhStream[1]}`
  const enStream = cleanTitle.match(/\b(?:stream|probe|lane)[-_ ]?([a-z0-9]+)\b/i)
  if (enStream) return `stream:${enStream[1].toLowerCase()}`
  return cleanTitle ? `title:${cleanTitle.toLowerCase().slice(0, 48)}` : ''
}

/**
 * Detect semantic empty-exit stubs (exit=0 but only a short intro sentence or tiny output file).
 */
export function detectEmptyWorkerExit({ output = '', outputFilePath = '', exitCode = 0, elapsedMs = 0 } = {}) {
  if (Number(exitCode) !== 0) {
    return { isEmpty: false, reason: null, outputBytes: 0 }
  }
  const cleanOut = String(output || '').trim()
  let fileBytes = null
  let fileText = ''
  if (outputFilePath) {
    try {
      if (fs.existsSync(outputFilePath)) {
        const st = fs.statSync(outputFilePath)
        fileBytes = Number(st.size || 0)
        if (fileBytes > 0 && fileBytes < 4096) {
          fileText = fs.readFileSync(outputFilePath, 'utf8').trim()
        }
      } else {
        fileBytes = 0
      }
    } catch {
      fileBytes = null
    }
  }

  if (fileBytes !== null) {
    if (fileBytes === 0 && cleanOut.length < 220 && !SUBSTANTIVE_MARKERS_RE.test(cleanOut)) {
      return {
        isEmpty: true,
        reason: `产物文件 ${path.basename(outputFilePath)} 为空且无实质输出（疑似空转退出）`,
        outputBytes: 0
      }
    }
    if (
      fileBytes > 0 &&
      fileBytes < 200 &&
      !SUBSTANTIVE_MARKERS_RE.test(fileText) &&
      (INTRO_STUB_RE.test(fileText) || (elapsedMs > 0 && elapsedMs < 90_000 && fileBytes < 160))
    ) {
      return {
        isEmpty: true,
        reason: `产物文件 ${path.basename(outputFilePath)} 仅 ${fileBytes}B 且仅为开场白（疑似空转退出）`,
        outputBytes: fileBytes
      }
    }
  }

  if (
    fileBytes === null &&
    cleanOut.length > 0 &&
    cleanOut.length < 180 &&
    INTRO_STUB_RE.test(cleanOut) &&
    !SUBSTANTIVE_MARKERS_RE.test(cleanOut)
  ) {
    return {
      isEmpty: true,
      reason: `Worker 仅输出 ${cleanOut.length} 字开场白即退出（疑似空转退出）`,
      outputBytes: Buffer.byteLength(cleanOut, 'utf8')
    }
  }

  return {
    isEmpty: false,
    reason: null,
    outputBytes: fileBytes !== null ? fileBytes : Buffer.byteLength(cleanOut, 'utf8')
  }
}

/**
 * Measure ONLY this job's own artifact & worktree activity (outputFilePath, logPath,
 * digestPath, and worktree `.git/index`/`HEAD`) — NEVER scans sibling files in a shared
 * `scratchDir`, which previously synchronized silence clocks across unrelated workers.
 */
export function probeScratchActivity(
  _scratchDir,
  outputFilePath = '',
  { logPath = '', digestPath = '', worktreePath = '' } = {}
) {
  let totalBytes = 0
  let maxMtimeMs = 0
  const statOwn = (filePath) => {
    if (!filePath) return
    try {
      const st = fs.statSync(filePath)
      totalBytes += Number(st.size || 0)
      maxMtimeMs = Math.max(maxMtimeMs, Number(st.mtimeMs || 0))
    } catch {
      // ignore missing file
    }
  }
  statOwn(outputFilePath)
  statOwn(logPath)
  statOwn(digestPath)
  if (worktreePath) {
    statOwn(path.join(worktreePath, '.git', 'index'))
    statOwn(path.join(worktreePath, '.git', 'HEAD'))
  }
  return { totalBytes, maxMtimeMs }
}

/**
 * Evaluate live process-tree + output + scratch liveness for a running background job.
 */
export function evaluateJobLiveness({
  job,
  tracker,
  nowMs = Date.now(),
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
  autoExtendRatio = 0.72,
  scratchProbeFn = probeScratchActivity
}) {
  const p = job?.pill || {}
  // BUG-01: Queued / waiting-lock jobs have not spawned yet and MUST NEVER accumulate silentMs
  // or trigger `job.stalled` while waiting on a serialization lock.
  if (job?.waitingLock === true || job?.phase === 'queued' || p?.waitingLock === true) {
    tracker.lastAliveAt = nowMs
    tracker.stallEmitted = false
    p.lastAliveAt = nowMs
    p.idleMs = 0
    p.activityState = 'queued'
    if (!p.livenessLabel || p.livenessLabel.startsWith('静默') || p.livenessLabel === '等待响应') {
      p.livenessLabel = '排队等待锁'
    }
    return { alive: true, queued: true, stalled: false, silentMs: 0, autoExtended: false, procCount: 1 }
  }
  const procCount = Math.max(1, Number(p.procCount || 1))
  const cpuSec = Number(p.cpuSec || 0)
  const outSig = `${String(p.output || '').length}:${String(p.progressTail || '')}`
  const scratch = scratchProbeFn(job?.ws?.scratchDir || '', p.outputFilePath || '', {
    logPath: p.logPath || '',
    digestPath: p.digestPath || '',
    worktreePath: job?.worktreeInfo?.path || ''
  })

  const idlePolling = p.idlePollingDetected === true
  const hasSubagents = procCount > 1 && !idlePolling
  const cpuMoved = cpuSec > Number(tracker.lastCpuSec || 0) + 0.05
  const outMoved = outSig !== tracker.lastOutSig
  const scratchMoved =
    scratch.totalBytes !== Number(tracker.lastScratchBytes || 0) ||
    scratch.maxMtimeMs > Number(tracker.lastScratchMtimeMs || 0) + 50

  tracker.lastCpuSec = Math.max(Number(tracker.lastCpuSec || 0), cpuSec)
  tracker.lastOutSig = outSig
  tracker.lastScratchBytes = scratch.totalBytes
  tracker.lastScratchMtimeMs = scratch.maxMtimeMs

  const alive = hasSubagents || cpuMoved || outMoved || scratchMoved
  let autoExtended = false

  if (alive) {
    tracker.lastAliveAt = nowMs
    tracker.stallEmitted = false
    p.lastAliveAt = nowMs
    p.activityState = idlePolling ? 'idle_warn' : 'active'
    p.idleMs = 0
    p.livenessLabel = idlePolling
      ? '空等轮询（已停顺延）'
      : hasSubagents
        ? `活跃 · ${procCount} 子进程`
        : '活性保活'

    // Silently auto-extend underlying subprocess ceiling while genuinely alive (eliminates manual +15m)
    // v12.3: never auto-extend when watchdog flagged sustained sleep/resident-MCP idle polling.
    // v12.11: enforce per-role `autoExtendCapSec` so read-only research/review/architect slices
    // cannot be auto-extended indefinitely (e.g. if a plan worker accidentally runs full CI pytest).
    const elapsedSec = Math.max(0, (nowMs - Number(job.startedAt || nowMs)) / 1000)
    const maxSec = Number(p.maxSec || 1800)
    const extendCapSec = Number(p.autoExtendCapSec || 0)
    const atRoleCap = extendCapSec > 0 && maxSec >= extendCapSec
    if (atRoleCap && !idlePolling) {
      p.livenessLabel = hasSubagents ? `已达角色上限（${procCount} 子进程）` : '已达角色上限（停止顺延）'
    }
    if (
      !idlePolling &&
      !atRoleCap &&
      typeof job.extender?.extend === 'function' &&
      maxSec > 0 &&
      elapsedSec >= maxSec * autoExtendRatio &&
      nowMs - Number(tracker.lastAutoExtendAt || 0) >= 60_000
    ) {
      const requestedAddSec = extendCapSec > 0 ? Math.min(900, Math.max(60, extendCapSec - maxSec)) : 900
      try {
        const ext = job.extender.extend(requestedAddSec)
        if (ext?.ok) {
          const nextMax = ext.maxSec || maxSec + requestedAddSec
          p.maxSec = extendCapSec > 0 ? Math.min(extendCapSec, nextMax) : nextMax
          p.extendedSec = Number(p.extendedSec || 0) + Number(ext.addedSec || requestedAddSec)
          tracker.lastAutoExtendAt = nowMs
          autoExtended = true
        }
      } catch {
        // non-fatal
      }
    }
    return { alive: true, stalled: false, silentMs: 0, autoExtended, procCount }
  }

  const silentMs = Math.max(0, nowMs - Number(tracker.lastAliveAt || job.startedAt || nowMs))
  p.idleMs = silentMs
  p.activityState = silentMs >= stallThresholdMs * 0.5 ? 'idle_warn' : 'waiting'
  p.livenessLabel = silentMs >= 20_000 ? `静默 ${Math.round(silentMs / 1000)}s` : '等待响应'

  if (silentMs >= stallThresholdMs && !tracker.stallEmitted) {
    tracker.stallEmitted = true
    return { alive: false, stalled: true, silentMs, autoExtended: false, procCount }
  }

  return { alive: false, stalled: false, silentMs, autoExtended: false, procCount }
}

/**
 * Startup recovery: scan each thread's `events.jsonl` for dispatched worker jobs that have no
 * matching terminal event (`step.completed`, `step.failed`, `step.cancelled`, `job.superseded`,
 * `job.interrupted_on_restart`, `thread.cancelled`, `turn.cancelled`) and record explicit restart markers.
 *
 * BUG-08 fix: tracks and deletes open dispatches by BOTH `jobId` and `turnId:pillKey`, and
 * cross-checks `th.messages` so already-settled pills never emit duplicate `job.interrupted_on_restart`.
 */
export function recoverOrphanedJobsFromEvents(threads = [], { threadsBaseDir, recordThreadEvent } = {}) {
  const recoveredByThread = {}
  const TERMINAL_STEP_EVENTS = new Set([
    'step.completed',
    'step.failed',
    'step.cancelled',
    'job.superseded',
    'job.interrupted_on_restart'
  ])

  for (const th of threads || []) {
    if (!th?.id) continue
    const evSnap = readThreadEvents(th.id, { baseDir: threadsBaseDir, limit: 400 })
    const events = Array.isArray(evSnap?.events) ? evSnap.events : []
    if (events.length === 0) continue

    const openRecords = new Set()
    const byJobId = new Map()
    const byTurnPill = new Map()

    const removeRecord = (rec) => {
      if (!rec) return
      openRecords.delete(rec)
      if (rec.jobId && byJobId.get(rec.jobId) === rec) byJobId.delete(rec.jobId)
      if (rec.turnPillKey && byTurnPill.get(rec.turnPillKey) === rec) byTurnPill.delete(rec.turnPillKey)
    }

    for (const ev of events) {
      const p = ev?.payload || {}
      const jobId = p.jobId ? String(p.jobId) : null
      const pillKey = p.pillKey ? String(p.pillKey) : null
      const turnId = ev.turnId ? String(ev.turnId) : null
      const turnPillKey = turnId && pillKey ? `${turnId}:${pillKey}` : null
      const primaryKey = jobId || turnPillKey

      if (ev.type === 'step.dispatched' && p.role === 'worker' && primaryKey) {
        if (jobId && byJobId.has(jobId)) removeRecord(byJobId.get(jobId))
        if (turnPillKey && byTurnPill.has(turnPillKey)) removeRecord(byTurnPill.get(turnPillKey))
        const rec = {
          key: primaryKey,
          jobId,
          pillKey,
          turnId,
          turnPillKey,
          title: p.title || '后台任务',
          agentId: p.agentId || '',
          dispatchedAt: ev.ts || null
        }
        openRecords.add(rec)
        if (jobId) byJobId.set(jobId, rec)
        if (turnPillKey) byTurnPill.set(turnPillKey, rec)
      } else if (TERMINAL_STEP_EVENTS.has(ev.type)) {
        if (jobId && byJobId.has(jobId)) removeRecord(byJobId.get(jobId))
        if (turnPillKey && byTurnPill.has(turnPillKey)) removeRecord(byTurnPill.get(turnPillKey))
        if (!jobId && !turnPillKey && pillKey) {
          for (const rec of Array.from(openRecords)) {
            if (rec.pillKey === pillKey) removeRecord(rec)
          }
        }
      } else if (ev.type === 'turn.cancelled' && turnId) {
        for (const rec of Array.from(openRecords)) {
          if (rec.turnId === turnId) removeRecord(rec)
        }
      } else if (ev.type === 'thread.cancelled') {
        openRecords.clear()
        byJobId.clear()
        byTurnPill.clear()
      }
    }

    // Cross-check `th.messages` so pills already settled before restart NEVER emit duplicate restart markers
    if (openRecords.size > 0 && Array.isArray(th.messages) && th.messages.length > 0) {
      const settledByJobId = new Set()
      const settledByTurnPill = new Set()
      for (const m of th.messages) {
        if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
        for (const d of m.delegations) {
          if (!d) continue
          const st = String(d.status || '').toLowerCase()
          const isAlreadySettled =
            st === 'done' ||
            st === 'failed' ||
            st === 'error' ||
            (st === 'cancelled' && String(d.error || '').trim() !== '插件重启中断')
          if (!isAlreadySettled) continue
          if (d.jobId) settledByJobId.add(String(d.jobId))
          if (m.id && d.key) settledByTurnPill.add(`${m.id}:${d.key}`)
        }
      }
      for (const rec of Array.from(openRecords)) {
        if (
          (rec.jobId && settledByJobId.has(rec.jobId)) ||
          (rec.turnPillKey && settledByTurnPill.has(rec.turnPillKey))
        ) {
          removeRecord(rec)
        }
      }
    }

    if (openRecords.size > 0) {
      const orphans = Array.from(openRecords).map(({ turnPillKey: _tp, ...rest }) => rest)
      recoveredByThread[th.id] = orphans
      for (const orph of orphans) {
        recordThreadEvent?.(th.id, {
          turnId: orph.turnId,
          worktreePath: th.worktreePath || null,
          worktreeName: th.worktreeName || '',
          type: 'job.interrupted_on_restart',
          payload: {
            jobId: orph.jobId,
            pillKey: orph.pillKey,
            title: orph.title,
            agentId: orph.agentId,
            reason: '检测到上次重启前未收口的后台任务，已记入事件恢复队列'
          }
        })
      }
      writeJsonAtomicPrivate(path.join(safeThreadDir(th.id, threadsBaseDir), 'scheduler-cursor.json'), {
        threadId: th.id,
        updatedAt: Date.now(),
        lastSeq: Number(evSnap.total || events.length),
        interruptedJobs: orphans
      })
    }
  }
  return recoveredByThread
}

/**
 * Create the durable Event-Store-Driven Scheduler attached to `supervisor-chat.mjs`.
 */
export function createEventDrivenScheduler({
  activeJobs,
  threadsBaseDir,
  recordThreadEvent,
  persistAndNotify,
  isThreadAlive = null,
  onStallWakeup = null,
  onTick = null,
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
  pollIntervalMs = DEFAULT_LIVENESS_POLL_MS,
  maxAutoRetries = DEFAULT_MAX_AUTO_RETRIES,
  scratchProbeFn = probeScratchActivity
}) {
  const trackers = new Map() // jobId -> liveness tracker
  const retriesByStream = new Map() // `${threadId}::${streamKey}` -> { count, lastVendor, updatedAt }
  let stopped = false

  function resolveRealJobAgentId(job) {
    const candidates = [
      job?.pill?.agentId,
      job?.act?._resolvedAgent,
      job?.agentId
    ]
    for (const c of candidates) {
      const clean = String(c || '').trim()
      if (clean && clean !== 'sa-worker' && clean !== 'auto') return clean
    }
    const cmdMatch = String(job?.act?.command || '').match(/(?:^|\s)(?:--agent|-a)\s+([a-zA-Z0-9._-]+)/)
    if (cmdMatch?.[1] && cmdMatch[1].toLowerCase() !== 'auto' && cmdMatch[1].toLowerCase() !== 'sa-worker') {
      return cmdMatch[1]
    }
    return ''
  }

  function persistCursor(threadId) {
    if (!threadId || !threadsBaseDir) return
    if (typeof isThreadAlive === 'function' && !isThreadAlive(threadId)) return
    const dir = safeThreadDir(threadId, threadsBaseDir)
    if (!fs.existsSync(dir)) return
    const liveIds = []
    for (const j of activeJobs.values()) {
      if (j.threadId === threadId && j.status === 'running') {
        const tr = trackers.get(j.id)
        const realAgentId = resolveRealJobAgentId(j)
        liveIds.push({
          jobId: j.id,
          pillKey: j.pillKey || j.pill?.key || '',
          streamKey: j.streamKey || '',
          title: j.pill?.title || j.act?.label || '后台任务',
          agentId: realAgentId,
          vendor: j.pill?.vendor && j.pill.vendor !== 'multi' ? j.pill.vendor : '',
          outputFile: j.pill?.outputFilePath || '',
          startedAt: j.startedAt,
          lastAliveAt: tr?.lastAliveAt || j.pill?.lastAliveAt || j.startedAt
        })
      }
    }
    writeJsonAtomicPrivate(path.join(safeThreadDir(threadId, threadsBaseDir), 'scheduler-cursor.json'), {
      threadId,
      updatedAt: Date.now(),
      activeJobs: liveIds
    })
  }

  /**
   * Automatically emit `job.superseded` and abort any older running job targeting the same stream.
   */
  function supersedeMatchingJobs({ threadId, streamKey, excludeJobId = null, reason = '新派发同产线任务已接管，自动回收旧任务' } = {}) {
    if (!threadId || !streamKey) return []
    const superseded = []
    for (const oldJob of Array.from(activeJobs.values())) {
      if (oldJob.threadId !== threadId || oldJob.id === excludeJobId || oldJob.status !== 'running') continue
      const oldKey = oldJob.streamKey || extractStreamKey({
        outputFilePath: oldJob.pill?.outputFilePath || '',
        title: oldJob.pill?.title || '',
        command: oldJob.act?.command || ''
      })
      if (!oldKey || oldKey !== streamKey) continue

      oldJob.status = 'cancelled'
      oldJob._supersededBy = excludeJobId || 'replacement'
      try {
        oldJob.abortController?.abort()
      } catch {
        // ignore
      }
      activeJobs.delete(oldJob.id)
      trackers.delete(oldJob.id)
      if (oldJob.pill) {
        oldJob.pill.status = 'cancelled'
        oldJob.pill.error = reason
        oldJob.pill.livenessLabel = '已被新派发替代'
        oldJob.pill.finishedAt = Date.now()
      }
      recordThreadEvent(threadId, {
        turnId: oldJob.turnId,
        worktreePath: oldJob.worktreeInfo?.path || null,
        worktreeName: oldJob.worktreeInfo?.displayName || '',
        type: 'job.superseded',
        payload: {
          jobId: oldJob.id,
          pillKey: oldJob.pillKey,
          streamKey,
          supersededBy: excludeJobId || null,
          title: oldJob.pill?.title || '',
          agentId: oldJob.pill?.agentId || '',
          reason
        }
      })
      superseded.push(oldJob.id)
    }
    if (superseded.length > 0) {
      persistCursor(threadId)
      persistAndNotify?.()
    }
    return superseded
  }

  function registerJob(job) {
    if (!job?.id) return { supersededIds: [] }
    const streamKey = extractStreamKey({
      outputFilePath: job.pill?.outputFilePath || '',
      title: job.pill?.title || '',
      command: job.act?.command || ''
    })
    job.streamKey = streamKey
    const supersededIds = streamKey
      ? supersedeMatchingJobs({ threadId: job.threadId, streamKey, excludeJobId: job.id })
      : []

    const now = Date.now()
    if (job.pill) {
      const resolvedId = resolveRealJobAgentId(job)
      if (resolvedId && (!job.pill.agentId || job.pill.agentId === 'sa-worker' || job.pill.agentId === 'auto')) {
        job.pill.agentId = resolvedId
      }
      job.pill.livenessLabel = '活性保活'
      job.pill.lastAliveAt = now
    }
    trackers.set(job.id, {
      jobId: job.id,
      threadId: job.threadId,
      streamKey,
      lastAliveAt: now,
      lastCpuSec: Number(job.pill?.cpuSec || 0),
      lastOutSig: `${String(job.pill?.output || '').length}:${String(job.pill?.progressTail || '')}`,
      lastScratchBytes: 0,
      lastScratchMtimeMs: 0,
      lastAutoExtendAt: 0,
      stallEmitted: false
    })
    persistCursor(job.threadId)
    return { streamKey, supersededIds }
  }

  function nextStreamRetryState(threadId, streamKey, vendor) {
    const k = `${threadId}::${streamKey || 'default'}`
    const prev = retriesByStream.get(k) || { count: 0, vendors: [] }
    const nextCount = prev.count + 1
    const vendors = vendor ? Array.from(new Set([...prev.vendors, vendor])) : prev.vendors
    retriesByStream.set(k, { count: nextCount, vendors, updatedAt: Date.now() })
    return {
      retryCount: nextCount,
      maxRetries: maxAutoRetries,
      autoRetry: nextCount <= maxAutoRetries,
      escalateToHuman: nextCount > maxAutoRetries,
      excludeVendors: vendors
    }
  }

  function clearStreamRetryState(threadId, streamKey) {
    if (!threadId || !streamKey) return
    retriesByStream.delete(`${threadId}::${streamKey}`)
  }

  function handleJobSettled(job, settledRes) {
    trackers.delete(job.id)
    persistCursor(job.threadId)

    const p = job.pill || {}
    const elapsedMs = Math.max(0, (job.finishedAt || Date.now()) - (job.startedAt || Date.now()))
    const emptyCheck =
      job.status === 'done'
        ? detectEmptyWorkerExit({
            output: p.output || '',
            outputFilePath: p.outputFilePath || '',
            exitCode: settledRes?.exitCode ?? 0,
            elapsedMs
          })
        : { isEmpty: false, reason: null, outputBytes: 0 }

    if (emptyCheck.isEmpty) {
      const retryInfo = nextStreamRetryState(job.threadId, job.streamKey, p.vendor || '')
      p.emptyExitDetected = true
      p.livenessLabel = '空转退出'
      recordThreadEvent(job.threadId, {
        turnId: job.turnId,
        worktreePath: job.worktreeInfo?.path || null,
        worktreeName: job.worktreeInfo?.displayName || '',
        type: 'job.empty_exit',
        payload: {
          jobId: job.id,
          pillKey: job.pillKey,
          streamKey: job.streamKey || '',
          title: p.title || '',
          agentId: p.agentId || '',
          vendor: p.vendor || '',
          outputBytes: emptyCheck.outputBytes,
          reason: emptyCheck.reason,
          retryCount: retryInfo.retryCount,
          autoRetry: retryInfo.autoRetry
        }
      })
      return {
        eventKind: 'job.empty_exit',
        isEmptyExit: true,
        emptyReason: emptyCheck.reason,
        ...retryInfo
      }
    }

    if (job.status === 'done') {
      clearStreamRetryState(job.threadId, job.streamKey)
    }
    return {
      eventKind: job.status === 'done' ? 'job.completed' : 'job.failed',
      isEmptyExit: false,
      emptyReason: null,
      retryCount: 0,
      maxRetries: maxAutoRetries,
      autoRetry: false,
      escalateToHuman: false,
      excludeVendors: []
    }
  }

  function handleThreadCancelled(threadId, reason = '用户取消对话，联动停止全部后台任务') {
    const cancelledIds = []
    for (const job of Array.from(activeJobs.values())) {
      if (threadId && job.threadId !== threadId) continue
      job.status = 'cancelled'
      try {
        job.abortController?.abort()
      } catch {
        // ignore
      }
      activeJobs.delete(job.id)
      trackers.delete(job.id)
      if (job.pill) {
        job.pill.status = 'cancelled'
        job.pill.error = reason
        job.pill.livenessLabel = '已停止'
        job.pill.finishedAt = Date.now()
      }
      cancelledIds.push(job.id)
    }
    if (threadId && cancelledIds.length > 0) {
      recordThreadEvent(threadId, {
        turnId: null,
        worktreePath: null,
        worktreeName: '',
        type: 'thread.cancelled',
        payload: { cancelledCount: cancelledIds.length, cancelledIds, reason }
      })
      persistCursor(threadId)
    }
    return cancelledIds
  }

  function markJobSpawned(jobId, nowMs = Date.now()) {
    const job = activeJobs.get(jobId)
    if (job) {
      job.waitingLock = false
      job.phase = 'running'
      job.startedAt = nowMs
      if (job.pill) {
        job.pill.waitingLock = false
        job.pill.startedAt = nowMs
        job.pill.lastAliveAt = nowMs
        job.pill.idleMs = 0
        job.pill.activityState = 'active'
        job.pill.livenessLabel = '活性保活'
      }
    }
    const tr = trackers.get(jobId)
    if (tr) {
      tr.lastAliveAt = nowMs
      tr.lastCpuSec = Number(job?.pill?.cpuSec || 0)
      tr.lastOutSig = `${String(job?.pill?.output || '').length}:${String(job?.pill?.progressTail || '')}`
      tr.lastScratchBytes = 0
      tr.lastScratchMtimeMs = 0
      tr.stallEmitted = false
    }
    if (job?.threadId) persistCursor(job.threadId)
  }

  function tickLiveness(nowMs = Date.now()) {
    if (stopped) return []
    const stalledEvents = []
    let anyChanged = false

    for (const job of Array.from(activeJobs.values())) {
      if (!job || job.status !== 'running') continue
      const tracker = trackers.get(job.id)
      if (!tracker) continue
      // BUG-01: Never increment silentMs or trigger job.stalled while job is queued waiting for a lock
      if (job.waitingLock === true || job.phase === 'queued' || job.pill?.waitingLock === true) {
        tracker.lastAliveAt = nowMs
        tracker.stallEmitted = false
        if (job.pill) {
          job.pill.lastAliveAt = nowMs
          job.pill.idleMs = 0
          job.pill.activityState = 'queued'
        }
        continue
      }
      const prevLabel = job.pill?.livenessLabel || ''
      const res = evaluateJobLiveness({
        job,
        tracker,
        nowMs,
        stallThresholdMs,
        scratchProbeFn
      })
      if (res.autoExtended) {
        anyChanged = true
        const realAgentId = resolveRealJobAgentId(job)
        const elapsedMs = Math.max(0, nowMs - Number(job.startedAt || nowMs))
        recordThreadEvent(job.threadId, {
          turnId: job.turnId,
          worktreePath: job.worktreeInfo?.path || null,
          worktreeName: job.worktreeInfo?.displayName || '',
          type: 'job.alive_extended',
          payload: {
            jobId: job.id,
            pillKey: job.pillKey || job.pill?.key || '',
            agentId: realAgentId,
            vendor: job.pill?.vendor && job.pill.vendor !== 'multi' ? job.pill.vendor : '',
            title: job.pill?.title || job.act?.label || '后台任务',
            elapsedMs,
            procCount: res.procCount,
            newMaxSec: job.pill?.maxSec || null
          }
        })
        persistCursor(job.threadId)
      }
      if ((job.pill?.livenessLabel || '') !== prevLabel) anyChanged = true

      if (res.stalled) {
        anyChanged = true
        const retryInfo = nextStreamRetryState(job.threadId, job.streamKey, job.pill?.vendor || '')
        const silentSec = Math.round(res.silentMs / 1000)
        const stallReason = `进程树连续 ${silentSec}s 无 CPU、无活跃子进程且无输出/文件增量（触发 job.stalled 事件）`

        recordThreadEvent(job.threadId, {
          turnId: job.turnId,
          worktreePath: job.worktreeInfo?.path || null,
          worktreeName: job.worktreeInfo?.displayName || '',
          type: 'job.stalled',
          payload: {
            jobId: job.id,
            pillKey: job.pillKey,
            streamKey: job.streamKey || '',
            title: job.pill?.title || '',
            agentId: job.pill?.agentId || '',
            vendor: job.pill?.vendor || '',
            silentSec,
            retryCount: retryInfo.retryCount,
            autoRetry: retryInfo.autoRetry
          }
        })

        // Policy A: Auto-supersede & abort the stalled worker, then wake Super-Agent to switch vendor (up to 2x)
        job.status = 'cancelled'
        job._stalledTerminated = true
        try {
          job.abortController?.abort()
        } catch {
          // ignore
        }
        activeJobs.delete(job.id)
        trackers.delete(job.id)
        if (job.pill) {
          job.pill.status = 'failed'
          job.pill.error = stallReason
          job.pill.livenessLabel = '停滞已回收'
          job.pill.finishedAt = nowMs
        }
        recordThreadEvent(job.threadId, {
          turnId: job.turnId,
          worktreePath: job.worktreeInfo?.path || null,
          worktreeName: job.worktreeInfo?.displayName || '',
          type: 'job.superseded',
          payload: {
            jobId: job.id,
            pillKey: job.pillKey,
            streamKey: job.streamKey || '',
            title: job.pill?.title || '',
            reason: stallReason
          }
        })
        persistCursor(job.threadId)

        const ev = {
          kind: 'job.stalled',
          job,
          silentSec,
          reason: stallReason,
          ...retryInfo
        }
        stalledEvents.push(ev)
        if (typeof onStallWakeup === 'function') {
          void onStallWakeup(ev)
        }
      }
    }

    if (typeof onTick === 'function') {
      try { onTick(nowMs) } catch { /* non-fatal */ }
    }
    if (anyChanged) persistAndNotify?.()
    return stalledEvents
  }

  const timer =
    pollIntervalMs > 0
      ? setInterval(() => {
          try {
            tickLiveness()
          } catch {
            // non-fatal
          }
        }, pollIntervalMs)
      : null
  if (timer && typeof timer.unref === 'function') timer.unref()

  function stop() {
    stopped = true
    if (timer) clearInterval(timer)
    trackers.clear()
  }

  return {
    registerJob,
    markJobSpawned,
    supersedeMatchingJobs,
    handleJobSettled,
    handleThreadCancelled,
    refreshCursor: persistCursor,
    getJobLastAliveAt: (jobId) => trackers.get(jobId)?.lastAliveAt || null,
    tickLiveness,
    stop
  }
}
