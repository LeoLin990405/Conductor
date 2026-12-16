import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_VAULT_ROOT, resolveMemfwBinaries } from './memory-service.mjs'

export const MEMORY_CATEGORY_META = [
  { id: 'curated', label: '核心记忆' },
  { id: 'project', label: '项目' },
  { id: 'reference', label: '技术参考' },
  { id: 'feedback', label: '规范纠偏' },
  { id: 'decision', label: '故障决策' },
  { id: 'user', label: '个人偏好' },
  { id: 'change', label: '变更日志' },
  { id: 'other', label: '其他' }
]

const ALLOWED_CATEGORIES = new Set(MEMORY_CATEGORY_META.map((c) => c.id).concat(['all']))

const CATEGORY_SQL = `
  CASE
    WHEN title LIKE 'feedback-change-event-%' OR tags LIKE '%change_event%' THEN 'change'
    WHEN tags LIKE '%fleet_path:project_%' THEN 'project'
    WHEN tags LIKE '%fleet_path:reference_%' THEN 'reference'
    WHEN tags LIKE '%fleet_path:incident_%' OR tags LIKE '%fleet_path:decision_%' OR tags LIKE '%fleet_path:lessons_%' THEN 'decision'
    WHEN tags LIKE '%fleet_path:user_%' THEN 'user'
    WHEN tags LIKE '%fleet_path:feedback_%' THEN 'feedback'
    ELSE 'other'
  END
`

function runMemfwPython(script, payload, { timeoutMs = 12_000, pythonBin = null } = {}) {
  const { memfwPython } = pythonBin ? { memfwPython: pythonBin } : resolveMemfwBinaries()
  return new Promise((resolve) => {
    const child = spawn(memfwPython, ['-c', script], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let out = ''
    let err = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill('SIGKILL')
        resolve({ ok: false, error: 'memory-catalog 查询超时' })
      }
    }, timeoutMs)

    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, error: String(e?.message || e) })
      }
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        try {
          return resolve(JSON.parse(out))
        } catch (parseErr) {
          return resolve({ ok: false, error: `解析查询结果失败：${parseErr?.message || parseErr}` })
        }
      }
      resolve({ ok: false, error: (err || out || `exit ${code}`).trim().slice(0, 240) })
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

export async function queryMemoryCatalog({
  vaultRoot = DEFAULT_VAULT_ROOT,
  category = 'curated',
  query = '',
  limit = 60,
  offset = 0,
  pythonBin = null
} = {}) {
  const started = Date.now()
  const dbPath = path.join(vaultRoot, 'index.sqlite3')
  if (!fs.existsSync(dbPath)) {
    return {
      ok: false,
      error: `未找到 memfw 索引库：${dbPath}`,
      total: 0,
      curatedTotal: 0,
      changeTotal: 0,
      categories: [],
      items: [],
      elapsedMs: Date.now() - started
    }
  }

  const safeCat = ALLOWED_CATEGORIES.has(category) ? category : 'curated'
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 60))
  const safeOffset = Math.max(0, Number(offset) || 0)
  const safeQuery = String(query || '').trim().slice(0, 200)

  const script = `
import json, re, sqlite3, sys
from urllib.parse import quote
try:
    from memfw.history.redact import redact
except Exception:
    _SECRET_RE = re.compile(r"\\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIzaSy[A-Za-z0-9_-]{20,})\\b")
    _HOME_RE = re.compile(r"/(?:Users|home)/[^/\\s]+/")
    def redact(text):
        s = _SECRET_RE.sub("[REDACTED]", str(text or ""))
        return _HOME_RE.sub("~/", s)

cfg = json.loads(sys.stdin.read())
db_uri = "file:" + quote(cfg["dbPath"], safe="/:") + "?mode=ro"
conn = sqlite3.connect(db_uri, uri=True, timeout=3.0)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

cat_expr = """${CATEGORY_SQL}"""

# 1. Category counts across entire vault
counts = {}
for row in cur.execute(f"SELECT ({cat_expr}) AS cat, COUNT(*) AS cnt FROM memory_rows GROUP BY cat"):
    counts[row["cat"]] = int(row["cnt"])

total = sum(counts.values())
change_total = counts.get("change", 0)
curated_total = total - change_total

# 2. Filtered items query
where = []
params = []
cat = cfg["category"]
if cat == "curated":
    where.append(f"({cat_expr}) != 'change'")
elif cat != "all":
    where.append(f"({cat_expr}) = ?")
    params.append(cat)

q = cfg["query"]
if q:
    like = f"%{q}%"
    where.append("(title LIKE ? OR summary LIKE ? OR tags LIKE ? OR body LIKE ?)")
    params.extend([like, like, like, like])

where_sql = (" WHERE " + " AND ".join(where)) if where else ""

matched_total = int(cur.execute(f"SELECT COUNT(*) FROM memory_rows{where_sql}", params).fetchone()[0])

rows = cur.execute(
    f"""
    SELECT id, title, summary, tags, layer, tier, source,
           length(body) AS body_len, created_at, updated_at,
           ({cat_expr}) AS category,
           substr(body, 1, 280) AS body_head
    FROM memory_rows
    {where_sql}
    ORDER BY updated_at DESC, created_at DESC
    LIMIT ? OFFSET ?
    """,
    params + [cfg["limit"], cfg["offset"]]
).fetchall()

items = []
for r in rows:
    raw_title = str(r["title"] or r["id"])
    raw_summary = str(r["summary"] or "").strip()
    if not raw_summary:
        raw_summary = " ".join(str(r["body_head"] or "").split())[:220]
    tags_raw = str(r["tags"] or "")
    tag_list = [t.strip() for t in tags_raw.replace("[", "").replace("]", "").replace('"', "").split(",") if t.strip()]
    items.append({
        "id": str(r["id"]),
        "title": redact(raw_title),
        "summary": redact(raw_summary),
        "category": str(r["category"]),
        "tags": tag_list[:6],
        "layer": str(r["layer"] or "current"),
        "tier": str(r["tier"] or "hot"),
        "source": str(r["source"] or "fleet-memory"),
        "bodyLen": int(r["body_len"] or 0),
        "createdAt": str(r["created_at"] or ""),
        "updatedAt": str(r["updated_at"] or "")
    })

conn.close()
sys.stdout.write(json.dumps({
    "ok": True,
    "total": total,
    "curatedTotal": curated_total,
    "changeTotal": change_total,
    "matchedTotal": matched_total,
    "counts": counts,
    "items": items
}, ensure_ascii=False))
`

  const res = await runMemfwPython(
    script,
    { dbPath, category: safeCat, query: safeQuery, limit: safeLimit, offset: safeOffset },
    { pythonBin }
  )
  if (!res?.ok) {
    return {
      ok: false,
      error: res?.error || '读取记忆目录失败',
      total: 0,
      curatedTotal: 0,
      changeTotal: 0,
      categories: [],
      items: [],
      elapsedMs: Date.now() - started
    }
  }

  const counts = res.counts || {}
  const categories = MEMORY_CATEGORY_META.map((m) => ({
    id: m.id,
    label: m.label,
    count: m.id === 'curated' ? Number(res.curatedTotal || 0) : Number(counts[m.id] || 0)
  }))

  return {
    ok: true,
    category: safeCat,
    query: safeQuery,
    total: Number(res.total || 0),
    curatedTotal: Number(res.curatedTotal || 0),
    changeTotal: Number(res.changeTotal || 0),
    matchedTotal: Number(res.matchedTotal || 0),
    categories,
    items: Array.isArray(res.items) ? res.items : [],
    elapsedMs: Date.now() - started
  }
}

