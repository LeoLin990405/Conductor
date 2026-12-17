import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

export const BLURT_HOME = path.join(os.homedir(), '.blurt')
export const BLURT_INDEX_DB = path.join(BLURT_HOME, 'index.db')
export const BLURT_APP_PATH = '/Applications/Blurt.app'
export const CONDUCTOR_HANDOFF_INBOX_DIR = path.join(os.homedir(), '.conductor', 'handoff-inbox')
export const MAX_HANDOFF_PROMPT_CHARS = 64 * 1024

/**
 * Strictly read-only query against ~/.blurt/index.db using URI ?mode=ro and parameterized SQL.
 * Never modifies .blurt/items/*.md or index.db (obeys Blurt contract).
 */
export async function queryBlurtItems({ state = 'open', projectId = '', query = '', limit = 30, dbPath = BLURT_INDEX_DB } = {}) {
  const hasApp = fs.existsSync(BLURT_APP_PATH) || fs.existsSync(path.join(os.homedir(), 'Applications', 'Blurt.app'))
  const hasDb = fs.existsSync(dbPath)
  if (!hasDb) {
    return {
      available: false,
      hasApp,
      hasDb: false,
      projects: [],
      counts: { open: 0, new: 0, todo: 0, in_progress: 0, to_verify: 0, done: 0, total: 0 },
      items: [],
      error: null
    }
  }

  const pyScript = `
import json, sqlite3, sys

db_path, state_filter, project_id, q, limit_s = sys.argv[1:6]
limit = max(1, min(100, int(limit_s)))

conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3.0)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

projects = [dict(r) for r in cur.execute("SELECT id, key, name, path FROM projects ORDER BY name ASC").fetchall()]
proj_map = {p["id"]: p for p in projects}

counts = {"open": 0, "new": 0, "todo": 0, "in_progress": 0, "to_verify": 0, "done": 0, "total": 0}
for r in cur.execute("SELECT state, COUNT(*) AS c FROM items WHERE state != 'discarded' GROUP BY state").fetchall():
    st = r["state"]
    c = int(r["c"])
    counts["total"] += c
    if st in counts:
        counts[st] = c
    if st in ("new", "todo", "handed_off", "in_progress", "to_verify"):
        counts["open"] += c

where = ["state != 'discarded'"]
params = []

if state_filter == "open":
    where.append("state IN ('new', 'todo', 'handed_off', 'in_progress', 'to_verify')")
elif state_filter in ("new", "todo", "handed_off", "in_progress", "to_verify", "done", "wontfix"):
    where.append("state = ?")
    params.append(state_filter)

if project_id:
    where.append("project_id = ?")
    params.append(project_id)

if q:
    where.append("(title LIKE ? OR quote LIKE ? OR body LIKE ? OR item_id LIKE ?)")
    pat = f"%{q}%"
    params.extend([pat, pat, pat, pat])

sql = f"""
SELECT uid, project_id, item_id, kind, title, quote, body, state, severity, module,
       primary_frame, frame_count, has_code_refs, work_claim, updated, created
FROM items
WHERE {' AND '.join(where)}
ORDER BY updated DESC
LIMIT ?
"""
params.append(limit)

rows = []
for r in cur.execute(sql, params).fetchall():
    d = dict(r)
    proj = proj_map.get(d["project_id"])
    d["project_name"] = proj["name"] if proj else ("Inbox" if d["project_id"] == "inbox" else d["project_id"])
    d["project_key"] = proj["key"] if proj else ""
    d["project_path"] = proj["path"] if proj else ""
    d["body"] = (d.get("body") or "")[:400]
    d["quote"] = (d.get("quote") or "")[:240]
    rows.append(d)

conn.close()
print(json.dumps({"projects": projects, "counts": counts, "items": rows}, ensure_ascii=False))
`

  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/python3',
      ['-c', pyScript, dbPath, String(state || 'open'), String(projectId || ''), String(query || '').trim(), String(limit)],
      { timeout: 6000, maxBuffer: 2 * 1024 * 1024 }
    )
    const parsed = JSON.parse(stdout)
    return {
      available: true,
      hasApp,
      hasDb: true,
      projects: parsed.projects || [],
      counts: parsed.counts || { open: 0, new: 0, todo: 0, in_progress: 0, to_verify: 0, done: 0, total: 0 },
      items: parsed.items || [],
      error: null
    }
  } catch (err) {
    return {
      available: false,
      hasApp,
      hasDb: true,
      projects: [],
      counts: { open: 0, new: 0, todo: 0, in_progress: 0, to_verify: 0, done: 0, total: 0 },
      items: [],
      error: String(err?.stderr || err?.message || err).slice(0, 200)
    }
  }
}

