import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  DEFAULT_MEMFW_VAULT,
  PROJECT_BRIEFS_DIR,
  PROJECT_HUB_STORE_PATH
} from '../knowledge/index.mjs'
import {
  parseAcpConfigOptionsRuntimeModel,
  parseModelIdentity,
  readDshRuntimeModel
} from '../runtime/index.mjs'
import {
  DEFAULT_MAX_PEER_REVIEW_ROUNDS,
  clampPeerReviewRounds,
  recordPeerReviewRound
} from './peer-review-loop.mjs'
import { canAdmitWorkerOnLane } from './lane-scheduler.mjs'
import {
  CODEXBAR_SNAPSHOT_PATH,
  DEFAULT_ROUTING_POLICY,
  MISSIONS_STORE_PATH,
  ROSTER_BY_ID,
  ROUTING_POLICY_PATH,
  SUPER_AGENT_ROSTER,
  buildQuotaAwareRoster,
  ensureRoutingPolicyFile,
  loadRoutingPolicy,
  parseExplicitRoleAssignments,
  pickBestAgent,
  saveRoutingPolicy,
  selectFailoverAgent
} from './roster-quota.mjs'
import {
  attachMissionContext,
  buildEnrichedSubtaskPrompt,
  captureAndAttachWorktreeArtifacts,
  captureWorktreeDiffStat,
  createProjectBriefService,
  discoverOrcaEnvironment,
  ensureIsolatedParallelWorktree,
  findWorktreeBySelector,
  readTerminalScreenFallback,
  resolveTargetWorktreeSelector,
  resolveWorktreePath,
  runOrcaJson,
  saveMissionOutcomeToMemfw,
  settleMissionWorktreeSidebars,
  syncWorktreeSidebarStatus
} from './worktree-briefs.mjs'

export { DEFAULT_MEMFW_VAULT } from '../knowledge/index.mjs'
export {
  CODEXBAR_SNAPSHOT_PATH,
  DEFAULT_ROLE_BINDINGS,
  DEFAULT_ROLE_PROFILES,
  DEFAULT_ROUTING_POLICY,
  MISSIONS_STORE_PATH,
  ORCA_BIN,
  ROUTING_POLICY_PATH,
  SUPER_AGENT_ROSTER,
  VENDOR_ALIAS_MAP,
  buildExcludedVendorSet,
  buildQuotaAwareRoster,
  ensureRoutingPolicyFile,
  formatCodexBarWindows,
  isAgentInVendorSet,
  loadRoutingPolicy,
  normalizeCodexBarWindowLabel,
  normalizeVendorToken,
  parseExplicitRoleAssignments,
  pickBestAgent,
  probeLocalQwenReachable,
  readQuotaMap,
  sanitizeConfirmBeforeDispatch,
  sanitizeDisabledVendors,
  sanitizeLearningMode,
  sanitizeMaxConsecutiveAutoWakeups,
  sanitizeRoleBindings,
  sanitizeRoleProfiles,
  saveRoutingPolicy
} from './roster-quota.mjs'
export {
  buildOpsRoutingGuidance,
  buildWorktreeSetArgs,
  captureWorktreeDiffStat,
  extractPrNumber,
  extractReferenceUrls,
  fetchMemfwRecall,
  formatWorktreeDisplayName,
  parseGitRemoteRepoName,
  readGitRemoteRepoName,
  resolveTargetWorktreeSelector
} from './worktree-briefs.mjs'

export const DEEPSEEK_PLANNER_URL = 'http://127.0.0.1:8093/deepseek/v1/chat/completions'
export const DEEPSEEK_PLANNER_MODEL = 'deepseek-flash' // local 8093 bridge alias; Orca ACP uses ["deepseek-account","deepseek-flash"]
export const DEEPSEEK_FALLBACK_MODEL = 'deepseek-v4-pro' // local 8093 bridge alias; Orca ACP uses ["deepseek-official","deepseek-v4-pro"]
// Backwards-compatible alias (now routed to DeepSeek V4.1 Flash instead of StepFun 3.5)
export const STEPFUN_BRIDGE_URL = DEEPSEEK_PLANNER_URL

/**
 * Try fast LLM planning via local DeepSeek bridge (deepseek-flash = DeepSeek-V4.1-Flash-1214,
 * falling back to deepseek-v4-pro, never StepFun 3.5). Returns structured subtask blueprints or null.
 */