export async function readMemoryItem({
  vaultRoot = DEFAULT_VAULT_ROOT,
  id = '',
  pythonBin = null
} = {}) {
  const cleanId = String(id || '').trim()
  if (!cleanId || cleanId.length > 160 || /[\r\n\0]/.test(cleanId)) {
    return { ok: false, error: '无效的记忆 ID' }
  }
  const dbPath = path.join(vaultRoot, 'index.sqlite3')
  if (!fs.existsSync(dbPath)) {
    return { ok: false, error: `未找到 memfw 索引库：${dbPath}` }
  }

  const script = `
import json, re, sqlite3, sys
from urllib.parse import quote
try:
    from memfw.history.redact import redact
except Exception:
    _SECRET_RE = re.compile(r"\\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIzaSy[A-Za-z0-9_-]{20,})\\b")
    _HOME_RE = re.compile(r"/(?:Users|home)/[^/\\s]+/")
    def redact(text):
        s = _SECRET_RE.sub("[REDACTED]", str(text or ""))
        return _HOME_RE.sub("~/", s)

cfg = json.loads(sys.stdin.read())
db_uri = "file:" + quote(cfg["dbPath"], safe="/:") + "?mode=ro"
conn = sqlite3.connect(db_uri, uri=True, timeout=3.0)
conn.row_factory = sqlite3.Row
cat_expr = """${CATEGORY_SQL}"""
r = conn.execute(
    f"""
    SELECT id, title, summary, body, tags, layer, tier, source, provenance,
           created_at, updated_at, ({cat_expr}) AS category
    FROM memory_rows WHERE id = ? LIMIT 1
    """,
    (cfg["id"],)
).fetchone()
conn.close()

if not r:
    sys.stdout.write(json.dumps({"ok": False, "error": "未找到该条记忆"}, ensure_ascii=False))
    sys.exit(0)

tags_raw = str(r["tags"] or "")
tag_list = [t.strip() for t in tags_raw.replace("[", "").replace("]", "").replace('"', "").split(",") if t.strip()]
body_text = str(r["body"] or "")
truncated = len(body_text) > 24000
if truncated:
    body_text = body_text[:24000] + "\\n\\n... [内容过长已截断]"

sys.stdout.write(json.dumps({
    "ok": True,
    "item": {
        "id": str(r["id"]),
        "title": redact(str(r["title"] or r["id"])),
        "summary": redact(str(r["summary"] or "")),
        "body": redact(body_text),
        "truncated": truncated,
        "category": str(r["category"]),
        "tags": tag_list,
        "layer": str(r["layer"] or "current"),
        "tier": str(r["tier"] or "hot"),
        "source": str(r["source"] or "fleet-memory"),
        "provenance": str(r["provenance"] or ""),
        "createdAt": str(r["created_at"] or ""),
        "updatedAt": str(r["updated_at"] or "")
    }
}, ensure_ascii=False))
`

  return runMemfwPython(script, { dbPath, id: cleanId }, { pythonBin })
}
