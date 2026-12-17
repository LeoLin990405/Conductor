import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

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
  onNotify = null,
  onChange = null
} = {}) {
  let store = loadSchedulerStore(storePath)
  let timer = null
  let ticking = false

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

      persist()
      return { ok: true, firedSchedules, ingestedBlurt }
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
      if (timer) return
      timer = setInterval(() => {
        tick().catch(() => {})
      }, intervalMs)
    },

    stop() {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    }
  }
}