export function buildBlurtAgentPrompt(item) {
  if (!item) return ''
  const idLabel = item.item_id ? `${item.item_id} · ` : ''
  const lines = [
    `请处理 Blurt 口喷条目 ${idLabel}${item.title || '(无标题)'}（uid: ${item.uid}，类型: ${item.kind || 'issue'}）`
  ]
  if (item.quote) lines.push(`- 口述原话：${item.quote}`)
  if (item.primary_frame) lines.push(`- 关键截图：${item.primary_frame}`)
  lines.push(
    '- 执行要求：',
    `  1. 先调用 blurt MCP 的 get_item(uid="${item.uid}") 读取完整描述与截图证据；`,
    `  2. 动手修改前调用 mark_fixed(uid="${item.uid}", state="fixing")；`,
    `  3. 修复验证后调用 mark_fixed(uid="${item.uid}", state="fixed", note="简述改动与涉及文件")，等待我验收。`
  )
  return lines.join('\n')
}

export async function launchBlurtApp(action = 'record') {
  if (action === 'record') {
    await execFileAsync('/usr/bin/open', ['blurt://record'], { timeout: 5000 })
    return { ok: true, action: 'record' }
  }
  if (action === 'app') {
    await execFileAsync('/usr/bin/open', ['-a', 'Blurt'], { timeout: 5000 })
    return { ok: true, action: 'app' }
  }
  return { ok: false, error: 'unsupported action' }
}

/**
 * Enqueue a prompt into Conductor Super-Agent's Orca-native handoff inbox
 * (`~/.conductor/handoff-inbox/<id>.json`, mode 0600) instead of the retired :8092 HTTP gateway.
 */
export async function enqueueConductorHandoff({
  prompt,
  source = 'toolkit',
  title = '',
  worktreePath = null,
  inboxDir = CONDUCTOR_HANDOFF_INBOX_DIR,
  openWorkbench = null
} = {}) {
  const cleanPrompt = String(prompt || '').trim().slice(0, MAX_HANDOFF_PROMPT_CHARS)
  if (!cleanPrompt) return { ok: false, error: '派发指令不能为空' }
  const cleanWorktreePath = typeof worktreePath === 'string' && worktreePath.trim() ? worktreePath.trim() : null
  try {
    fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 })
    const now = Date.now()
    const id = `ho_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`
    const finalPath = path.join(inboxDir, `${id}.json`)
    const tmpPath = `${finalPath}.${process.pid}.tmp`
    const payload = {
      id,
      source: String(source || 'toolkit').slice(0, 48),
      title: String(title || '').slice(0, 140),
      prompt: cleanPrompt,
      worktreePath: cleanWorktreePath,
      createdAt: now
    }
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    try { fs.chmodSync(tmpPath, 0o600) } catch {}
    fs.renameSync(tmpPath, finalPath)
    if (typeof openWorkbench === 'function') {
      await Promise.resolve(openWorkbench()).catch(() => {})
    }
    return {
      ok: true,
      id,
      filePath: finalPath,
      prompt: cleanPrompt,
      reply: '已投递至 Super-Agent 收件箱，工作台将自动接单处理'
    }
  } catch (err) {
    return {
      ok: false,
      error: `写入 Super-Agent 收件箱失败：${String(err?.message || err).slice(0, 160)}`
    }
  }
}

/**
 * Forward a Blurt item to Conductor Super-Agent via the Orca-native handoff inbox.
 */
export async function dispatchBlurtItemToConductor(item, options = {}) {
  const prompt = buildBlurtAgentPrompt(item)
  if (!prompt) return { ok: false, error: 'invalid item' }
  return enqueueConductorHandoff({
    prompt,
    source: 'blurt',
    title: item.title || item.item_id || item.uid || '',
    worktreePath: item.project_path || null,
    inboxDir: options.inboxDir || CONDUCTOR_HANDOFF_INBOX_DIR,
    openWorkbench: options.openWorkbench || null
  })
}
