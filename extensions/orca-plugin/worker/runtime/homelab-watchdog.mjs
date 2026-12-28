/**
 * HomeLab OS Autonomous Watchdog & External Agent Wakeup Escalator (`worker/runtime/homelab-watchdog.mjs`).
 *
 * Reuses Orca Super-Agent v19's DSH runtime & HomeLab OS MCP client to run an Option-A
 * conservative autonomous management loop:
 *   1. Read debounced incidents from HomeLab OS (`homelab_incidents_list`, read-only).
 *   2. Respect storm circuit-breaker, `blockedHosts` (`m2`, `q2c`), 30m per-fingerprint
 *      cooldown, and daily wakeup budget (`~/.conductor/homelab-watchdog-budget.json`, 0o600).
 *   3. Collect read-only triage evidence (`homelab_fleet_node`, `thermal_status`,
 *      `machine_service_logs`) and compose a structured Incident Brief.
 *   4. Wake an external AI agent (`agy` / `claude` / `codex` / `sa-ctl`) strictly in
 *      Option-A read-only diagnosis mode (`mode = 'plan'`) so it diagnoses root cause
 *      and writes a verified fix + rollback plan for user approval without mutating hosts.
 *   5. Write triage evidence, escalation target, and plan summary back to HomeLab OS
 *      via strict `WATCHDOG_ALLOWED_TOOLS`.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { callHomelabMcpTool, invokeAllowlistedHomelabWrite } from './homelab-os-client.mjs'

export const WATCHDOG_ALLOWED_TOOLS = new Set([
  'homelab_incident_claim',
  'homelab_incident_update',
  'homelab_incident_resolve'
])

export const DEFAULT_WATCHDOG_BUDGET_PATH = path.join(os.homedir(), '.conductor', 'homelab-watchdog-budget.json')
export const DEFAULT_DAILY_WAKE_BUDGET = 5
export const DEFAULT_COOLDOWN_MINUTES = 30
export const DEFAULT_WATCHDOG_MODE = 'plan'
const DEFAULT_BLOCKED_HOSTS = ['m2', 'q2c']
const SUPPORTED_AGENTS = new Set(['agy', 'claude', 'codex', 'orca'])

function utcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10)
}

function normalizeBlocked(list = DEFAULT_BLOCKED_HOSTS) {
  const out = new Set()
  if (!Array.isArray(list)) return out
  for (const raw of list) {
    const clean = String(raw || '').trim().toLowerCase()
    if (clean) out.add(clean)
  }
  return out
}

function readJsonNoSymlink(filePath) {
  if (!filePath) return null
  let st
  try { st = fs.lstatSync(filePath) } catch { return null }
  if (st.isSymbolicLink() || !st.isFile()) return null
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
}

function writeJsonAtomic0600(filePath, payload) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  let st
  try { st = fs.lstatSync(filePath) } catch { st = null }
  if (st && st.isSymbolicLink()) {
    throw new Error(`refusing to write symlinked watchdog ledger: ${filePath}`)
  }
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, filePath)
}

export function loadWatchdogBudget(budgetPath = DEFAULT_WATCHDOG_BUDGET_PATH, nowMs = Date.now()) {
  const day = utcDayKey(nowMs)
  const raw = readJsonNoSymlink(budgetPath)
  if (!raw || raw.day !== day) {
    return { day, wakesUsed: 0, cooldowns: {}, history: [] }
  }
  const cooldowns = {}
  if (raw.cooldowns && typeof raw.cooldowns === 'object') {
    for (const [fp, until] of Object.entries(raw.cooldowns)) {
      if (typeof until === 'number' && until > nowMs) cooldowns[fp] = until
    }
  }
  return {
    day,
    wakesUsed: Number.isInteger(raw.wakesUsed) && raw.wakesUsed >= 0 ? raw.wakesUsed : 0,
    cooldowns,
    history: Array.isArray(raw.history) ? raw.history.slice(-30) : []
  }
}

export function evaluateWatchdogGuardrails({
  incident,
  stormPaused = false,
  stormReason = '',
  budgetState,
  dailyBudget = DEFAULT_DAILY_WAKE_BUDGET,
  blockedHosts = DEFAULT_BLOCKED_HOSTS,
  nowMs = Date.now()
}) {
  if (stormPaused) {
    return { allow: false, code: 'STORM_PAUSED', reason: stormReason || 'storm circuit-breaker active' }
  }
  const nodeId = String(incident?.nodeId || '').trim().toLowerCase()
  const blocked = normalizeBlocked(blockedHosts)
  if (nodeId && blocked.has(nodeId)) {
    return { allow: false, code: 'BLOCKED_HOST', reason: `host "${nodeId}" is protected by blockedHosts policy` }
  }
  const fp = String(incident?.fingerprint || incident?.id || '').trim().toLowerCase()
  const localUntil = Number(budgetState?.cooldowns?.[fp] || 0)
  const remoteUntil = Number(incident?.cooldownUntil || 0) * 1000
  const effectiveUntil = Math.max(localUntil, remoteUntil)
  if (effectiveUntil > nowMs) {
    const minsLeft = Math.max(1, Math.ceil((effectiveUntil - nowMs) / 60_000))
    return { allow: false, code: 'COOLDOWN_ACTIVE', reason: `fingerprint in cooldown (${minsLeft}m remaining)` }
  }
  const used = Number(budgetState?.wakesUsed || 0)
  if (used >= dailyBudget) {
    return { allow: false, code: 'DAILY_BUDGET_EXHAUSTED', reason: `daily wakeup budget reached (${used}/${dailyBudget})` }
  }
  return { allow: true, code: 'OK', reason: 'guardrails clear' }
}

export function buildIncidentBrief(incident, evidence = {}, opts = {}) {
  const mode = String(opts.mode || DEFAULT_WATCHDOG_MODE).trim().toLowerCase()
  const lines = [
    `[Homelab OS Super-Agent 故障简报 · ${mode === 'plan' ? '只读诊断模式（严禁擅自修改）' : mode}]`,
    `- 工单编号: ${incident?.id || 'unknown'}`,
    `- 严重级别: ${incident?.severity || 'warn'} | 分类: ${incident?.category || 'general'} | 节点: ${incident?.nodeId || 'fleet'}`,
    `- 故障指纹: ${incident?.fingerprint || '-'}`,
    `- 标题: ${incident?.title || '未命名异常'}`,
    `- 摘要: ${incident?.summary || '-'}`,
    incident?.cause ? `- 初步线索: ${incident.cause}` : '',
    '',
    '## 自动采集的只读证据',
    evidence.nodeSummary ? `- 节点遥测: ${evidence.nodeSummary}` : '- 节点遥测: (无额外遥测)',
    evidence.thermalSummary ? `- 温控遥测: ${evidence.thermalSummary}` : '',
    evidence.logsExcerpt ? `- 服务日志节选:\n${evidence.logsExcerpt}` : '',
    '',
    '## 执行红线（Option A 保守模式）',
    '1. 本次唤醒处于 **只读诊断（plan）模式**：禁止执行任何修改路由/防火墙/重启服务/删除文件等写操作。',
    '2. 请基于上述事实给出：① 根因判断（区分事实与假设）；② 最小可回滚修复命令清单；③ 验真方法。',
    '3. 修复完成后需由 Homelab OS 独立 Verifier（`homelab_incident_resolve`）确认探针清零方可结单。',
    '4. 严禁触碰受保护主机（m2 / q2c）或泄露任何密钥与密码。'
  ]
  return lines.filter(Boolean).join('\n')
}

export function buildWakeupCommand(agentName, brief, opts = {}) {
  const agent = SUPPORTED_AGENTS.has(agentName) ? agentName : 'agy'
  const mode = String(opts.mode || DEFAULT_WATCHDOG_MODE).trim().toLowerCase()
  const title = String(opts.title || '[Homelab 故障诊断]').slice(0, 120)
  if (agent === 'agy') {
    return {
      bin: opts.agyBin || 'agy',
      args: ['-p', brief, '--mode', mode === 'plan' ? 'plan' : 'accept-edits', '--output-format', 'json']
    }
  }
  if (agent === 'claude') {
    return {
      bin: opts.claudeBin || 'claude',
      args: ['-p', brief, '--permission-mode', mode === 'plan' ? 'plan' : 'default', '--output-format', 'json']
    }
  }
  if (agent === 'codex') {
    return {
      bin: opts.codexBin || 'codex',
      args: ['exec', '--sandbox', 'read-only', brief]
    }
  }
  return {
    bin: opts.saCtlBin || 'sa-ctl',
    args: ['send', '--new', '--title', title, '--text', brief, '--async']
  }
}

function execWakeCommand(bin, args, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (res) => {
      if (done) return
      done = true
      resolve(res)
    }
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      finish({ ok: false, code: 124, stdout: stdout.slice(0, 3000), stderr: `wakeup timed out after ${timeoutMs}ms` })
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 16_000) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8_000) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      finish({ ok: false, code: 127, stdout: '', stderr: String(err?.message || err) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish({ ok: code === 0, code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

async function collectReadOnlyEvidence(incident, callTool) {
  const nodeId = String(incident?.nodeId || '').trim()
  const out = { nodeSummary: '', thermalSummary: '', logsExcerpt: '' }
  if (!nodeId || nodeId === 'fleet') return out

  const [nodeRes, thRes] = await Promise.all([
    callTool('homelab_fleet_node', { id: nodeId }).catch(() => null),
    callTool('thermal_status', { host: nodeId }).catch(() => null)
  ])
  if (nodeRes?.ok && nodeRes.data) {
    const n = nodeRes.data.node || nodeRes.data
    const parts = [
      n.online !== undefined ? `online=${n.online}` : '',
      n.load1 !== undefined ? `load1=${n.load1}` : '',
      n.memUsedGb !== undefined && n.memTotalGb !== undefined ? `mem=${n.memUsedGb}/${n.memTotalGb}G` : '',
      n.tempC !== undefined ? `temp=${n.tempC}C` : ''
    ].filter(Boolean)
    out.nodeSummary = parts.join(', ')
  }
  if (thRes?.ok && thRes.data) {
    const raw = JSON.stringify(thRes.data).slice(0, 220)
    out.thermalSummary = raw
  }
  return out
}

export async function runWatchdogTick(opts = {}) {
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()
  const dryRun = opts.dryRun !== false
  const mode = String(opts.mode || DEFAULT_WATCHDOG_MODE).trim().toLowerCase()
  const agent = SUPPORTED_AGENTS.has(opts.agent) ? opts.agent : 'agy'
  const dailyBudget = Number.isInteger(opts.dailyBudget) && opts.dailyBudget > 0 ? opts.dailyBudget : DEFAULT_DAILY_WAKE_BUDGET
  const cooldownMinutes = Number.isInteger(opts.cooldownMinutes) && opts.cooldownMinutes > 0 ? opts.cooldownMinutes : DEFAULT_COOLDOWN_MINUTES
  const budgetPath = opts.budgetPath || DEFAULT_WATCHDOG_BUDGET_PATH
  const callTool = opts.callTool || callHomelabMcpTool
  const invokeWrite = opts.invokeWrite || ((tool, args) => invokeAllowlistedHomelabWrite(tool, args, WATCHDOG_ALLOWED_TOOLS, opts.mcpOpts))
  const runWake = opts.runWake || ((cmdSpec) => execWakeCommand(cmdSpec.bin, cmdSpec.args, opts.wakeTimeoutMs || 120_000))

  const listRes = await callTool('homelab_incidents_list', { status: 'active' })
  if (!listRes?.ok) {
    return { ok: false, dryRun, mode, agent, action: 'error', error: listRes?.error || 'failed to list incidents' }
  }

  const data = listRes.data || {}
  const summary = data.summary || {}
  const incidents = Array.isArray(data.incidents) ? data.incidents : []
  const openIncidents = incidents.filter((i) => i && i.status === 'open')
  const budget = loadWatchdogBudget(budgetPath, nowMs)

  if (openIncidents.length === 0) {
    return {
      ok: true,
      dryRun,
      mode,
      agent,
      action: 'idle',
      healthScore: data.healthScore ?? null,
      activeCount: incidents.length,
      stormPaused: Boolean(summary.stormPaused),
      budget: { day: budget.day, wakesUsed: budget.wakesUsed, dailyBudget }
    }
  }

  const target = openIncidents[0]
  const guard = evaluateWatchdogGuardrails({
    incident: target,
    stormPaused: Boolean(summary.stormPaused),
    stormReason: summary.stormReason || '',
    budgetState: budget,
    dailyBudget,
    blockedHosts: opts.blockedHosts || DEFAULT_BLOCKED_HOSTS,
    nowMs
  })

  if (!guard.allow) {
    return {
      ok: true,
      dryRun,
      mode,
      agent,
      action: 'blocked_by_guardrail',
      guardCode: guard.code,
      reason: guard.reason,
      incidentId: target.id,
      budget: { day: budget.day, wakesUsed: budget.wakesUsed, dailyBudget }
    }
  }

  const evidence = await collectReadOnlyEvidence(target, callTool)
  const brief = buildIncidentBrief(target, evidence, { mode })
  const cmdSpec = buildWakeupCommand(agent, brief, {
    mode,
    title: `[Homelab 告警] ${target.title || target.id}`,
    agyBin: opts.agyBin,
    claudeBin: opts.claudeBin,
    codexBin: opts.codexBin,
    saCtlBin: opts.saCtlBin
  })

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode,
      agent,
      action: 'would_escalate',
      incidentId: target.id,
      fingerprint: target.fingerprint,
      evidence,
      brief,
      command: { bin: cmdSpec.bin, argsCount: cmdSpec.args.length },
      budget: { day: budget.day, wakesUsed: budget.wakesUsed, dailyBudget }
    }
  }

  // Live escalation: claim -> wake agent in Option-A plan mode -> record plan + cooldown -> update budget
  const claimRes = await invokeWrite('homelab_incident_claim', {
    incidentId: target.id,
    agentId: 'orca-homelab-watchdog'
  })
  if (!claimRes?.ok || !claimRes?.data?.claimed) {
    return {
      ok: false,
      dryRun: false,
      mode,
      agent,
      action: 'claim_failed',
      incidentId: target.id,
      reason: claimRes?.data?.reason || claimRes?.error || 'could not claim incident'
    }
  }

  const wakeRes = await runWake(cmdSpec)
  const planSummary = (wakeRes.stdout || wakeRes.stderr || '(no output)').slice(0, 2600)

  await invokeWrite('homelab_incident_update', {
    incidentId: target.id,
    status: 'escalated',
    evidenceSummary: [evidence.nodeSummary, evidence.thermalSummary].filter(Boolean).join(' | ').slice(0, 1500),
    escalatedAgent: agent,
    escalationMode: mode,
    planSummary,
    sessionRef: `${agent}:${target.id}:${utcDayKey(nowMs)}`,
    cooldownMinutes
  })

  const fp = String(target.fingerprint || target.id).trim().toLowerCase()
  budget.wakesUsed += 1
  budget.cooldowns[fp] = nowMs + cooldownMinutes * 60_000
  budget.history.push({
    ts: new Date(nowMs).toISOString(),
    incidentId: target.id,
    fingerprint: fp,
    agent,
    mode,
    ok: Boolean(wakeRes.ok),
    exitCode: wakeRes.code
  })
  writeJsonAtomic0600(budgetPath, budget)

  return {
    ok: Boolean(wakeRes.ok),
    dryRun: false,
    mode,
    agent,
    action: 'escalated',
    incidentId: target.id,
    fingerprint: target.fingerprint,
    exitCode: wakeRes.code,
    planSummary,
    budget: { day: budget.day, wakesUsed: budget.wakesUsed, dailyBudget }
  }
}