async function tryLlmDecompose({
  goal,
  strategy,
  workspaceName,
  rosterSummary,
  bridgeUrl = DEEPSEEK_PLANNER_URL,
  models = [DEEPSEEK_PLANNER_MODEL, DEEPSEEK_FALLBACK_MODEL]
}) {
  if (strategy === 'solo' || strategy === 'review-only') return null
  const systemPrompt = [
    'You are Conductor Super-Agent planner inside Orca Desktop (powered by DeepSeek-V4.1-Flash-1214).',
    'Break the user goal into 1 to 3 crisp, actionable subtasks for multi-agent execution.',
    'Reply ONLY with valid JSON matching this schema:',
    '{"summary":"short Chinese summary","tasks":[{"key":"t1","title":"4-12 Chinese chars","role":"architect|implement|research|review|debug","dependsOn":[],"prompt":"clear actionable prompt for the assigned agent"}]}',
    'Rules:',
    '- For simple questions or single-file edits, output 1 task (or 2 with a review task if strategy is build-review).',
    '- For multi-part tasks, output 2-3 tasks with minimal dependencies so independent work runs in parallel.',
    '- Always include a final cross-vendor review/verification task when strategy is "build-review" or when code changes are non-trivial.',
    '- Keep prompts concise, concrete, and in the same language as the user goal.'
  ].join('\n')

  const userPrompt = JSON.stringify({
    goal,
    strategy,
    workspace: workspaceName || 'current workspace',
    availableAgents: rosterSummary.slice(0, 8)
  })

  for (const model of models) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 16_000)
    try {
      const res = await fetch(bridgeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          max_tokens: 900,
          temperature: 0.2,
          stream: false
        }),
        signal: controller.signal
      })
      if (!res.ok) continue
      const data = await res.json()
      const raw = data?.choices?.[0]?.message?.content || ''
      const match = /\{[\s\S]*\}/.exec(raw)
      if (!match) continue
      const parsed = JSON.parse(match[0])
      if (!Array.isArray(parsed?.tasks) || parsed.tasks.length === 0) continue
      return {
        plannerModel: model,
        summary: String(parsed.summary || '').trim(),
        tasks: parsed.tasks.slice(0, 4).map((t, idx) => ({
          key: String(t.key || `t${idx + 1}`),
          title: String(t.title || `子任务 ${idx + 1}`).trim().slice(0, 40),
          role: ['architect', 'implement', 'research', 'review', 'debug'].includes(t.role) ? t.role : 'implement',
          dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [],
          prompt: String(t.prompt || goal).trim()
        }))
      }
    } catch {
      // Try next DeepSeek model before falling back to local CodexBar rule planner
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

/**
 * Deterministic fallback planner when LLM planner is skipped or unavailable.
 */
export function buildFallbackPlan({
  goal,
  strategy = 'auto',
  rosterItems,
  preferredAgentIds = [],
  policy = DEFAULT_ROUTING_POLICY,
  explicitRoles = null
}) {
  const cleanGoal = String(goal || '').trim()
  const crossVendor = policy?.enforceCrossVendorReview !== false
  const roleMap = explicitRoles || parseExplicitRoleAssignments(cleanGoal, rosterItems)
  const pickForRole = (role, { excludeVendors = [], fallbackPreferred = [] } = {}) => {
    const pinned = roleMap[role] ? [roleMap[role]] : fallbackPreferred
    return pickBestAgent(rosterItems, { role, excludeVendors, preferredIds: pinned, policy })
  }

  if (strategy === 'review-only') {
    const reviewer = pickForRole('review', { fallbackPreferred: preferredAgentIds })
    return {
      planner: 'rule',
      summary: `仅跨厂审阅（只读）：交由 ${reviewer.label} 审查与验证`,
      tasks: [
        {
          key: 't1',
          title: '只读审阅与验证',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: [],
          prompt: `当前处于「仅审阅」模式（只读）：请不要直接修改代码文件，围绕以下目标审查当前变更/代码逻辑、指出潜在风险与问题，并给出可执行建议：\n\n${cleanGoal}`
        }
      ]
    }
  }

  if (strategy === 'solo') {
    const soloRole = roleMap.debug ? 'debug' : roleMap.research ? 'research' : roleMap.architect ? 'architect' : 'implement'
    const primary = pickForRole(soloRole, { fallbackPreferred: preferredAgentIds })
    return {
      planner: 'rule',
      summary: `单兵直达：交由 ${primary.label} 直接完成`,
      tasks: [
        {
          key: 't1',
          title: soloRole === 'debug' ? '排障根因定位' : soloRole === 'research' ? '专项调研分析' : '主任务执行',
          role: soloRole,
          agentId: primary.id,
          dependsOn: [],
          prompt: cleanGoal
        }
      ]
    }
  }

  // If user explicitly bound research (e.g. "用 Manus 调研 XXX，然后让 Codex 实现" or pure "用 Manus 调研 XXX"),
  // build exact research -> [implement] DAG so cloud research runs via direct-bridge and feeds downstream coder
  if (strategy !== 'parallel' && roleMap.research) {
    const researcher = pickForRole('research', { fallbackPreferred: preferredAgentIds })
    if (roleMap.implement || roleMap.review) {
      const impl = pickForRole('implement', {
        excludeVendors: researcher.vendor ? [researcher.vendor] : [],
        fallbackPreferred: preferredAgentIds
      })
      const tasks = [
        {
          key: 't1',
          title: '专项调研分析',
          role: 'research',
          agentId: researcher.id,
          dependsOn: [],
          prompt: `围绕以下目标先完成深度调研与方案对比，输出结构化结论与可执行建议：\n\n${cleanGoal}`
        },
        {
          key: 't2',
          title: '核心代码实现',
          role: 'implement',
          agentId: impl.id,
          dependsOn: ['t1'],
          prompt: `基于前置调研结论完成代码实现与自测，结束后总结改动文件与验证结果：\n\n${cleanGoal}`
        }
      ]
      if (roleMap.review) {
        const reviewer = pickForRole('review', {
          excludeVendors: crossVendor ? [impl.vendor] : []
        })
        tasks.push({
          key: 't3',
          title: '跨厂复核与验收',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: ['t2'],
          prompt: `请跨厂复核前置改动与测试结果并输出 VERDICT：\n\n${cleanGoal}`
        })
      }
      return {
        planner: 'rule',
        summary: `点将配队：${researcher.label}(调研) → ${impl.label}(实现)${tasks.length === 3 ? ` → ${tasks[2].agentId}(复核)` : ''}`,
        tasks
      }
    }
    return {
      planner: 'rule',
      summary: `专项调研：交由 ${researcher.label} 直接完成`,
      tasks: [
        {
          key: 't1',
          title: '专项调研分析',
          role: 'research',
          agentId: researcher.id,
          dependsOn: [],
          prompt: cleanGoal
        }
      ]
    }
  }

  // If user explicitly named architect + implement (e.g. "让 Step-5 设计方案、Codex 写代码、Kimi 复核"), honor exact 3-step DAG
  if (strategy !== 'parallel' && roleMap.architect && (roleMap.implement || roleMap.review)) {
    const arch = pickForRole('architect')
    const impl = pickForRole('implement', { fallbackPreferred: preferredAgentIds })
    const reviewer = pickForRole('review', {
      excludeVendors: crossVendor ? [impl.vendor] : []
    })
    return {
      planner: 'rule',
      summary: `点将配队：${arch.label}(架构) → ${impl.label}(实现) → ${reviewer.label}(复核)`,
      tasks: [
        {
          key: 't1',
          title: '架构与方案设计',
          role: 'architect',
          agentId: arch.id,
          dependsOn: [],
          prompt: `围绕以下目标先完成架构设计与改动边界规划，输出清晰的实施步骤与验收标准：\n\n${cleanGoal}`
        },
        {
          key: 't2',
          title: '核心代码实现',
          role: 'implement',
          agentId: impl.id,
          dependsOn: ['t1'],
          prompt: `基于前置架构方案完成代码实现与自测，结束后总结改动文件与验证结果：\n\n${cleanGoal}`
        },
        {
          key: 't3',
          title: '跨厂复核与验证',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: ['t2'],
          prompt: `作为跨厂商复核 Agent，审查前置实现是否符合方案与边界要求并运行验证：\n\n${cleanGoal}`
        }
      ]
    }
  }

  if (strategy === 'parallel') {
    const lead = pickForRole('implement', { fallbackPreferred: preferredAgentIds })
    const researcher = pickForRole('research', {
      excludeVendors: crossVendor && !roleMap.research ? [lead.vendor] : [],
      fallbackPreferred: preferredAgentIds.slice(1)
    })
    const reviewer = pickForRole('review', {
      excludeVendors: crossVendor && !roleMap.review ? [lead.vendor, researcher.vendor] : []
    })
    return {
      planner: 'rule',
      summary: `并行双线 + 跨厂验收：${lead.label} + ${researcher.label} → ${reviewer.label}`,
      tasks: [
        {
          key: 't1',
          title: '核心实现',
          role: 'implement',
          agentId: lead.id,
          dependsOn: [],
          prompt: `围绕以下目标完成核心代码实现并做基础自测：\n\n${cleanGoal}`
        },
        {
          key: 't2',
          title: '边界检查与测试用例',
          role: 'research',
          agentId: researcher.id,
          dependsOn: [],
          prompt: `围绕以下目标梳理边界条件、风险点，并准备/补充验证方案或测试建议（不要与主实现冲突覆写核心文件）：\n\n${cleanGoal}`
        },
        {
          key: 't3',
          title: '跨厂复核与汇总',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: ['t1', 't2'],
          prompt: `综合前置实现与边界分析结果，做跨厂商 Code Review、核验测试并向用户汇报最终结论：\n\n${cleanGoal}`
        }
      ]
    }
  }

  // Default: 'auto' / 'build-review' -> Conductor deterministic Implementer/Debugger + Cross-Vendor Reviewer
  const primaryRole = roleMap.debug && !roleMap.implement ? 'debug' : 'implement'
  const impl = pickForRole(primaryRole, { fallbackPreferred: preferredAgentIds })
  const reviewer = pickForRole('review', {
    excludeVendors: crossVendor && !roleMap.review ? [impl.vendor] : [],
    fallbackPreferred: preferredAgentIds.slice(1)
  })
  const hasNamed = Object.keys(roleMap).length > 0
  return {
    planner: 'rule',
    summary: `${hasNamed ? '点将配队' : '主写 + 跨厂复核'}：${impl.label} ${primaryRole === 'debug' ? '排障' : '实现'} → ${reviewer.label} 交叉验收`,
    tasks: [
      {
        key: 't1',
        title: primaryRole === 'debug' ? '定位根因并修复' : '设计并实现',
        role: primaryRole,
        agentId: impl.id,
        dependsOn: [],
        prompt: `作为主执行 Agent 完成以下目标，并在结束后简要总结改动文件、测试命令和结果：\n\n${cleanGoal}`
      },
      {
        key: 't2',
        title: '跨厂复核与验证',
        role: 'review',
        agentId: reviewer.id,
        dependsOn: ['t1'],
        prompt: `作为跨厂商复核 Agent，审查前置任务针对以下目标所做的改动，检查逻辑漏洞/回归风险并运行验证，最后给出简洁验收结论：\n\n${cleanGoal}`
      }
    ]
  }
}

/**
 * Deterministically parse a cross-vendor review step's final output into a structured verdict.
 */
export function parseReviewVerdict(text) {
  const raw = String(text || '').trim()
  if (!raw) return 'unknown'
  // Strip Markdown bold/code emphasis (* and `) while preserving underscores inside token names
  // like REQUEST_CHANGES, CHANGES_REQUESTED, and APPROVE_WITH_NITS.
  const normalized = raw.replace(/[*`]+/g, '')

  const explicitReject =
    /(?:\bVERDICT|结论|终审结论|评审结论)\s*[:：\n\r\s]{1,6}(CHANGES_REQUESTED|REQUEST_CHANGES|REJECT|REJECTED|FAIL|FAILED)\b/i
  const explicitApprove =
    /(?:\bVERDICT|结论|终审结论|评审结论)\s*[:：\n\r\s]{1,6}(APPROVE_WITH_NITS|APPROVE|APPROVED|LGTM|PASS|PASSED)\b/i
  if (explicitReject.test(normalized)) return 'changes_requested'
  if (explicitApprove.test(normalized)) return 'approved'

  // Standalone verdict tokens on their own line (e.g. `## 结论\n\nREQUEST_CHANGES`)
  if (/^\s*(CHANGES_REQUESTED|REQUEST_CHANGES)\s*[。.,!！]?\s*$/im.test(normalized)) {
    return 'changes_requested'
  }
  if (/^\s*(APPROVE_WITH_NITS|APPROVE|APPROVED|LGTM)\s*[。.,!！]?\s*$/im.test(normalized)) {
    return 'approved'
  }

  // Secondary heuristic when agent omitted explicit VERDICT/结论 marker
  if (/(changes[_ ]+requested|request[_ ]+changes|blocking\s+issue|not\s+approved|需回炉|未通过|存在阻塞|拒绝合并)/i.test(normalized)) {
    return 'changes_requested'
  }
  if (/(^|\s)(lgtm|approve_with_nits|approved)(\s|$|[.,!。])|(复核通过|验收通过|审查通过|全部测试通过)/i.test(normalized)) {
    return 'approved'
  }
  return 'unknown'
}

export async function planSuperAgentMission({
  goal,
  strategy = 'auto',
  worktreeSelector = 'active',
  workspaceName = '',
  projectId = null,
  rosterItems,
  preferredAgentIds = [],
  policy = DEFAULT_ROUTING_POLICY,
  useLlm = true,
  bridgeUrl = DEEPSEEK_PLANNER_URL
}) {
  const cleanGoal = String(goal || '').trim()
  if (!cleanGoal) throw new Error('请输入任务目标')

  const crossVendor = policy?.enforceCrossVendorReview !== false
  const explicitRoles = parseExplicitRoleAssignments(cleanGoal, rosterItems)
  let plan = null
  if (useLlm && (strategy === 'auto' || strategy === 'build-review' || strategy === 'parallel')) {
    const rosterSummary = rosterItems
      .filter((a) => a.available && !a.depleted)
      .map((a) => ({ id: a.id, label: a.label, vendor: a.vendor, remainingPct: a.remainingPct, roles: a.roles }))
    const llmResult = await tryLlmDecompose({
      goal: cleanGoal,
      strategy,
      workspaceName,
      rosterSummary,
      bridgeUrl
    })
    if (llmResult && llmResult.tasks.length > 0) {
      const usedImplementVendors = []
      const assignedTasks = llmResult.tasks.map((t, idx) => {
        const pinnedId = explicitRoles[t.role]
        const exclude = crossVendor && t.role === 'review' && !pinnedId ? usedImplementVendors : []
        const picked = pickBestAgent(rosterItems, {
          role: t.role,
          excludeVendors: exclude,
          preferredIds: pinnedId ? [pinnedId] : idx === 0 ? preferredAgentIds : [],
          policy
        })
        if (t.role !== 'review') usedImplementVendors.push(picked.vendor)
        return {
          ...t,
          agentId: picked.id
        }
      })
      plan = {
        planner: 'llm',
        summary: llmResult.summary || `智能拆解为 ${assignedTasks.length} 个协作步骤`,
        tasks: assignedTasks
      }
    }
  }

  if (!plan) {
    plan = buildFallbackPlan({ goal: cleanGoal, strategy, rosterItems, preferredAgentIds, policy, explicitRoles })
  }

  return {
    id: `msn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    goal: cleanGoal,
    strategy,
    worktreeSelector: worktreeSelector || 'active',
    workspaceName: workspaceName || '',
    projectId: projectId || null,
    planner: plan.planner,
    summary: plan.summary,
    status: 'draft',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    tasks: plan.tasks.map((t) => {
      const agent = ROSTER_BY_ID.get(t.agentId) || SUPER_AGENT_ROSTER[0]
      return {
        key: t.key,
        title: t.title,
        role: t.role,
        agentId: agent.id,
        agentLabel: agent.label,
        vendor: agent.vendor,
        orcaAgent: agent.orcaAgent,
        model: agent.model,
        surface: agent.surface,
        dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
        prompt: t.prompt,
        status: 'pending', // pending | launching | working | done | failed | cancelled
        orcaSessionId: null,
        lastMessage: '',
        error: null,
        startedAt: null,
        finishedAt: null
      }
    })
  }
}

function loadMissionsSync(storePath = MISSIONS_STORE_PATH) {
  try {
    if (!fs.existsSync(storePath)) return []
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    return Array.isArray(parsed?.missions) ? parsed.missions : []
  } catch {
    return []
  }
}

function saveMissionsSync(missions, storePath = MISSIONS_STORE_PATH) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true })
  const tmp = `${storePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), missions: missions.slice(0, 40) }, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, storePath)
}

function extractSessionId(launchResult) {
  if (!launchResult || typeof launchResult !== 'object') return null
  const raw =
    launchResult.orcaSessionId ||
    launchResult.sessionId ||
    launchResult.session?.orcaSessionId ||
    launchResult.session?.id ||
    launchResult.chat?.orcaSessionId ||
    launchResult.id ||
    null
  if (!raw) return null
  const s = String(raw).trim()
  return s.startsWith('orca_session_id:') ? s : `orca_session_id:${s}`
}

function extractLastAssistantText(readRes, showRes) {
  if (typeof showRes?.lastAssistantMessage === 'string' && showRes.lastAssistantMessage.trim()) {
    return showRes.lastAssistantMessage.trim()
  }
  const entries = readRes?.entries || readRes?.messages || []
  if (Array.isArray(entries)) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (!e) continue
      const role = e.role || e.sender || ''
      if (role === 'assistant' || role === 'agent') {
        const text = typeof e.text === 'string' ? e.text : typeof e.content === 'string' ? e.content : ''
        if (text.trim()) return text.trim()
      }
    }
  }
  return ''
}

function syncTaskRuntimeModel({ mission, task, showRes, cachedWorktrees }) {
  if (task.agentId === 'dsh') {
    const wtPath = resolveWorktreePath({ task, mission, worktrees: cachedWorktrees })
    const runtime = readDshRuntimeModel({ sessionId: task.orcaSessionId, cwd: wtPath || '' })
    if (runtime && (task.modelUsed !== runtime.model || task.modelProvider !== runtime.provider || task.modelSource !== runtime.source)) {
      task.modelUsed = runtime.model
      task.modelProvider = runtime.provider
      task.modelSource = runtime.source
      return true
    }
    return false
  }
  // Prefer ACP's current config-option frame. It reports the live route selection;
  // catalog/default entries and the roster's configured model are not proof of use.
  const acpRuntime =
    parseAcpConfigOptionsRuntimeModel(showRes?.configOptionUpdate) ||
    parseAcpConfigOptionsRuntimeModel(showRes?.agent?.configOptionUpdate) ||
    parseAcpConfigOptionsRuntimeModel({ configOptions: showRes?.configOptions }) ||
    parseAcpConfigOptionsRuntimeModel({ configOptions: showRes?.agent?.configOptions }) ||
    parseAcpConfigOptionsRuntimeModel({ configOptions: showRes?.reportedOptions?.configOptions })
  const runtime = acpRuntime || showRes?.runtimeModel || showRes?.agent?.runtimeModel
  const modelUsed = runtime?.model || runtime?.modelUsed || showRes?.modelUsed || showRes?.reportedOptions?.model
  if (!modelUsed) return false
  const identity = parseModelIdentity(modelUsed)
  const provider = runtime?.provider || showRes?.modelProvider || identity?.provider || ''
  const source = runtime?.source || showRes?.modelSource || (acpRuntime ? 'acp-config-option' : 'orca-session')
  const normalizedModel = identity?.model || modelUsed
  if (task.modelUsed !== normalizedModel || task.modelProvider !== provider || task.modelSource !== source) {
    task.modelUsed = normalizedModel
    task.modelProvider = provider
    task.modelSource = source
    return true
  }
  return false
}

export function createSuperAgentManager({
  storePath = MISSIONS_STORE_PATH,
  snapshotPath = CODEXBAR_SNAPSHOT_PATH,
  policyPath = ROUTING_POLICY_PATH,
  projectStorePath = PROJECT_HUB_STORE_PATH,
  briefsDir = PROJECT_BRIEFS_DIR,
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  memfwRunner = null,
  memfwAddRunner = null,
  onChange = null,
  onMissionSettled = null,
  onCircuitBreaker = null,
  diffCapturer = captureWorktreeDiffStat,
  orcaRunner = runOrcaJson,
  bridgeFetcher = globalThis.fetch,
  getFocusedWorkspace = null
} = {}) {
  let missions = loadMissionsSync(storePath)
  let cachedInstalled = null
  let cachedOcModels = null
  let cachedLocalQwenReachable = null
  let cachedAgentModels = {}
  let lastModelProbeAt = 0
  let cachedWorktrees = []
  let lastDiscoveryAt = 0
  let pollTimer = null
  let ticking = false
  let circuitBreaker = { tripped: false, reason: null, at: null }

  function persistAndNotify() {
    try {
      saveMissionsSync(missions, storePath)
    } catch {
      // ignore disk errors
    }
    if (typeof onChange === 'function') {
      try {
        onChange(getSnapshot())
      } catch {
        // ignore
      }
    }
  }

  async function refreshEnvironment(force = false) {
    const now = Date.now()
    if (!force && lastDiscoveryAt > 0 && now - lastDiscoveryAt < 30_000) {
      return
    }
    const env = await discoverOrcaEnvironment({
      orcaRunner,
      cachedAgentModels,
      lastModelProbeAt,
      force,
      now
    })
    if (env.hasLocalQwen) cachedLocalQwenReachable = env.localQwenReachable
    if (env.hasInstalled) cachedInstalled = env.installed
    if (env.hasOcModels) cachedOcModels = env.ocModels
    cachedAgentModels = env.agentModels
    lastModelProbeAt = env.lastModelProbeAt
    if (env.hasWorktrees) cachedWorktrees = env.worktrees
    lastDiscoveryAt = env.discoveredAt
  }

  const briefService = createProjectBriefService({
    projectStorePath,
    briefsDir,
    memfwVaultRoot,
    refreshEnvironment,
    persistAndNotify,
    getSnapshot
  })

  function getRoster() {
    const policy = loadRoutingPolicy(policyPath)
    return buildQuotaAwareRoster({
      installedAgentIds: cachedInstalled,
      openCodeModelIds: cachedOcModels,
      localQwenReachable: cachedLocalQwenReachable,
      snapshotPath,
      policy
    })
  }

  function countActiveWorkers() {
    let n = 0
    for (const m of missions) {
      if (m.status !== 'running') continue
      for (const t of m.tasks || []) {
        if (t.status === 'working' || t.status === 'launching') n += 1
      }
    }
    return n
  }

  function countQueuedTasks() {
    let n = 0
    for (const m of missions) {
      if (m.status !== 'running') continue
      for (const t of m.tasks || []) {
        if (t.status === 'pending') n += 1
      }
    }
    return n
  }

  function tripCircuitBreaker(reason) {
    if (!circuitBreaker.tripped) {
      circuitBreaker = { tripped: true, reason, at: Date.now() }
      if (typeof onCircuitBreaker === 'function') {
        try {
          onCircuitBreaker(circuitBreaker)
        } catch {
          // ignore
        }
      }
    }
  }

  function attemptAutoFailover(mission, task, errMsg) {
    const policy = loadRoutingPolicy(policyPath)
    const selection = selectFailoverAgent({ mission, task, policy, roster: getRoster().items })
    if (!selection) return false
    const { nextAgent, failedVendors, nextFailoverCount } = selection

    const prevLabel = task.agentLabel || task.agentId
    task.failedVendors = failedVendors
    task.failoverCount = nextFailoverCount
    task.failoverNote = `自动换厂重试 #${task.failoverCount}：${prevLabel} (${String(errMsg || '失败').slice(0, 60)}) → ${nextAgent.label}`
    task.agentId = nextAgent.id
    task.agentLabel = nextAgent.label
    task.vendor = nextAgent.vendor
    task.orcaAgent = nextAgent.orcaAgent
    task.model = nextAgent.model
    task.surface = nextAgent.surface
    task.orcaSessionId = null
    task.status = 'pending'
    task.error = null
    task.lastMessage = task.failoverNote
    mission.updatedAt = Date.now()
    persistAndNotify()
    return true
  }

  function getSnapshot() {
    const policy = loadRoutingPolicy(policyPath)
    const roster = getRoster()
    return {
      roster: roster.items,
      quotaUpdatedAt: roster.updatedAt,
      policy,
      policyPath,
      agentModels: cachedAgentModels,
      circuitBreaker,
      runningWorkerCount: countActiveWorkers(),
      queuedTaskCount: countQueuedTasks(),
      projects: briefService.listProjects(),
      briefRefreshingId: briefService.getRefreshingId(),
      worktrees: cachedWorktrees,
      missions: missions.slice(0, 20),
      activeCount: missions.filter((m) => m.status === 'running').length
    }
  }

  async function launchSubtask(mission, task, { focus = false } = {}) {
    const resolvedRoster = getRoster().items
    const agent =
      resolvedRoster.find((a) => a.id === task.agentId) ||
      ROSTER_BY_ID.get(task.agentId) ||
      SUPER_AGENT_ROSTER[0]
    task.agentId = agent.id
    task.agentLabel = agent.label
    task.vendor = agent.vendor
    task.orcaAgent = agent.orcaAgent
    task.model = agent.model
    task.surface = agent.surface
    task.status = 'launching'
    task.error = null
    task.startedAt = Date.now()
    mission.updatedAt = Date.now()
    persistAndNotify()

    const enrichedPrompt = buildEnrichedSubtaskPrompt(mission, task, agent)

    // Resolve concrete --worktree selector (plugin worker cwd is "/", so never leave "active" unresolved!)
    const rawSelector = task.worktreeSelector || mission.worktreeSelector || 'active'
    let targetWorktreeSelector =
      resolveTargetWorktreeSelector({
        selector: rawSelector,
        goal: mission.goal,
        worktrees: cachedWorktrees,
        focusedWorkspace: typeof getFocusedWorkspace === 'function' ? getFocusedWorkspace() : null
      }) || rawSelector
    const policy = loadRoutingPolicy(policyPath)
    const isolatedSel = await ensureIsolatedParallelWorktree({
      mission,
      task,
      agent,
      cachedWorktrees,
      policy,
      orcaRunner
    })
    if (isolatedSel) {
      targetWorktreeSelector = isolatedSel
    }
    if (targetWorktreeSelector && targetWorktreeSelector !== 'active' && !task.worktreeSelector) {
      task.worktreeSelector = targetWorktreeSelector
    }

    // Direct-bridge execution path (e.g. Manus Cloud Agent via local 127.0.0.1:8093/manus API v2)
    // Avoids double-agent nesting (no Goose/OpenCode shell) and feeds report directly into downstream tasks
    if (agent.kind === 'direct-bridge' && agent.bridgeUrl) {
      const bridgeSessionId = `bridge:${agent.id}-${Date.now().toString(36)}`
      task.orcaSessionId = bridgeSessionId
      task.status = 'working'
      task.lastMessage = `已直连 ${agent.label}（免套壳云端执行中，完成后自动回传结果…）`
      mission.updatedAt = Date.now()
      syncWorktreeSidebarStatus({
        orcaRunner,
        selector: targetWorktreeSelector,
        status: 'in-progress',
        comment: `⚡ Super-Agent (${agent.label} 直连): ${mission.goal}`
      })
      persistAndNotify()

      Promise.resolve()
        .then(async () => {
          if (typeof bridgeFetcher !== 'function') {
            throw new Error('direct-bridge fetch unavailable')
          }
          const resp = await bridgeFetcher(agent.bridgeUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: agent.bridgeModel || agent.model || agent.id,
              stream: false,
              messages: [
                {
                  role: 'system',
                  content: '你是只读云端深度调研 Agent。请直接产出结构化、带来源依据的调研结论与可执行建议（不要尝试修改本地文件）。'
                },
                { role: 'user', content: enrichedPrompt }
              ]
            }),
            signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(600_000)
              : undefined
          })
          if (!resp?.ok) {
            const body = await resp?.text?.().catch(() => '')
            throw new Error(`HTTP ${resp?.status || 0}${body ? `: ${body.slice(0, 180)}` : ''}`)
          }
          const payload = await resp.json()
          const content = String(
            payload?.choices?.[0]?.message?.content ||
            payload?.output_text ||
            payload?.result ||
            ''
          ).trim()
          if (!content) {
            throw new Error('直连桥接返回空内容')
          }
          if (mission.status === 'cancelled') return
          task.status = 'done'
          task.finishedAt = Date.now()
          task.lastMessage = content.slice(0, 4000)
          mission.updatedAt = Date.now()
          recomputeMissionStatus(mission)
          persistAndNotify()
          await advanceMission(mission, { focusFirst: false })
        })
        .catch(async (err) => {
          if (mission.status === 'cancelled') return
          const errText = String(err?.message || err).slice(0, 260)
          if (attemptAutoFailover(mission, task, errText)) {
            await advanceMission(mission, { focusFirst: false })
            return
          }
          task.status = 'failed'
          task.error = errText
          task.finishedAt = Date.now()
          mission.updatedAt = Date.now()
          recomputeMissionStatus(mission)
          persistAndNotify()
        })

      return { ok: true, sessionId: bridgeSessionId, directBridge: true }
    }

    const buildLaunchArgs = (surfaceOverride = undefined) => {
      const nextArgs = ['agent', 'launch', '--agent', agent.orcaAgent]
      const chosenSurface = surfaceOverride !== undefined ? surfaceOverride : agent.surface
      if (chosenSurface === 'chat' || chosenSurface === 'terminal') {
        nextArgs.push('--surface', chosenSurface)
      }
      nextArgs.push('--prompt', enrichedPrompt)
      if (agent.model) {
        nextArgs.push('--model', agent.model)
      }
      if (targetWorktreeSelector && targetWorktreeSelector !== 'active') {
        nextArgs.push('--worktree', targetWorktreeSelector)
      }
      if (focus) {
        nextArgs.push('--focus')
      }
      return nextArgs
    }

    try {
      let res
      try {
        res = await orcaRunner(buildLaunchArgs(), { timeoutMs: 30_000 })
      } catch (firstErr) {
        const msg = String(firstErr?.message || firstErr)
        const isSurfaceErr =
          firstErr?.code === 'agent_launch_surface_unavailable' ||
          /can't open as a chat|Start it in a terminal instead|agent_launch_surface_unavailable/i.test(msg)
        if (isSurfaceErr && agent.surface !== 'terminal') {
          task.surface = 'terminal'
          res = await orcaRunner(buildLaunchArgs('terminal'), { timeoutMs: 30_000 })
        } else {
          throw firstErr
        }
      }
      const sessionId = extractSessionId(res)
      task.orcaSessionId = sessionId
      const launchAcpRuntime =
        parseAcpConfigOptionsRuntimeModel(res?.configOptionUpdate) ||
        parseAcpConfigOptionsRuntimeModel({ configOptions: res?.configOptions }) ||
        parseAcpConfigOptionsRuntimeModel({ configOptions: res?.reportedOptions?.configOptions })
      const launchModel = launchAcpRuntime?.model || res?.reportedOptions?.model || res?.runtimeModel?.model
      if (launchModel) {
        const identity = parseModelIdentity(launchModel)
        task.modelUsed = identity?.model || launchModel
        task.modelProvider = launchAcpRuntime?.provider || res?.runtimeModel?.provider || identity?.provider || ''
        task.modelSource = launchAcpRuntime?.source || res?.runtimeModel?.source || 'orca-session'
      }
      task.status = 'working'
      task.lastMessage = sessionId ? `已在 Orca 启动 ${agent.label}（${sessionId.slice(0, 28)}…）` : `已在 Orca 启动 ${agent.label}`
      mission.updatedAt = Date.now()
      syncWorktreeSidebarStatus({
        orcaRunner,
        selector: targetWorktreeSelector,
        status: 'in-progress',
        displayName: task.isIsolatedChildWorktree ? `⚡ ${task.title || mission.goal}` : null,
        comment: `⚡ Super-Agent (${agent.label}): ${mission.goal}`
      })
      persistAndNotify()
      ensurePoller()
      return { ok: true, sessionId }
    } catch (err) {
      const errText = String(err?.message || err).slice(0, 260)
      if (attemptAutoFailover(mission, task, errText)) {
        return { ok: false, failedOver: true, error: errText }
      }
      task.status = 'failed'
      task.error = errText
      task.finishedAt = Date.now()
      mission.updatedAt = Date.now()
      recomputeMissionStatus(mission)
      persistAndNotify()
      return { ok: false, error: task.error }
    }
  }

  function recomputeMissionStatus(mission) {
    if (mission.status === 'cancelled' || mission.status === 'draft') return
    const prevStatus = mission.status
    const statuses = mission.tasks.map((t) => t.status)
    if (statuses.every((s) => s === 'done')) {
      mission.status = 'done'
    } else if (statuses.some((s) => s === 'working' || s === 'launching' || s === 'pending')) {
      const failedKeys = new Set(mission.tasks.filter((t) => t.status === 'failed').map((t) => t.key))
      const anyActive = statuses.some((s) => s === 'working' || s === 'launching')
      const anyLaunchable = mission.tasks.some(
        (t) =>
          t.status === 'pending' &&
          t.dependsOn.every((dep) => mission.tasks.find((x) => x.key === dep)?.status === 'done')
      )
      mission.status = !anyActive && !anyLaunchable && failedKeys.size > 0 ? 'failed' : 'running'
    } else if (statuses.some((s) => s === 'failed')) {
      mission.status = 'failed'
    }
    if (prevStatus === 'running' && (mission.status === 'done' || mission.status === 'failed')) {
      settleMissionWorktreeSidebars({ mission, orcaRunner })
      if (typeof onMissionSettled === 'function') {
        try {
          onMissionSettled(mission)
        } catch {
          // ignore
        }
      }
    }
  }

  async function advanceMission(mission, { focusFirst = false, bypassPause = false } = {}) {
    if (mission.status === 'cancelled') return
    mission.status = 'running'
    const policy = loadRoutingPolicy(policyPath)
    if (!bypassPause && (policy.autoPaused || circuitBreaker.tripped)) {
      recomputeMissionStatus(mission)
      persistAndNotify()
      return
    }

    const roster = getRoster().items
    const pendingTasks = mission.tasks.filter((t) => t.status === 'pending')
    const needsLocalCoding = pendingTasks.some((t) => {
      const entry = roster.find((a) => a.id === t.agentId)
      return !entry?.cloudOnly
    })
    const healthyPool = roster.filter((a) => a.available && !a.depleted && (!needsLocalCoding || !a.cloudOnly))
    if (healthyPool.length === 0) {
      tripCircuitBreaker(`全部可用模型均已触发 ≥${policy.quotaHardStopPct}% 额度熔断红线`)
      recomputeMissionStatus(mission)
      persistAndNotify()
      return
    }

    const maxWorkers = Math.max(1, Number(policy.maxConcurrentWorkers) || 2)
    let launchedAny = false
    for (const task of mission.tasks) {
      if (task.status !== 'pending') continue
      const activeTasks = missions.filter((m) => m.status === 'running').flatMap((m) => (m.tasks || []).filter((t) => t.status === 'working' || t.status === 'launching'))
      const laneCheck = canAdmitWorkerOnLane({ task, activeTasks, maxConcurrentWorkers: maxWorkers, fastLaneReserve: policy.fastLaneReserve })
      if (!laneCheck.allowed) {
        if (laneCheck.reason === 'max_concurrent_workers_reached') break
        continue
      }
      const depsDone = task.dependsOn.every((depKey) => {
        const dep = mission.tasks.find((x) => x.key === depKey)
        return dep && dep.status === 'done'
      })
      if (depsDone) {
        let res = await launchSubtask(mission, task, { focus: focusFirst && !launchedAny })
        while (res?.failedOver && task.status === 'pending' && countActiveWorkers() < maxWorkers) {
          res = await launchSubtask(mission, task, { focus: false })
        }
        launchedAny = true
      }
    }
    recomputeMissionStatus(mission)
    persistAndNotify()
  }

  async function drainQueue({ focusFirst = false } = {}) {
    const policy = loadRoutingPolicy(policyPath)
    if (policy.autoPaused || circuitBreaker.tripped) return
    const runningMissions = missions.filter((m) => m.status === 'running')
    // Drain oldest queued running missions first (FIFO fairness)
    for (let i = runningMissions.length - 1; i >= 0; i--) {
      if (countActiveWorkers() >= policy.maxConcurrentWorkers) break
      await advanceMission(runningMissions[i], { focusFirst })
    }
  }

  function queueRemediationRound(mission, reviewTask, { auto = false } = {}) {
    const policy = loadRoutingPolicy(policyPath)
    const nextRound = Number(mission.remediateRounds || 0) + 1
    const origImpl = mission.tasks.find((x) => x.role === 'implement') || mission.tasks[0]
    const roster = getRoster().items

    let fixAgent = origImpl ? roster.find((a) => a.id === origImpl.agentId && a.available && !a.depleted) : null
    if (!fixAgent) {
      fixAgent = pickBestAgent(roster, {
        role: 'implement',
        excludeVendors: policy.enforceCrossVendorReview !== false && reviewTask?.vendor ? [reviewTask.vendor] : [],
        policy
      })
    }
    const reReviewer = pickBestAgent(roster, {
      role: 'review',
      excludeVendors: policy.enforceCrossVendorReview !== false ? [fixAgent.vendor] : [],
      policy
    })

    const fixKey = `fix_r${nextRound}`
    const revKey = `rev_r${nextRound}`
    const critique = String(reviewTask?.lastMessage || '复核指出需要修改的问题，请检查当前工作区改动与测试。').slice(0, 2200)

    const fixTask = {
      key: fixKey,
      title: `回炉修复 #${nextRound}${auto ? ' (自动)' : ''}`,
      role: 'implement',
      agentId: fixAgent.id,
      agentLabel: fixAgent.label,
      vendor: fixAgent.vendor,
      orcaAgent: fixAgent.orcaAgent,
      model: fixAgent.model,
      surface: fixAgent.surface,
      dependsOn: reviewTask ? [reviewTask.key] : [],
      prompt: `跨厂复核（${reviewTask?.agentLabel || 'Reviewer'}）发现以下需要修复的问题，请按意见修复并补齐验证：\n\n${critique}\n\n原任务目标：${mission.goal}`,
      status: 'pending',
      orcaSessionId: null,
      lastMessage: '',
      error: null,
      startedAt: null,
      finishedAt: null
    }
    const reReviewTask = {
      key: revKey,
      title: `二次跨厂复核 #${nextRound}`,
      role: 'review',
      agentId: reReviewer.id,
      agentLabel: reReviewer.label,
      vendor: reReviewer.vendor,
      orcaAgent: reReviewer.orcaAgent,
      model: reReviewer.model,
      surface: reReviewer.surface,
      dependsOn: [fixKey],
      prompt: `请复核第 ${nextRound} 轮回炉修复是否完整解决了上一轮提出的所有问题并验证测试通过。\n\n原任务目标：${mission.goal}`,
      status: 'pending',
      orcaSessionId: null,
      lastMessage: '',
      error: null,
      startedAt: null,
      finishedAt: null
    }

    mission.tasks.push(fixTask, reReviewTask)
    mission.remediateRounds = nextRound
    mission.status = 'running'
    mission.reviewVerdict = 'remediating'
    mission.updatedAt = Date.now()
    return { fixTask, reReviewTask }
  }

  async function remediateMission(missionId, reviewTaskKey = null) {
    const mission = missions.find((m) => m.id === missionId)
    if (!mission) throw new Error('找不到该协作任务')
    const reviewTasks = mission.tasks.filter((t) => t.role === 'review')
    const targetReview =
      (reviewTaskKey ? mission.tasks.find((t) => t.key === reviewTaskKey) : null) ||
      reviewTasks[reviewTasks.length - 1] ||
      mission.tasks[mission.tasks.length - 1]
    queueRemediationRound(mission, targetReview, { auto: false })
    await advanceMission(mission, { focusFirst: true, bypassPause: true })
    return { ok: true, mission, snapshot: getSnapshot() }
  }

  async function tickMissions() {
    if (ticking) return
    const runningMissions = missions.filter((m) => m.status === 'running')
    if (runningMissions.length === 0) {
      stopPoller()
      return
    }
    ticking = true
    try {
      for (const mission of runningMissions) {
        let changed = false
        for (const task of mission.tasks) {
          if (task.status !== 'working' || !task.orcaSessionId) continue
          if (task.surface === 'bridge' || String(task.orcaSessionId).startsWith('bridge:')) continue
          try {
            const showRes = await orcaRunner(['agent', 'show', task.orcaSessionId], { timeoutMs: 8000 })
            if (syncTaskRuntimeModel({ mission, task, showRes, cachedWorktrees })) {
              changed = true
            }
            const state = String(showRes?.state || showRes?.agent?.state || '').toLowerCase()
            let readRes = null
            if (state === 'idle' || state === 'done' || state === 'completed' || state === 'stopped' || state === 'error') {
              try {
                readRes = await orcaRunner(['agent', 'read', task.orcaSessionId, '--limit', '6'], { timeoutMs: 8000 })
              } catch {
                // ignore
              }
            }
            let latestText = extractLastAssistantText(readRes, showRes)
            if (
              !latestText &&
              ['idle', 'done', 'completed', 'stopped', 'error'].includes(state) &&
              (task.surface === 'terminal' || String(showRes?.kind || showRes?.agent?.kind || '').toLowerCase() === 'terminal')
            ) {
              latestText = await readTerminalScreenFallback({ mission, task, showRes, orcaRunner })
            }
            if (latestText && latestText !== task.lastMessage) {
              task.lastMessage = latestText.slice(0, 3000)
              changed = true
            }
            // Only mark done if at least 4 seconds have elapsed since launch and state settled
            const elapsed = Date.now() - (task.startedAt || 0)
            if (elapsed >= 4000 && ['idle', 'done', 'completed', 'stopped'].includes(state)) {
              task.status = 'done'
              task.finishedAt = Date.now()
              await captureAndAttachWorktreeArtifacts({
                mission,
                task,
                cachedWorktrees,
                diffCapturer,
                orcaRunner
              })
              if (task.role === 'review') {
                task.reviewVerdict = parseReviewVerdict(task.lastMessage)
                mission.reviewVerdict = task.reviewVerdict
                const policy = loadRoutingPolicy(policyPath)
                const shouldAutoIterate = Boolean(mission.autoIterate || policy.autoFixOnReviewReject)
                const configuredMax = clampPeerReviewRounds(
                  policy.maxAutoRemediateRounds,
                  DEFAULT_MAX_PEER_REVIEW_ROUNDS
                )
                const maxRounds = mission.autoIterate ? Math.max(2, configuredMax) : configuredMax
                const prevPeerState = mission.peerReviewState || {
                  round: Number(mission.remediateRounds || 0),
                  maxRounds,
                  history: [],
                  status: 'reviewing'
                }
                const { state: nextPeerState, convergence } = recordPeerReviewRound(
                  { ...prevPeerState, maxRounds },
                  {
                    reviewerAgent: task.agentId || '',
                    reviewerVendor: task.vendor || '',
                    text: task.lastMessage || '',
                    verdict:
                      task.reviewVerdict === 'changes_requested'
                        ? 'REQUEST_CHANGES'
                        : task.reviewVerdict === 'approved'
                          ? 'APPROVE'
                          : null
                  }
                )
                mission.peerReviewState = nextPeerState
                if (
                  task.reviewVerdict === 'changes_requested' &&
                  shouldAutoIterate &&
                  convergence.status === 'needs_remediation' &&
                  Number(mission.remediateRounds || 0) < maxRounds
                ) {
                  queueRemediationRound(mission, task, { auto: true })
                }
              }
              changed = true
            } else if (state === 'error' || state === 'failed') {
              const errMsg = latestText || 'Agent 执行出错'
              if (!attemptAutoFailover(mission, task, errMsg)) {
                task.status = 'failed'
                task.error = errMsg
                task.finishedAt = Date.now()
              }
              changed = true
            }
          } catch {
            // Keep working status on transient RPC error
          }
        }
        if (changed) {
          mission.updatedAt = Date.now()
          await advanceMission(mission, { focusFirst: false })
        }
      }
      await drainQueue({ focusFirst: false })
    } finally {
      ticking = false
      if (!missions.some((m) => m.status === 'running')) {
        stopPoller()
      }
    }
  }

  function ensurePoller() {
    if (pollTimer) return
    pollTimer = setInterval(() => {
      tickMissions().catch(() => {})
    }, 6000)
  }

  function stopPoller() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  // Resume poller if any persisted mission was still running
  if (missions.some((m) => m.status === 'running')) {
    ensurePoller()
  }

  return {
    refreshEnvironment,
    getSnapshot,

    async plan({
      goal,
      strategy = 'auto',
      worktreeSelector = 'active',
      projectId = null,
      preferredAgentIds = [],
      useLlm = true
    }) {
      await refreshEnvironment(false)
      const policy = loadRoutingPolicy(policyPath)
      const roster = getRoster()
      const wt = findWorktreeBySelector(cachedWorktrees, worktreeSelector)
      const resolvedProjId = projectId || briefService.matchProjectIdForWorktree(wt)
      return planSuperAgentMission({
        goal,
        strategy,
        worktreeSelector: worktreeSelector || 'active',
        workspaceName: wt?.displayName || '',
        projectId: resolvedProjId,
        rosterItems: roster.items,
        preferredAgentIds,
        policy,
        useLlm
      })
    },

    async startMission(draftOrParams, { focusFirst = true, injectMemfw = undefined } = {}) {
      await refreshEnvironment(false)
      let mission = draftOrParams
      const wantContext =
        typeof injectMemfw === 'boolean'
          ? injectMemfw
          : draftOrParams?.injectMemfw !== false
      if (!mission?.tasks || !Array.isArray(mission.tasks)) {
        mission = await this.plan(draftOrParams)
      }
      if (draftOrParams?.autoIterate === true) {
        mission.autoIterate = true
      }
      if (wantContext) {
        await attachMissionContext({
          mission,
          fallbackProjectId: draftOrParams?.projectId || null,
          cachedWorktrees,
          projectStorePath,
          briefsDir,
          memfwVaultRoot,
          memfwRunner
        })
      }
      // Normalize agent assignments if user edited agentId in preview
      for (const t of mission.tasks) {
        const a = ROSTER_BY_ID.get(t.agentId)
        if (a) {
          t.agentLabel = a.label
          t.vendor = a.vendor
          t.orcaAgent = a.orcaAgent
          t.model = a.model
          t.surface = a.surface
        }
      }
      mission.status = 'running'
      mission.updatedAt = Date.now()
      missions = [mission, ...missions.filter((m) => m.id !== mission.id)].slice(0, 40)
      persistAndNotify()
      await advanceMission(mission, { focusFirst })
      return mission
    },

    async sendFollowup(missionId, taskKey, text) {
      const m = missions.find((x) => x.id === missionId)
      const t = m?.tasks.find((x) => x.key === taskKey)
      if (!t?.orcaSessionId) throw new Error('该子任务尚未绑定 Orca 会话')
      const res = await orcaRunner(['agent', 'send', t.orcaSessionId, String(text || '').trim()], { timeoutMs: 15_000 })
      t.status = 'working'
      t.finishedAt = null
      m.status = 'running'
      m.updatedAt = Date.now()
      persistAndNotify()
      ensurePoller()
      return { ok: true, result: res }
    },

    async readTaskOutput(missionId, taskKey) {
      const m = missions.find((x) => x.id === missionId)
      const t = m?.tasks.find((x) => x.key === taskKey)
      if (!t?.orcaSessionId) throw new Error('该子任务尚未绑定 Orca 会话')
      const [showRes, readRes] = await Promise.allSettled([
        orcaRunner(['agent', 'show', t.orcaSessionId], { timeoutMs: 8000 }),
        orcaRunner(['agent', 'read', t.orcaSessionId, '--limit', '12'], { timeoutMs: 8000 })
      ])
      const text = extractLastAssistantText(
        readRes.status === 'fulfilled' ? readRes.value : null,
        showRes.status === 'fulfilled' ? showRes.value : null
      )
      if (text) {
        t.lastMessage = text.slice(0, 3000)
        m.updatedAt = Date.now()
        persistAndNotify()
      }
      return {
        ok: true,
        state: showRes.status === 'fulfilled' ? showRes.value?.state : null,
        text,
        entries: readRes.status === 'fulfilled' ? (readRes.value?.entries || readRes.value?.messages || []) : []
      }
    },

    async retryTask(missionId, taskKey) {
      const m = missions.find((x) => x.id === missionId)
      const t = m?.tasks.find((x) => x.key === taskKey)
      if (!m || !t) throw new Error('找不到目标子任务')
      t.status = 'pending'
      t.error = null
      t.orcaSessionId = null
      m.status = 'running'
      await advanceMission(m, { focusFirst: true })
      return m
    },

    cancelMission(missionId) {
      const m = missions.find((x) => x.id === missionId)
      if (!m) return { ok: false }
      m.status = 'cancelled'
      for (const t of m.tasks) {
        if (t.status === 'pending' || t.status === 'launching') t.status = 'cancelled'
      }
      m.updatedAt = Date.now()
      persistAndNotify()
      return { ok: true }
    },

    deleteMission(missionId) {
      missions = missions.filter((m) => m.id !== missionId)
      persistAndNotify()
      return { ok: true }
    },

    refreshBrief: briefService.refreshBrief,
    registerFolder: briefService.registerFolder,
    readBrief: briefService.readBrief,
    startAsyncBriefScheduler: briefService.startAsyncBriefScheduler,

    initRoutingPolicy() {
      const res = ensureRoutingPolicyFile(policyPath)
      return { ok: true, ...res, policy: loadRoutingPolicy(policyPath) }
    },

    async updateRoutingPolicy(patch) {
      const policy = saveRoutingPolicy(patch, policyPath)
      if (!policy.autoPaused && !circuitBreaker.tripped) {
        await drainQueue({ focusFirst: false })
      }
      persistAndNotify()
      return { ok: true, policy, snapshot: getSnapshot() }
    },

    async resetCircuitBreaker() {
      circuitBreaker = { tripped: false, reason: null, at: null }
      await drainQueue({ focusFirst: false })
      persistAndNotify()
      return { ok: true, snapshot: getSnapshot() }
    },

    drainQueue,
    remediateMission,

    async saveMissionToMemfw(missionId) {
      const m = missions.find((x) => x.id === missionId)
      if (!m) return { ok: false, error: '找不到该协作任务' }
      const res = await saveMissionOutcomeToMemfw({ mission: m, memfwVaultRoot, memfwAddRunner })
      if (!res.ok) return res
      m.savedToMemfw = true
      m.updatedAt = Date.now()
      persistAndNotify()
      return { ok: true, title: res.title, snapshot: getSnapshot() }
    },

    tickMissions,
    stop() {
      stopPoller()
      briefService.stopAsyncBriefScheduler()
    }
  }
}
